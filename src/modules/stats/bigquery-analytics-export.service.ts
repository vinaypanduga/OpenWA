import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BigQuery, Table } from '@google-cloud/bigquery';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createHash } from 'node:crypto';
import { CustomGroup } from '../custom-group/entities/custom-group.entity';
import {
  IndividualMessageAnalytics,
  MessageStats,
  StatsService,
  TargetAudienceAnalyticsSummary,
} from './stats.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * DAY_MS;
const INDIA_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const EXPORT_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const BIGQUERY_ID = /^[A-Za-z_][A-Za-z0-9_]{0,1023}$/;
const TARGET_AUDIENCE_FIELD = { name: 'target_audience', type: 'STRING', mode: 'NULLABLE' } as const;
const OVERALL_TARGET_AUDIENCE = 'Overall';
const API_TARGET_AUDIENCE = 'API';

export const BIGQUERY_CLIENT_FACTORY = Symbol('BIGQUERY_CLIENT_FACTORY');
export type BigQueryClientFactory = (projectId: string) => BigQuery;

interface BigQueryExportSettings {
  enabled: boolean;
  projectId: string;
  datasetId: string;
  tableId: string;
  messageTableId: string;
  location: string;
  sundayIst: boolean;
  startAt?: Date;
  normalSessionIds: string[];
  apiSessionIds: string[];
}

export interface AnalyticsExportWindow {
  exportId: string;
  start: Date;
  end: Date;
}

export type BigQueryExportResult = 'disabled' | 'exported' | 'already-exported';

/** The latest completed rolling 7-day window, ending at the current UTC midnight. */
export function sevenDayAnalyticsWindow(now: Date): AnalyticsExportWindow {
  if (!Number.isFinite(now.getTime())) throw new RangeError('A valid date is required');
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return sevenDayWindowEndingAt(end);
}

function sevenDayWindowEndingAt(end: Date): AnalyticsExportWindow {
  const start = new Date(end.getTime() - SEVEN_DAYS_MS);
  const compactBoundary = end.toISOString().replace(/[-:]/g, '').replace('.000', '');
  return { exportId: `openwa-7d-${compactBoundary}`, start, end };
}

/** The most recent Sunday midnight in India, bounding seven complete local calendar days. */
function sundayAnalyticsWindow(now: Date): AnalyticsExportWindow {
  const local = new Date(now.getTime() + INDIA_OFFSET_MS);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  return sevenDayWindowEndingAt(new Date(midnight - local.getUTCDay() * DAY_MS - INDIA_OFFSET_MS));
}

const ANALYTICS_SCHEMA = [
  { name: 'export_id', type: 'STRING', mode: 'REQUIRED' },
  { name: 'exported_at', type: 'TIMESTAMP', mode: 'REQUIRED' },
  { name: 'window_start', type: 'TIMESTAMP', mode: 'REQUIRED' },
  { name: 'window_end', type: 'TIMESTAMP', mode: 'REQUIRED' },
  { name: 'window_days', type: 'INTEGER', mode: 'REQUIRED' },
  { name: 'sent', type: 'INTEGER', mode: 'REQUIRED' },
  { name: 'received', type: 'INTEGER', mode: 'REQUIRED' },
  { name: 'active_groups', type: 'INTEGER', mode: 'REQUIRED' },
  { name: 'delivered_recipients', type: 'INTEGER', mode: 'REQUIRED' },
  { name: 'read_recipients', type: 'INTEGER', mode: 'REQUIRED' },
  { name: 'reacted_messages', type: 'INTEGER', mode: 'REQUIRED' },
  { name: 'emoji_reactions', type: 'INTEGER', mode: 'REQUIRED' },
  TARGET_AUDIENCE_FIELD,
];

const MESSAGE_ANALYTICS_SCHEMA = [
  { name: 'export_id', type: 'STRING', mode: 'REQUIRED' },
  { name: 'exported_at', type: 'TIMESTAMP', mode: 'REQUIRED' },
  { name: 'window_start', type: 'TIMESTAMP', mode: 'REQUIRED' },
  { name: 'window_end', type: 'TIMESTAMP', mode: 'REQUIRED' },
  { name: 'window_days', type: 'INTEGER', mode: 'REQUIRED' },
  { name: 'target_audience', type: 'STRING', mode: 'REQUIRED' },
  { name: 'message_type', type: 'STRING', mode: 'REQUIRED' },
  { name: 'message_text', type: 'STRING', mode: 'NULLABLE' },
  { name: 'message_date', type: 'DATE', mode: 'NULLABLE' },
  { name: 'first_sent_at', type: 'TIMESTAMP', mode: 'NULLABLE' },
  { name: 'last_sent_at', type: 'TIMESTAMP', mode: 'NULLABLE' },
  { name: 'sent_at', type: 'TIMESTAMP', mode: 'NULLABLE' },
  { name: 'sent_member_count', type: 'INTEGER', mode: 'NULLABLE' },
  { name: 'reply_count', type: 'INTEGER', mode: 'NULLABLE' },
  { name: 'sent_count', type: 'INTEGER', mode: 'REQUIRED' },
  { name: 'delivered_count', type: 'INTEGER', mode: 'REQUIRED' },
  { name: 'read_count', type: 'INTEGER', mode: 'REQUIRED' },
  { name: 'reaction_count', type: 'INTEGER', mode: 'REQUIRED' },
  { name: 'reaction_breakdown', type: 'JSON', mode: 'NULLABLE' },
  { name: 'poll_option_votes', type: 'JSON', mode: 'NULLABLE' },
  { name: 'poll_member_count', type: 'INTEGER', mode: 'NULLABLE' },
];

export interface TargetAudienceAnalytics extends TargetAudienceAnalyticsSummary {
  name: string;
}

/**
 * Exports aggregate and message-wise snapshots every 7 days. The first tick runs at boot and exports the
 * preceding 7 completed UTC days unless an explicit start boundary is configured. Later windows
 * continue from the latest BigQuery window_end, so restarts do not reset the cadence. The
 * optional Sunday schedule follows India time and uses the aggregate row as a completion marker.
 * Deterministic export IDs make retries idempotent. The target_audience column identifies the
 * normal-login Overall row, the API-session row, or one saved audience name.
 */
@Injectable()
export class BigQueryAnalyticsExportService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BigQueryAnalyticsExportService.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;
  private nextExportDueAt?: number;

  constructor(
    private readonly statsService: StatsService,
    private readonly configService: ConfigService,
    @Inject(BIGQUERY_CLIENT_FACTORY) private readonly createClient: BigQueryClientFactory,
    @InjectRepository(CustomGroup, 'data') private readonly customGroupRepository: Repository<CustomGroup>,
  ) {}

  onModuleInit(): void {
    const settings = this.settings();
    if (!settings.enabled) return;

    this.logger.log(
      `7-day BigQuery analytics export enabled for ${settings.projectId}.${settings.datasetId}.${settings.tableId}`,
    );
    if (settings.sundayIst) {
      void this.scheduleSundayExport();
      return;
    }
    void this.runScheduledExport();
    this.timer = setInterval(() => void this.runScheduledExport(), EXPORT_CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  /** Export the next 7-day snapshot when due. Public for operational tests. */
  async exportDueWindow(now = new Date()): Promise<BigQueryExportResult> {
    const settings = this.settings();
    if (!settings.enabled) return 'disabled';
    if (!Number.isFinite(now.getTime())) throw new RangeError('A valid date is required');
    if (this.nextExportDueAt !== undefined && now.getTime() < this.nextExportDueAt) {
      return 'already-exported';
    }

    const client = this.createClient(settings.projectId);
    await this.ensureDestination(client, settings);
    await this.ensureMessageDestination(client, settings);
    if (settings.sundayIst) return this.publishSundayWindows(client, settings, now);
    if (settings.startAt) return this.publishConfiguredWindow(client, settings, now);

    const [existing] = await client.query({
      query: `SELECT export_id, window_start, window_end FROM \`${settings.datasetId}.${settings.tableId}\` WHERE target_audience = @overall OR target_audience IS NULL ORDER BY window_end DESC LIMIT 1`,
      params: { overall: OVERALL_TARGET_AUDIENCE },
      location: settings.location,
    });

    let window: AnalyticsExportWindow;
    if (existing.length > 0) {
      const latestEnd = this.readWindowEnd(existing[0]);
      const nextEnd = new Date(latestEnd.getTime() + SEVEN_DAYS_MS);
      this.nextExportDueAt = nextEnd.getTime();
      if (now.getTime() < nextEnd.getTime()) return 'already-exported';
      window = sevenDayWindowEndingAt(nextEnd);
    } else window = sevenDayAnalyticsWindow(now);

    if (window.end.getTime() > now.getTime()) {
      return 'already-exported';
    }

    const snapshot = await this.loadWindowAnalytics(settings, window.start, window.end);
    await this.upsertWindow(client, settings, window, snapshot.normal, snapshot.api, snapshot.targetAudience, now);
    await this.upsertIndividualMessages(client, settings, window, snapshot.messages, snapshot.apiMessages, now);
    this.nextExportDueAt = window.end.getTime() + SEVEN_DAYS_MS;
    this.logger.log(
      `Exported 7-day analytics window ${window.start.toISOString()} to ${window.end.toISOString()} (${window.exportId})`,
    );
    return 'exported';
  }

  private async publishSundayWindows(
    client: BigQuery,
    settings: BigQueryExportSettings,
    now: Date,
  ): Promise<BigQueryExportResult> {
    const latest = sundayAnalyticsWindow(now);
    const [existing] = await client.query({
      query: `SELECT window_end FROM \`${settings.datasetId}.${settings.tableId}\`
              WHERE target_audience = @overall AND window_days = 7
                AND window_end <= TIMESTAMP(@latest_end)
                AND EXTRACT(DAYOFWEEK FROM DATETIME(window_end, 'Asia/Kolkata')) = 1
                AND TIME(DATETIME(window_end, 'Asia/Kolkata')) = TIME '00:00:00'
              ORDER BY window_end DESC LIMIT 1`,
      params: { overall: OVERALL_TARGET_AUDIENCE, latest_end: latest.end.toISOString() },
      location: settings.location,
    });
    const firstEnd = existing.length ? this.readWindowEnd(existing[0]).getTime() + SEVEN_DAYS_MS : latest.end.getTime();
    for (let end = firstEnd; end <= latest.end.getTime(); end += SEVEN_DAYS_MS) {
      const window = sevenDayWindowEndingAt(new Date(end));
      const snapshot = await this.loadWindowAnalytics(settings, window.start, window.end);
      // Publish the aggregate checkpoint only after the companion table succeeds. If either
      // write fails, the next attempt repeats the same window with the same export IDs.
      await this.upsertIndividualMessages(client, settings, window, snapshot.messages, snapshot.apiMessages, now);
      await this.upsertWindow(client, settings, window, snapshot.normal, snapshot.api, snapshot.targetAudience, now);
      this.logger.log(`Finalized Sunday BigQuery window ${window.start.toISOString()} to ${window.end.toISOString()}`);
    }
    this.nextExportDueAt = latest.end.getTime() + SEVEN_DAYS_MS;
    this.logger.log(`Next Sunday BigQuery export due at ${new Date(this.nextExportDueAt).toISOString()}`);
    return firstEnd <= latest.end.getTime() ? 'exported' : 'already-exported';
  }

  private async scheduleSundayExport(): Promise<void> {
    await this.runScheduledExport();
    if (this.stopped) return;
    const dueIn = (this.nextExportDueAt ?? 0) - Date.now();
    this.timer = setTimeout(() => void this.scheduleSundayExport(), dueIn > 0 ? dueIn : EXPORT_CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  /**
   * An explicit start boundary represents an operator asking to collect from that point forward.
   * A row is published only after its complete 7-day window has elapsed. The latest completed
   * window_end becomes the next window_start, so restarts preserve the cadence without repeatedly
   * refreshing a completed row or exposing a future window_end.
   */
  private async publishConfiguredWindow(
    client: BigQuery,
    settings: BigQueryExportSettings & { startAt?: Date },
    now: Date,
  ): Promise<BigQueryExportResult> {
    const startAt = settings.startAt;
    if (!startAt || now.getTime() < startAt.getTime()) return 'already-exported';

    const [existing] = await client.query({
      query: `SELECT export_id, window_start, window_end FROM \`${settings.datasetId}.${settings.tableId}\` WHERE target_audience = @overall OR target_audience IS NULL ORDER BY window_end DESC LIMIT 1`,
      params: { overall: OVERALL_TARGET_AUDIENCE },
      location: settings.location,
    });

    const nextStart = existing.length > 0 ? this.readTimestamp(existing[0], 'window_end') : startAt;
    let window = sevenDayWindowEndingAt(new Date(nextStart.getTime() + SEVEN_DAYS_MS));
    let published = false;

    while (now.getTime() >= window.end.getTime()) {
      const snapshot = await this.loadWindowAnalytics(settings, window.start, window.end);
      await this.upsertWindow(client, settings, window, snapshot.normal, snapshot.api, snapshot.targetAudience, now);
      await this.upsertIndividualMessages(client, settings, window, snapshot.messages, snapshot.apiMessages, now);
      this.logger.log(
        `Finalized 7-day analytics window ${window.start.toISOString()} to ${window.end.toISOString()} (${window.exportId})`,
      );
      published = true;
      window = sevenDayWindowEndingAt(new Date(window.end.getTime() + SEVEN_DAYS_MS));
    }

    this.nextExportDueAt = window.end.getTime();

    return published ? 'exported' : 'already-exported';
  }

  private async runScheduledExport(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.exportDueWindow();
    } catch (error) {
      const message = error instanceof Error ? error.stack || error.message : String(error);
      this.logger.error(`7-day BigQuery analytics export failed; it will retry in one hour: ${message}`);
    } finally {
      this.running = false;
    }
  }

  private settings(): BigQueryExportSettings {
    const startAtRaw = this.configService.get<string>('stats.bigQueryExport.startAt', '').trim();
    const settings: BigQueryExportSettings = {
      enabled: this.configService.get<boolean>('stats.bigQueryExport.enabled', false),
      projectId: this.configService.get<string>('stats.bigQueryExport.projectId', ''),
      datasetId: this.configService.get<string>('stats.bigQueryExport.datasetId', 'openwa_analytics'),
      // Keep the legacy default table name so upgrades do not silently split their history across
      // two tables. New installations should explicitly configure a descriptive 7-day table name.
      tableId: this.configService.get<string>('stats.bigQueryExport.tableId', 'message_analytics_15d'),
      messageTableId: '',
      location: this.configService.get<string>('stats.bigQueryExport.location', 'US'),
      sundayIst: this.configService.get<boolean>('stats.bigQueryExport.sundayIst', false),
      startAt: startAtRaw ? new Date(startAtRaw) : undefined,
      normalSessionIds: this.parseSessionIds(
        this.configService.get<string>('stats.bigQueryExport.normalSessionIds', ''),
      ),
      apiSessionIds: this.parseSessionIds(this.configService.get<string>('stats.bigQueryExport.apiSessionIds', '')),
    };
    settings.messageTableId =
      this.configService.get<string>('stats.bigQueryExport.messageTableId', '').trim() ||
      `${settings.tableId}_messages`;
    if (!settings.enabled) return settings;
    if (!settings.projectId) throw new Error('BIGQUERY_PROJECT_ID is required when BigQuery export is enabled');
    if (settings.startAt && !Number.isFinite(settings.startAt.getTime())) {
      throw new Error('BIGQUERY_ANALYTICS_EXPORT_START_AT must be a valid ISO-8601 timestamp');
    }
    if (settings.sundayIst && settings.startAt) {
      throw new Error(
        'BIGQUERY_ANALYTICS_EXPORT_SUNDAY_IST cannot be combined with BIGQUERY_ANALYTICS_EXPORT_START_AT',
      );
    }
    if (settings.normalSessionIds.length > 0 !== settings.apiSessionIds.length > 0) {
      throw new Error(
        'BIGQUERY_NORMAL_SESSION_IDS and BIGQUERY_API_SESSION_IDS must both be configured for split analytics',
      );
    }
    if (settings.normalSessionIds.some(id => settings.apiSessionIds.includes(id))) {
      throw new Error('BigQuery normal and API session ID lists must not overlap');
    }
    for (const [key, value] of [
      ['BIGQUERY_DATASET_ID', settings.datasetId],
      ['BIGQUERY_TABLE_ID', settings.tableId],
      ['derived BigQuery message table ID', settings.messageTableId],
    ]) {
      if (!BIGQUERY_ID.test(value)) throw new Error(`${key} must be a valid BigQuery identifier`);
    }
    return settings;
  }

  private parseSessionIds(value: string): string[] {
    return [
      ...new Set(
        value
          .split(',')
          .map(id => id.trim())
          .filter(Boolean),
      ),
    ];
  }

  private async loadWindowAnalytics(
    settings: BigQueryExportSettings,
    start: Date,
    end: Date,
  ): Promise<{
    normal: MessageStats;
    api?: MessageStats;
    targetAudience: TargetAudienceAnalytics[];
    messages: IndividualMessageAnalytics[];
    apiMessages?: IndividualMessageAnalytics[];
  }> {
    const splitByLogin = settings.normalSessionIds.length > 0 && settings.apiSessionIds.length > 0;
    const normalAnalytics = splitByLogin
      ? this.statsService.getMessageStatsForRange(start, end, [], settings.normalSessionIds)
      : this.statsService.getMessageStatsForRange(start, end);
    const apiAnalytics = splitByLogin
      ? this.statsService.getMessageStatsForRange(start, end, [], settings.apiSessionIds)
      : undefined;
    const [normal, api, targetAudience, messages, apiMessages] = await Promise.all([
      normalAnalytics,
      apiAnalytics,
      this.getTargetAudienceAnalytics(start, end, splitByLogin ? settings.normalSessionIds : []),
      this.statsService.getIndividualMessageAnalyticsForRange?.(
        start,
        end,
        splitByLogin ? settings.normalSessionIds : [],
      ) ?? Promise.resolve([]),
      splitByLogin
        ? (this.statsService.getIndividualMessageAnalyticsForRange?.(start, end, settings.apiSessionIds) ??
          Promise.resolve([]))
        : undefined,
    ]);
    return { normal, api, targetAudience, messages, apiMessages };
  }

  private async ensureMessageDestination(client: BigQuery, settings: BigQueryExportSettings): Promise<Table> {
    const dataset = client.dataset(settings.datasetId, { location: settings.location });
    const table = dataset.table(settings.messageTableId);
    const [tableExists] = await table.exists();
    if (!tableExists) {
      try {
        await dataset.createTable(settings.messageTableId, {
          schema: MESSAGE_ANALYTICS_SCHEMA,
          description: 'Seven-day analytics grouped by exact outgoing message content; no group identifiers',
          timePartitioning: { type: 'DAY', field: 'window_end' },
        });
        this.logger.log(`Created BigQuery table ${settings.datasetId}.${settings.messageTableId}`);
      } catch (error) {
        if ((error as { code?: number }).code !== 409) throw error;
      }
    }
    await client.query({
      query: `ALTER TABLE \`${settings.datasetId}.${settings.messageTableId}\`
              ADD COLUMN IF NOT EXISTS reaction_breakdown JSON,
              ADD COLUMN IF NOT EXISTS message_date DATE,
              ADD COLUMN IF NOT EXISTS first_sent_at TIMESTAMP,
              ADD COLUMN IF NOT EXISTS last_sent_at TIMESTAMP,
              ADD COLUMN IF NOT EXISTS sent_at TIMESTAMP,
              ADD COLUMN IF NOT EXISTS sent_member_count INT64,
              ADD COLUMN IF NOT EXISTS reply_count INT64,
              ADD COLUMN IF NOT EXISTS poll_member_count INT64`,
      location: settings.location,
    });
    await client.query({
      query: `ALTER TABLE \`${settings.datasetId}.${settings.messageTableId}\` DROP COLUMN IF EXISTS reacted_messages`,
      location: settings.location,
    });
    return table;
  }

  private async ensureDestination(client: BigQuery, settings: BigQueryExportSettings): Promise<Table> {
    const dataset = client.dataset(settings.datasetId, { location: settings.location });
    const [datasetExists] = await dataset.exists();
    if (!datasetExists) {
      try {
        await client.createDataset(settings.datasetId, {
          location: settings.location,
          description: 'OpenWA analytics exports',
        });
        this.logger.log(`Created BigQuery dataset ${settings.datasetId} in ${settings.location}`);
      } catch (error) {
        // Another OpenWA node can win the create race after our exists() check.
        if ((error as { code?: number }).code !== 409) throw error;
      }
    }

    const table = dataset.table(settings.tableId);
    const [tableExists] = await table.exists();
    if (!tableExists) {
      try {
        await dataset.createTable(settings.tableId, {
          schema: ANALYTICS_SCHEMA,
          description: 'Minimal aggregate snapshots of consecutive 7-day OpenWA analytics windows',
          timePartitioning: { type: 'DAY', field: 'window_end' },
        });
        this.logger.log(`Created BigQuery table ${settings.datasetId}.${settings.tableId}`);
      } catch (error) {
        if ((error as { code?: number }).code !== 409) throw error;
      }
    } else {
      const metadataResponse = (await table.getMetadata()) as unknown;
      const metadata =
        Array.isArray(metadataResponse) && typeof metadataResponse[0] === 'object' && metadataResponse[0] !== null
          ? (metadataResponse[0] as { schema?: { fields?: Array<Record<string, unknown>> } })
          : {};
      const fields = metadata.schema?.fields ?? [];
      const targetAudienceField = fields.find(field => field.name === TARGET_AUDIENCE_FIELD.name);
      if (!targetAudienceField) {
        await table.setMetadata({ schema: { fields: [...fields, TARGET_AUDIENCE_FIELD] } });
        this.logger.log(`Added target_audience column to ${settings.datasetId}.${settings.tableId}`);
      } else if (String(targetAudienceField.type).toUpperCase() !== TARGET_AUDIENCE_FIELD.type) {
        await client.query({
          query: `
            ALTER TABLE \`${settings.datasetId}.${settings.tableId}\` DROP COLUMN target_audience;
            ALTER TABLE \`${settings.datasetId}.${settings.tableId}\` ADD COLUMN target_audience STRING`,
          location: settings.location,
        });
        this.logger.log(`Changed target_audience column to STRING in ${settings.datasetId}.${settings.tableId}`);
      }

      if (fields.some(field => field.name === 'interactions')) {
        await client.query({
          query: `ALTER TABLE \`${settings.datasetId}.${settings.tableId}\` DROP COLUMN interactions`,
          location: settings.location,
        });
        this.logger.log(`Removed interactions column from ${settings.datasetId}.${settings.tableId}`);
      }

      // Rows exported before target-audience analytics existed have no label. They represent the
      // aggregate snapshot, so keep the column consistent by identifying them as Overall.
      await client.query({
        query: `UPDATE \`${settings.datasetId}.${settings.tableId}\` SET target_audience = @overall WHERE target_audience IS NULL OR TRIM(target_audience) = ''`,
        params: { overall: OVERALL_TARGET_AUDIENCE },
        location: settings.location,
      });
    }
    return table;
  }

  private readTimestamp(row: unknown, field: 'window_start' | 'window_end'): Date {
    const raw = (row as Record<string, unknown> | undefined)?.[field];
    const value =
      raw instanceof Date
        ? raw
        : typeof raw === 'object' && raw !== null && 'value' in raw
          ? new Date(String(raw.value))
          : new Date(String(raw));
    if (!Number.isFinite(value.getTime())) throw new Error(`BigQuery returned an invalid ${field} value`);
    return value;
  }

  private readWindowEnd(row: unknown): Date {
    return this.readTimestamp(row, 'window_end');
  }

  private async upsertWindow(
    client: BigQuery,
    settings: BigQueryExportSettings,
    window: AnalyticsExportWindow,
    analytics: MessageStats,
    apiAnalytics: MessageStats | undefined,
    targetAudience: TargetAudienceAnalytics[],
    exportedAt: Date,
  ): Promise<void> {
    const rows = this.toRows(window, analytics, apiAnalytics, targetAudience, exportedAt);
    await client.query({
      query: `
        MERGE \`${settings.datasetId}.${settings.tableId}\` AS target
        USING UNNEST(@rows) AS source
        ON target.export_id = source.export_id
        WHEN MATCHED THEN UPDATE SET
          exported_at = TIMESTAMP(source.exported_at),
          window_start = TIMESTAMP(source.window_start),
          window_end = TIMESTAMP(source.window_end),
          window_days = source.window_days,
          sent = source.sent,
          received = source.received,
          active_groups = source.active_groups,
          delivered_recipients = source.delivered_recipients,
          read_recipients = source.read_recipients,
          reacted_messages = source.reacted_messages,
          emoji_reactions = source.emoji_reactions,
          target_audience = source.target_audience
        WHEN NOT MATCHED THEN INSERT (
          export_id, exported_at, window_start, window_end, window_days, sent, received,
          active_groups, delivered_recipients, read_recipients, reacted_messages,
          emoji_reactions, target_audience
        ) VALUES (
          source.export_id, TIMESTAMP(source.exported_at), TIMESTAMP(source.window_start), TIMESTAMP(source.window_end),
          source.window_days, source.sent, source.received, source.active_groups,
          source.delivered_recipients, source.read_recipients, source.reacted_messages,
          source.emoji_reactions, source.target_audience
        )
        WHEN NOT MATCHED BY SOURCE
          AND target.window_start = TIMESTAMP(@window_start)
          AND target.window_end = TIMESTAMP(@window_end)
        THEN DELETE`,
      params: {
        rows,
        window_start: BigQuery.timestamp(window.start).value,
        window_end: BigQuery.timestamp(window.end).value,
      },
      location: settings.location,
    });
  }

  private async getTargetAudienceAnalytics(
    start: Date,
    end: Date,
    normalSessionIds: readonly string[] = [],
  ): Promise<TargetAudienceAnalytics[]> {
    const allSavedAudiences = await this.customGroupRepository.find({ order: { name: 'ASC' } });
    const savedAudiences = normalSessionIds.length
      ? allSavedAudiences.filter(audience => normalSessionIds.includes(audience.sessionId))
      : allSavedAudiences;
    const analytics = await Promise.all(
      savedAudiences.map(async audience => ({
        name: audience.name,
        ...(await this.statsService.getTargetAudienceStatsForRange(start, end, audience.sessionId, audience.groupIds)),
      })),
    );

    const byName = new Map<string, TargetAudienceAnalytics>();
    for (const audience of analytics) {
      const normalizedName = audience.name.trim().toLowerCase();
      if ([OVERALL_TARGET_AUDIENCE.toLowerCase(), API_TARGET_AUDIENCE.toLowerCase()].includes(normalizedName)) {
        this.logger.warn(
          `Skipping saved target audience "${audience.name}" because that name is reserved for BigQuery login analytics`,
        );
        continue;
      }
      const existing = byName.get(audience.name);
      if (!existing) {
        byName.set(audience.name, { ...audience });
        continue;
      }
      existing.sent += audience.sent;
      existing.received += audience.received;
      existing.interactions += audience.interactions;
      existing.activeGroups += audience.activeGroups;
      existing.deliveredRecipients += audience.deliveredRecipients;
      existing.readRecipients += audience.readRecipients;
      existing.reactedMessages += audience.reactedMessages;
      existing.emojiReactions += audience.emojiReactions;
    }
    return [...byName.values()].sort((left, right) => left.name.localeCompare(right.name));
  }

  private async upsertIndividualMessages(
    client: BigQuery,
    settings: BigQueryExportSettings,
    window: AnalyticsExportWindow,
    analytics: IndividualMessageAnalytics[],
    apiAnalytics: IndividualMessageAnalytics[] | undefined,
    exportedAt: Date,
  ): Promise<void> {
    const rows = this.toIndividualMessageRows(window, analytics, apiAnalytics, exportedAt);
    // A manually requested current-cycle preview uses the openwa-partial- prefix. Once that
    // cycle becomes a complete seven-day window, remove its preview before publishing the final
    // rows so downstream queries never double-count the overlapping messages.
    await client.query({
      query: `DELETE FROM \`${settings.datasetId}.${settings.messageTableId}\`
              WHERE STARTS_WITH(export_id, @partial_prefix)
                AND window_start >= TIMESTAMP(@window_start)
                AND window_start < TIMESTAMP(@window_end)`,
      params: {
        partial_prefix: 'openwa-partial-',
        window_start: BigQuery.timestamp(window.start).value,
        window_end: BigQuery.timestamp(window.end).value,
      },
      location: settings.location,
    });
    if (!rows.length) {
      await client.query({
        query: `DELETE FROM \`${settings.datasetId}.${settings.messageTableId}\` WHERE window_start = TIMESTAMP(@window_start) AND window_end = TIMESTAMP(@window_end)`,
        params: {
          window_start: BigQuery.timestamp(window.start).value,
          window_end: BigQuery.timestamp(window.end).value,
        },
        location: settings.location,
      });
      return;
    }
    await client.query({
      query: `
        MERGE \`${settings.datasetId}.${settings.messageTableId}\` AS target
        USING UNNEST(@rows) AS source
        ON target.export_id = source.export_id
        WHEN MATCHED THEN UPDATE SET
          exported_at = TIMESTAMP(source.exported_at),
          window_start = TIMESTAMP(source.window_start),
          window_end = TIMESTAMP(source.window_end),
          window_days = source.window_days,
          target_audience = source.target_audience,
          message_type = source.message_type,
          message_text = source.message_text,
          message_date = DATE(source.message_date),
          first_sent_at = TIMESTAMP(source.first_sent_at),
          last_sent_at = TIMESTAMP(source.last_sent_at),
          sent_at = TIMESTAMP(source.sent_at),
          sent_member_count = source.sent_member_count,
          reply_count = source.reply_count,
          sent_count = source.sent_count,
          delivered_count = source.delivered_count,
          read_count = source.read_count,
          reaction_count = source.reaction_count,
          reaction_breakdown = PARSE_JSON(source.reaction_breakdown),
          poll_option_votes = PARSE_JSON(source.poll_option_votes),
          poll_member_count = source.poll_member_count
        WHEN NOT MATCHED THEN INSERT (
          export_id, exported_at, window_start, window_end, window_days, target_audience,
          message_type, message_text, message_date, first_sent_at, last_sent_at, sent_at,
          sent_member_count, reply_count, sent_count, delivered_count, read_count,
          reaction_count, reaction_breakdown, poll_option_votes, poll_member_count
        ) VALUES (
          source.export_id, TIMESTAMP(source.exported_at), TIMESTAMP(source.window_start),
          TIMESTAMP(source.window_end), source.window_days, source.target_audience,
          source.message_type, source.message_text, DATE(source.message_date),
          TIMESTAMP(source.first_sent_at), TIMESTAMP(source.last_sent_at), TIMESTAMP(source.sent_at),
          source.sent_member_count, source.reply_count, source.sent_count, source.delivered_count,
          source.read_count, source.reaction_count,
          PARSE_JSON(source.reaction_breakdown),
          PARSE_JSON(source.poll_option_votes), source.poll_member_count
        )
        WHEN NOT MATCHED BY SOURCE
          AND target.window_start = TIMESTAMP(@window_start)
          AND target.window_end = TIMESTAMP(@window_end)
        THEN DELETE`,
      params: {
        rows,
        window_start: BigQuery.timestamp(window.start).value,
        window_end: BigQuery.timestamp(window.end).value,
      },
      types: {
        rows: [
          Object.fromEntries(
            Object.keys(rows[0]).map(key => [
              key,
              key.endsWith('_count') || key === 'window_days' ? 'INT64' : 'STRING',
            ]),
          ),
        ],
        window_start: 'STRING',
        window_end: 'STRING',
      },
      location: settings.location,
    });
  }

  private toIndividualMessageRows(
    window: AnalyticsExportWindow,
    analytics: IndividualMessageAnalytics[],
    apiAnalytics: IndividualMessageAnalytics[] | undefined,
    exportedAt: Date,
  ): Array<Record<string, unknown>> {
    const base = {
      exported_at: BigQuery.timestamp(exportedAt).value,
      window_start: BigQuery.timestamp(window.start).value,
      window_end: BigQuery.timestamp(window.end).value,
      window_days: 7,
    };
    const scopes: Array<[string, IndividualMessageAnalytics[]]> = [[OVERALL_TARGET_AUDIENCE, analytics]];
    if (apiAnalytics) scopes.push([API_TARGET_AUDIENCE, apiAnalytics]);
    return scopes.flatMap(([targetAudience, messages]) =>
      messages.map(message => {
        const contentKey = createHash('sha256')
          .update(
            JSON.stringify([
              targetAudience,
              message.messageDate,
              message.messageType,
              message.messageText,
              message.pollOptionVotes.map(option => option.option),
            ]),
          )
          .digest('hex')
          .slice(0, 24);
        return {
          ...base,
          export_id: `${window.exportId}-message-${contentKey}`,
          target_audience: targetAudience,
          message_type: message.messageType,
          message_text: message.messageText,
          message_date: message.messageDate,
          first_sent_at: message.firstSentAt,
          last_sent_at: message.lastSentAt,
          sent_at: message.sentAt,
          sent_member_count: message.sentMemberCount,
          reply_count: message.replyCount,
          sent_count: message.sentCount,
          delivered_count: message.deliveredCount,
          read_count: message.readCount,
          reaction_count: message.reactionCount,
          reaction_breakdown: JSON.stringify(message.reactionBreakdown),
          poll_option_votes: JSON.stringify(message.pollOptionVotes),
          poll_member_count: message.pollMemberCount,
        };
      }),
    );
  }

  private toRows(
    window: AnalyticsExportWindow,
    analytics: MessageStats,
    apiAnalytics: MessageStats | undefined,
    targetAudience: TargetAudienceAnalytics[],
    exportedAt: Date,
  ): Array<Record<string, unknown>> {
    const base = {
      exported_at: BigQuery.timestamp(exportedAt).value,
      window_start: BigQuery.timestamp(window.start).value,
      window_end: BigQuery.timestamp(window.end).value,
      window_days: 7,
    };
    const rows: Array<Record<string, unknown>> = [
      {
        ...base,
        export_id: window.exportId,
        target_audience: OVERALL_TARGET_AUDIENCE,
        sent: analytics.summary.sent,
        received: analytics.summary.received,
        active_groups: analytics.groupBreakdown.length,
        delivered_recipients: analytics.summary.deliveredRecipients,
        read_recipients: analytics.summary.readRecipients,
        reacted_messages: analytics.summary.reactedMessages,
        emoji_reactions: analytics.summary.emojiReactions,
      },
    ];
    if (apiAnalytics) {
      rows.push({
        ...base,
        export_id: `${window.exportId}-scope-api`,
        target_audience: API_TARGET_AUDIENCE,
        sent: apiAnalytics.summary.sent,
        received: apiAnalytics.summary.received,
        active_groups: apiAnalytics.groupBreakdown.length,
        delivered_recipients: apiAnalytics.summary.deliveredRecipients,
        read_recipients: apiAnalytics.summary.readRecipients,
        reacted_messages: apiAnalytics.summary.reactedMessages,
        emoji_reactions: apiAnalytics.summary.emojiReactions,
      });
    }
    for (const audience of targetAudience) {
      const audienceKey = createHash('sha256').update(audience.name).digest('hex').slice(0, 16);
      rows.push({
        ...base,
        export_id: `${window.exportId}-audience-${audienceKey}`,
        target_audience: audience.name,
        sent: audience.sent,
        received: audience.received,
        active_groups: audience.activeGroups,
        delivered_recipients: audience.deliveredRecipients,
        read_recipients: audience.readRecipients,
        reacted_messages: audience.reactedMessages,
        emoji_reactions: audience.emojiReactions,
      });
    }
    return rows;
  }
}
