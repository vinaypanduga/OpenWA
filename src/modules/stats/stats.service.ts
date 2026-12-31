import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { In, Repository } from 'typeorm';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { Message, MessageDirection, MessageStatus } from '../message/entities/message.entity';
import { CacheService } from '../../common/cache';
import { recipientSet } from '../message/receipt-recipients';
import { isIndividualWid } from '../../engine/identity/wa-id';

/**
 * SQL for the time-series timestamp bucket, per DB dialect. SQLite has strftime(); Postgres has
 * neither strftime nor a case-insensitive bare `m.createdAt` (unquoted it folds to lowercase and
 * misses the quoted "createdAt" column) — so it needs to_char() with a quoted column. The hour
 * format yields an identical zero-padded, chronologically-sortable label on both engines, so the
 * GROUP BY/ORDER BY on the alias and the downstream map() are unchanged.
 */
export function timeSeriesTimestampSql(dbType: string, interval: 'hour' | 'day'): string {
  if (dbType === 'postgres') {
    const fmt = interval === 'hour' ? 'YYYY-MM-DD HH24:00:00' : 'YYYY-MM-DD';
    return `to_char(m."createdAt", '${fmt}')`;
  }
  const fmt = interval === 'hour' ? '%Y-%m-%d %H:00:00' : '%Y-%m-%d';
  return `strftime('${fmt}', m.createdAt)`;
}

/** SQL for the integer hour-of-day (0-23) bucket, per DB dialect. */
export function hourBucketSql(dbType: string): string {
  return dbType === 'postgres'
    ? `CAST(EXTRACT(HOUR FROM m."createdAt") AS INTEGER)`
    : `CAST(strftime('%H', m.createdAt) AS INTEGER)`;
}

/**
 * SQL for the most-recent-activity timestamp (MAX of createdAt) as an identical text format on both
 * engines. SQLite's MAX over a `datetime` column returns the stored text; Postgres returns a timestamp
 * the driver hydrates to a JS Date (serialized to a different ISO string). to_char/strftime pin both
 * to `YYYY-MM-DD HH:MM:SS`, matching the format the time-series buckets already use, so the lastActive
 * field is stable regardless of the backing database.
 */
export function maxCreatedAtSql(dbType: string): string {
  return dbType === 'postgres'
    ? `to_char(MAX(m."createdAt"), 'YYYY-MM-DD HH24:MI:SS')`
    : `strftime('%Y-%m-%d %H:%M:%S', MAX(m.createdAt))`;
}

export interface OverviewStats {
  sessions: {
    active: number;
    total: number;
    byStatus: Record<string, number>;
  };
  messages: {
    sent: number;
    received: number;
    failed: number;
    today: { sent: number; received: number };
  };
}

export interface TimeSeriesPoint {
  timestamp: string;
  sent: number;
  received: number;
}

export interface MessageAnalyticsSummary {
  sent: number;
  sentRecipients?: number | null;
  recordedSentRecipients?: number | null;
  unknownSentAudienceMessages?: number;
  received: number;
  interactions: number;
  deliveredRecipients: number;
  readRecipients: number;
  reactedMessages: number;
  emojiReactions: number;
}

export interface TargetAudienceAnalyticsSummary extends MessageAnalyticsSummary {
  activeGroups: number;
}

export interface MessageStats {
  summary: MessageAnalyticsSummary;
  timeSeries: TimeSeriesPoint[];
  byType: Record<string, number>;
  byTypeBreakdown: Array<{
    type: string;
    sent: number;
    received: number;
    total: number;
    deliveredRecipients: number;
    readRecipients: number;
  }>;
  bySession: Array<{ sessionId: string; name: string; sent: number; received: number }>;
  topChats: Array<{
    chatId: string;
    chatName: string | null;
    sent: number;
    received: number;
    messageCount: number;
    deliveredRecipients: number;
    readRecipients: number;
    lastActive: string;
  }>;
  groupBreakdown: Array<{
    groupId: string;
    groupName: string | null;
    sent: number;
    received: number;
    total: number;
    deliveredRecipients: number;
    readRecipients: number;
    reactedMessages: number;
    emojiReactions: number;
  }>;
}

export interface GroupAnalytics {
  windowStart: string;
  windowEnd: string;
  days: number;
  groupIds: string[];
  analytics: MessageStats;
}

export interface IndividualMessageAnalytics {
  messageDate: string;
  firstSentAt: string;
  lastSentAt: string;
  sentAt: string;
  sentMemberCount: number | null;
  replyCount: number;
  messageType: string;
  messageText: string | null;
  sentCount: number;
  deliveredCount: number;
  readCount: number;
  reactedMessages: number;
  reactionCount: number;
  reactionBreakdown: Array<{ emoji: string; count: number }>;
  pollOptionVotes: Array<{ option: string; voterCount: number }>;
  pollMemberCount: number | null;
}

export interface SessionStats {
  session: { id: string; name: string; status: string };
  messages: { sent: number; received: number; today: number; failed: number };
  topChats: Array<{ chatId: string; chatName: string | null; count: number; lastActive: string }>;
  hourlyActivity: Array<{ hour: number; sent: number; received: number }>;
}

interface ReceiptAudience {
  delivered: Set<string>;
  read: Set<string>;
}

interface ReceiptAudiences {
  byChat: Map<string, ReceiptAudience>;
  byTypeAndChat: Map<string, Map<string, ReceiptAudience>>;
}

function receiptMembers(value: unknown): string[] {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value) as unknown;
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((member): member is string => typeof member === 'string' && member.length > 0);
}

@Injectable()
export class StatsService {
  /**
   * In-process TTL memo for the aggregate responses, keyed by query shape ('overview',
   * 'messages:<period>', 'session:<id>'). The aggregates run GROUP BY scans over the whole
   * messages table — on the default SQLite backend synchronously on the event loop — so
   * dashboard polling would otherwise re-run them on every request. TTL-only invalidation:
   * entries expire after stats.cacheTtlMs; there is no write-path hook. Session-scoped entries
   * are additionally re-validated on serve (getSessionStats), so a deleted session is not
   * resurrected from the memo. Key cardinality is
   * bounded (4 global shapes + one per session), so no size eviction is needed.
   */
  private readonly memo = new Map<string, { expiresAt: number; value: unknown }>();

  constructor(
    @InjectRepository(Session, 'data')
    private readonly sessionRepo: Repository<Session>,
    @InjectRepository(Message, 'data')
    private readonly messageRepo: Repository<Message>,
    private readonly cacheService: CacheService,
    private readonly configService: ConfigService,
  ) {}

  /** The data-connection dialect ('sqlite' | 'postgres'), used to pick portable date SQL. */
  private get dataDbType(): string {
    return this.messageRepo.manager.dataSource.options.type;
  }

  /** Memo TTL in ms; 0 disables memoization (every request hits the DB). Read per call. */
  private get memoTtlMs(): number {
    return this.configService.get<number>('stats.cacheTtlMs', 30000);
  }

  /** Returns the memoized value for `key` while fresh; otherwise computes, stores, returns it. */
  private async memoized<T>(key: string, compute: () => Promise<T>): Promise<T> {
    const ttl = this.memoTtlMs;
    if (ttl <= 0) return compute();
    const now = Date.now();
    const hit = this.memo.get(key);
    if (hit && hit.expiresAt > now) return hit.value as T;
    const value = await compute();
    this.memo.set(key, { expiresAt: now + ttl, value });
    return value;
  }

  async getOverview(sessionIds?: readonly string[]): Promise<OverviewStats> {
    const normalizedSessionIds = [...new Set(sessionIds ?? [])];
    if (normalizedSessionIds.length) return this.loadOverview(normalizedSessionIds);
    return this.memoized('overview', () => this.loadOverview());
  }

  private async loadOverview(sessionIds: readonly string[] = []): Promise<OverviewStats> {
    // Get session stats
    const sessions = sessionIds.length
      ? await this.sessionRepo.createQueryBuilder('s').where('s.id IN (:...sessionIds)', { sessionIds }).getMany()
      : await this.sessionRepo.find();
    const byStatus: Record<string, number> = {};
    let active = 0;

    for (const session of sessions) {
      byStatus[session.status] = (byStatus[session.status] || 0) + 1;
      if (session.status === SessionStatus.READY) active++;
    }

    // Get message stats
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const messageStatsQuery = this.messageRepo
      .createQueryBuilder('m')
      .select('m.direction', 'direction')
      .addSelect('COUNT(*)', 'count')
      .groupBy('m.direction');
    if (sessionIds.length) {
      messageStatsQuery.where('m.sessionId IN (:...messageSessionIds)', { messageSessionIds: sessionIds });
    }
    const messageStats = await messageStatsQuery.getRawMany<{ direction: string; count: string }>();

    const todayStatsQuery = this.messageRepo
      .createQueryBuilder('m')
      .select('m.direction', 'direction')
      .addSelect('COUNT(*)', 'count')
      .where('m.createdAt >= :todayStart', { todayStart })
      .groupBy('m.direction');
    if (sessionIds.length) {
      todayStatsQuery.andWhere('m.sessionId IN (:...todaySessionIds)', { todaySessionIds: sessionIds });
    }
    const todayStats = await todayStatsQuery.getRawMany<{ direction: string; count: string }>();

    const sent = parseInt(messageStats.find(m => m.direction === 'outgoing')?.count || '0');
    const received = parseInt(messageStats.find(m => m.direction === 'incoming')?.count || '0');
    const todaySent = parseInt(todayStats.find(m => m.direction === 'outgoing')?.count || '0');
    const todayReceived = parseInt(todayStats.find(m => m.direction === 'incoming')?.count || '0');

    // Count failed messages
    const failedQuery = this.messageRepo
      .createQueryBuilder('m')
      .where('m.status = :failedStatus', { failedStatus: MessageStatus.FAILED });
    if (sessionIds.length) {
      failedQuery.andWhere('m.sessionId IN (:...failedSessionIds)', { failedSessionIds: sessionIds });
    }
    const failed = await failedQuery.getCount();

    // This shared cache is installation-wide; a scoped request must never replace it with a
    // tenant/login-specific subset.
    if (!sessionIds.length) {
      await this.cacheService.setSessionsStats({
        active,
        total: sessions.length,
        byStatus,
      });
    }

    return {
      sessions: {
        active,
        total: sessions.length,
        byStatus,
      },
      messages: {
        sent,
        received,
        failed,
        today: { sent: todaySent, received: todayReceived },
      },
    };
  }

  async getMessageStats(
    period: '24h' | '3d' | '7d' | '30d',
    groupIds?: readonly string[],
    sessionIds?: readonly string[],
  ): Promise<MessageStats> {
    const normalizedGroupIds = [...new Set(groupIds ?? [])];
    const normalizedSessionIds = [...new Set(sessionIds ?? [])];
    // Filter values are user-controlled and have effectively unbounded cardinality. Keep the
    // bounded all-conversations shapes memoized, while React Query caches each selected group set in
    // the dashboard for the same 30-second window.
    if (normalizedGroupIds.length || normalizedSessionIds.length) {
      return this.loadMessageStats(period, normalizedGroupIds, normalizedSessionIds);
    }
    return this.memoized(`messages:${period}`, () => this.loadMessageStats(period));
  }

  /**
   * Load an exact half-open analytics window (`since <= createdAt < until`). BigQuery exports use
   * this instead of the dashboard's rolling range so a retry always produces the same snapshot and
   * a message on the window boundary cannot be exported twice.
   */
  async getMessageStatsForRange(
    since: Date,
    until: Date,
    groupIds: readonly string[] = [],
    sessionIds: readonly string[] = [],
  ): Promise<MessageStats> {
    if (!Number.isFinite(since.getTime()) || !Number.isFinite(until.getTime()) || since >= until) {
      throw new RangeError('Analytics range must have valid dates with since before until');
    }
    return this.loadMessageStatsRange(since, until, 'day', [...new Set(groupIds)], [...new Set(sessionIds)]);
  }

  /**
   * Aggregate exact duplicate outgoing content across every destination without exposing chat/group
   * identifiers. Delivery/read/reaction counts are additive per sent copy. Poll votes contain only
   * option totals; hashed voter keys stored locally are never returned.
   */
  async getIndividualMessageAnalyticsForRange(
    since: Date,
    until: Date,
    sessionIds: readonly string[] = [],
    groupIds: readonly string[] = [],
  ): Promise<IndividualMessageAnalytics[]> {
    if (!Number.isFinite(since.getTime()) || !Number.isFinite(until.getTime()) || since >= until) {
      throw new RangeError('Analytics range must have valid dates with since before until');
    }
    const normalizedSessionIds = [...new Set(sessionIds)];
    const normalizedGroupIds = [...new Set(groupIds)];
    const query = this.messageRepo
      .createQueryBuilder('m')
      .select([
        'm.type',
        'm.body',
        'm.metadata',
        'm.deliveryCount',
        'm.readCount',
        'm.reactionCount',
        'm.timestamp',
        'm.createdAt',
        'm.sessionId',
        'm.chatId',
        'm.waMessageId',
        'm.from',
      ])
      .addSelect('m.deliveredTo')
      .addSelect('m.readBy')
      .where('m.direction = :direction', { direction: MessageDirection.OUTGOING })
      .andWhere('m.status NOT IN (:...excluded)', { excluded: [MessageStatus.PENDING, MessageStatus.FAILED] })
      .andWhere(
        `((m.timestamp >= :sinceSeconds AND m.timestamp < :untilSeconds)
        OR ((m.timestamp IS NULL OR m.timestamp <= 0) AND m.createdAt >= :since AND m.createdAt < :until))`,
        {
          sinceSeconds: Math.ceil(since.getTime() / 1000),
          untilSeconds: Math.ceil(until.getTime() / 1000),
          since,
          until,
        },
      );
    if (normalizedSessionIds.length)
      query.andWhere('m.sessionId IN (:...sessionIds)', { sessionIds: normalizedSessionIds });
    if (normalizedGroupIds.length) query.andWhere('m.chatId IN (:...groupIds)', { groupIds: normalizedGroupIds });
    const messages = await query.getMany();
    const receiptSessionIds = [
      ...new Set(messages.filter(m => m.deliveredTo?.length || m.readBy?.length).map(m => m.sessionId)),
    ];
    const senderPhones = new Map<string, string | null>();
    for (let i = 0; i < receiptSessionIds.length; i += 400) {
      const sessions = await this.sessionRepo.find({
        where: { id: In(receiptSessionIds.slice(i, i + 400)) },
        select: { id: true, phone: true },
      });
      for (const session of sessions) senderPhones.set(session.id, session.phone);
    }

    const replyCounts = new Map<string, number>();
    const messageKey = (session: string, chat: string, id: string) => JSON.stringify([session, chat, id]);
    if (messages.some(message => message.waMessageId)) {
      const quotedId =
        this.dataDbType === 'postgres'
          ? `CAST(m.metadata AS jsonb) #>> '{quotedMessage,id}'`
          : `json_extract(m.metadata, '$.quotedMessage.id')`;
      const replies = this.messageRepo
        .createQueryBuilder('m')
        .select('m.sessionId', 'session')
        .addSelect('m.chatId', 'chat')
        .addSelect(quotedId, 'quoted_id')
        .addSelect('COUNT(*)', 'count')
        .where('m.direction = :direction', { direction: MessageDirection.INCOMING })
        .andWhere('m.createdAt >= :since AND m.createdAt < :until', { since, until })
        .andWhere(`(${quotedId}) IS NOT NULL`)
        .groupBy('m.sessionId')
        .addGroupBy('m.chatId')
        .addGroupBy(quotedId);
      if (normalizedSessionIds.length)
        replies.andWhere('m.sessionId IN (:...sessionIds)', { sessionIds: normalizedSessionIds });
      if (normalizedGroupIds.length) replies.andWhere('m.chatId IN (:...groupIds)', { groupIds: normalizedGroupIds });
      for (const reply of await replies.getRawMany<{
        session: string;
        chat: string;
        quoted_id: string;
        count: string;
      }>()) {
        replyCounts.set(messageKey(reply.session, reply.chat, reply.quoted_id), Number(reply.count));
      }
    }

    const aggregates = new Map<
      string,
      Omit<IndividualMessageAnalytics, 'sentAt' | 'firstSentAt' | 'lastSentAt' | 'pollMemberCount'> & {
        first: number;
        last: number;
        pollVotes: Map<string, number>;
        pollVoters: Set<string>;
        pollOptions: string[];
        reactions: Map<string, number>;
      }
    >();
    const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Kolkata', dateStyle: 'short' });
    for (const message of messages) {
      const timestamp = Number(message.timestamp);
      const sentAt = timestamp > 0 ? timestamp * 1000 : message.createdAt.getTime();
      const messageDate = dayFormat.format(sentAt);
      const metadata = message.metadata && typeof message.metadata === 'object' ? message.metadata : {};
      const poll =
        message.type === 'poll' && metadata.poll && typeof metadata.poll === 'object'
          ? (metadata.poll as Record<string, unknown>)
          : undefined;
      const pollOptions = Array.isArray(poll?.options)
        ? poll.options
            .map(String)
            .map(option => option.trim())
            .filter(Boolean)
        : [];
      const pollQuestion = typeof poll?.question === 'string' ? poll.question.trim() : '';
      const messageText = pollQuestion || message.body?.trim() || '' || null;
      const key = JSON.stringify([messageDate, message.type || 'unknown', messageText, pollOptions]);
      let aggregate = aggregates.get(key);
      if (!aggregate) {
        aggregate = {
          messageDate,
          first: sentAt,
          last: sentAt,
          sentMemberCount: 0,
          replyCount: 0,
          messageType: message.type || 'unknown',
          messageText,
          sentCount: 0,
          deliveredCount: 0,
          readCount: 0,
          reactedMessages: 0,
          reactionCount: 0,
          reactionBreakdown: [],
          pollOptionVotes: [],
          pollVotes: new Map(pollOptions.map(option => [option, 0])),
          pollVoters: new Set(),
          pollOptions,
          reactions: new Map(),
        };
        aggregates.set(key, aggregate);
      }
      aggregate.first = Math.min(aggregate.first, sentAt);
      aggregate.last = Math.max(aggregate.last, sentAt);
      const snapshot = metadata.sentMemberCount;
      const members =
        typeof snapshot === 'number' && Number.isSafeInteger(snapshot) && snapshot >= 0
          ? snapshot
          : /@(?:c\.us|s\.whatsapp\.net|lid)$/.test(message.chatId)
            ? 1
            : null;
      aggregate.sentMemberCount =
        aggregate.sentMemberCount === null || members === null ? null : aggregate.sentMemberCount + members;
      if (message.waMessageId)
        aggregate.replyCount +=
          replyCounts.get(messageKey(message.sessionId, message.chatId, message.waMessageId)) ?? 0;
      aggregate.sentCount += 1;
      const recordedDelivered = receiptMembers(message.deliveredTo);
      const recordedReads = receiptMembers(message.readBy);
      const senderPhone = senderPhones.get(message.sessionId);
      const readCount = recordedReads.length
        ? recipientSet(recordedReads, message.chatId, message.from, senderPhone).size
        : (message.readCount ?? 0);
      const deliveredCount =
        recordedDelivered.length || recordedReads.length
          ? recipientSet([...recordedDelivered, ...recordedReads], message.chatId, message.from, senderPhone).size
          : (message.deliveryCount ?? 0);
      aggregate.deliveredCount += isIndividualWid(message.chatId) ? Math.min(1, deliveredCount) : deliveredCount;
      aggregate.readCount += isIndividualWid(message.chatId) ? Math.min(1, readCount) : readCount;
      aggregate.reactionCount += message.reactionCount ?? 0;
      if ((message.reactionCount ?? 0) > 0) aggregate.reactedMessages += 1;
      const reactions =
        metadata.reactions && typeof metadata.reactions === 'object'
          ? (metadata.reactions as Record<string, unknown>)
          : {};
      for (const emoji of Object.values(reactions)) {
        if (typeof emoji === 'string' && emoji) {
          aggregate.reactions.set(emoji, (aggregate.reactions.get(emoji) ?? 0) + 1);
        }
      }

      const votes = poll?.votes && typeof poll.votes === 'object' ? (poll.votes as Record<string, unknown>) : {};
      for (const [voter, selected] of Object.entries(votes)) {
        if (!Array.isArray(selected)) continue;
        const options = new Set(
          selected.filter((value): value is string => typeof value === 'string' && !!value.trim()),
        );
        if (options.size) aggregate.pollVoters.add(voter);
        for (const option of options) {
          aggregate.pollVotes.set(option, (aggregate.pollVotes.get(option) ?? 0) + 1);
        }
      }
    }

    return [...aggregates.values()]
      .map(({ pollVotes, pollVoters, pollOptions, reactions, first, last, ...aggregate }) => ({
        ...aggregate,
        firstSentAt: new Date(first).toISOString(),
        lastSentAt: new Date(last).toISOString(),
        sentAt: new Date(first + (last - first) / 2).toISOString(),
        pollMemberCount: aggregate.messageType === 'poll' ? pollVoters.size : null,
        reactionBreakdown: [...reactions.entries()]
          .map(([emoji, count]) => ({ emoji, count }))
          .sort((left, right) => right.count - left.count || left.emoji.localeCompare(right.emoji)),
        pollOptionVotes: [
          ...pollOptions.map(option => ({ option, voterCount: pollVotes.get(option) ?? 0 })),
          ...[...pollVotes.entries()]
            .filter(([option]) => !pollOptions.includes(option))
            .map(([option, voterCount]) => ({ option, voterCount })),
        ],
      }))
      .sort(
        (left, right) =>
          right.sentCount - left.sentCount ||
          left.messageType.localeCompare(right.messageType) ||
          (left.messageText ?? '').localeCompare(right.messageText ?? ''),
      );
  }

  getIndividualMessageAnalytics(
    period: '24h' | '3d' | '7d' | '30d',
    sessionIds: readonly string[] = [],
    groupIds: readonly string[] = [],
  ): Promise<IndividualMessageAnalytics[]> {
    const until = new Date();
    return this.getIndividualMessageAnalyticsForRange(this.getPeriodStart(period, until), until, sessionIds, groupIds);
  }

  async getGroupAnalytics(sessionId: string, groupIds: readonly string[], days: number): Promise<GroupAnalytics> {
    if (!Number.isInteger(days) || days < 1 || days > 90) {
      throw new RangeError('Analytics days must be an integer from 1 to 90');
    }
    if ((await this.sessionRepo.count({ where: { id: sessionId } })) === 0) {
      throw new NotFoundException('Session not found');
    }

    const normalizedGroupIds = [...new Set(groupIds)];
    const until = new Date();
    const since = new Date(until.getTime() - days * 24 * 60 * 60 * 1000);
    const analytics = await this.loadMessageStatsRange(
      since,
      until,
      days === 1 ? 'hour' : 'day',
      normalizedGroupIds,
      [sessionId],
      true,
    );

    return {
      windowStart: since.toISOString(),
      windowEnd: until.toISOString(),
      days,
      groupIds: normalizedGroupIds,
      analytics,
    };
  }

  /** Minimal session-scoped aggregate used for each saved target audience in BigQuery exports. */
  async getTargetAudienceStatsForRange(
    since: Date,
    until: Date,
    sessionId: string,
    groupIds: readonly string[],
  ): Promise<TargetAudienceAnalyticsSummary> {
    if (!Number.isFinite(since.getTime()) || !Number.isFinite(until.getTime()) || since >= until) {
      throw new RangeError('Analytics range must have valid dates with since before until');
    }
    const normalizedGroupIds = [...new Set(groupIds.map(id => id.trim()).filter(Boolean))];
    if (!normalizedGroupIds.length) {
      return {
        sent: 0,
        received: 0,
        interactions: 0,
        activeGroups: 0,
        deliveredRecipients: 0,
        readRecipients: 0,
        reactedMessages: 0,
        emojiReactions: 0,
      };
    }

    const raw = await this.messageRepo
      .createQueryBuilder('m')
      .select(`SUM(CASE WHEN m.direction = 'outgoing' THEN 1 ELSE 0 END)`, 'sent')
      .addSelect(`SUM(CASE WHEN m.direction = 'incoming' THEN 1 ELSE 0 END)`, 'received')
      .addSelect(`COUNT(DISTINCT m.chatId)`, 'interactions')
      .addSelect(`COUNT(DISTINCT m.chatId)`, 'activeGroups')
      .addSelect(`SUM(CASE WHEN m.direction = 'outgoing' AND m.reactionCount > 0 THEN 1 ELSE 0 END)`, 'reactedMessages')
      .addSelect(`SUM(CASE WHEN m.direction = 'outgoing' THEN m.reactionCount ELSE 0 END)`, 'emojiReactions')
      .where('m.createdAt >= :since', { since })
      .andWhere('m.createdAt < :until', { until })
      .andWhere('m.sessionId = :sessionId', { sessionId })
      .andWhere('m.chatId IN (:...groupIds)', { groupIds: normalizedGroupIds })
      .getRawOne<{
        sent: string;
        received: string;
        interactions: string;
        activeGroups: string;
        reactedMessages: string;
        emojiReactions: string;
      }>();
    const receipts = await this.getReceiptAudiences(since, until, normalizedGroupIds, sessionId);
    const receiptTotals = this.sumReceiptAudiences(receipts.byChat.values());

    return {
      sent: parseInt(raw?.sent || '0'),
      received: parseInt(raw?.received || '0'),
      interactions: parseInt(raw?.interactions || '0'),
      activeGroups: parseInt(raw?.activeGroups || '0'),
      deliveredRecipients: receiptTotals.delivered,
      readRecipients: receiptTotals.read,
      reactedMessages: parseInt(raw?.reactedMessages || '0'),
      emojiReactions: parseInt(raw?.emojiReactions || '0'),
    };
  }

  private async loadMessageStats(
    period: '24h' | '3d' | '7d' | '30d',
    groupIds: readonly string[] = [],
    sessionIds: readonly string[] = [],
  ): Promise<MessageStats> {
    const since = this.getPeriodStart(period);
    const interval = period === '24h' ? 'hour' : 'day';
    return this.loadMessageStatsRange(since, undefined, interval, groupIds, sessionIds);
  }

  private async loadMessageStatsRange(
    since: Date,
    until: Date | undefined,
    interval: 'hour' | 'day',
    groupIds: readonly string[],
    sessionIds: readonly string[] = [],
    restrictBreakdownToGroupIds = false,
  ): Promise<MessageStats> {
    // One bounded aggregate supplies the analytics KPI cards. An interaction is one distinct
    // session-and-chat pair with recorded inbound or outbound activity in the period; unlike raw
    // message volume this answers "how many conversations did we engage with?".
    const memberValue =
      this.dataDbType === 'postgres'
        ? `CASE WHEN jsonb_typeof(CAST(m.metadata AS jsonb) -> 'sentMemberCount') = 'number'
          THEN CAST(CAST(m.metadata AS jsonb) ->> 'sentMemberCount' AS NUMERIC) END`
        : `CASE WHEN json_type(m.metadata, '$.sentMemberCount') IN ('integer', 'real')
          THEN json_extract(m.metadata, '$.sentMemberCount') END`;
    const intendedRecipients = `COALESCE(
      CASE WHEN (${memberValue}) >= 0 THEN (${memberValue}) END,
      CASE WHEN m.chatId LIKE '%@c.us' OR m.chatId LIKE '%@s.whatsapp.net' OR m.chatId LIKE '%@lid' THEN 1 END
    )`;
    const wasSent = `m.direction = 'outgoing' AND m.status NOT IN ('pending', 'failed')`;
    const summaryQuery = this.messageRepo
      .createQueryBuilder('m')
      .select(`SUM(CASE WHEN m.direction = 'outgoing' THEN 1 ELSE 0 END)`, 'sent')
      .addSelect(`SUM(CASE WHEN ${wasSent} THEN ${intendedRecipients} END)`, 'sentRecipients')
      .addSelect(
        `SUM(CASE WHEN ${wasSent} AND (${intendedRecipients}) IS NULL THEN 1 ELSE 0 END)`,
        'unknownSentAudienceMessages',
      )
      .addSelect(`SUM(CASE WHEN m.direction = 'incoming' THEN 1 ELSE 0 END)`, 'received')
      .addSelect(`SUM(CASE WHEN m.direction = 'outgoing' AND m.reactionCount > 0 THEN 1 ELSE 0 END)`, 'reactedMessages')
      .addSelect(`SUM(CASE WHEN m.direction = 'outgoing' THEN m.reactionCount ELSE 0 END)`, 'emojiReactions')
      // A chat JID can appear under multiple sessions; those are separate operator conversations.
      // `||` string concatenation is shared by SQLite and PostgreSQL, unlike multi-column
      // COUNT(DISTINCT ...), whose syntax differs between the two engines.
      .addSelect(`COUNT(DISTINCT (m.sessionId || ':' || m.chatId))`, 'interactions')
      .where('m.createdAt >= :since', { since });
    if (until) summaryQuery.andWhere('m.createdAt < :until', { until });
    if (groupIds.length) summaryQuery.andWhere('m.chatId IN (:...groupIds)', { groupIds });
    if (sessionIds.length)
      summaryQuery.andWhere('m.sessionId IN (:...summarySessionIds)', { summarySessionIds: sessionIds });
    const summaryRaw = await summaryQuery.getRawOne<{
      sent: string;
      sentRecipients: string | number | null;
      unknownSentAudienceMessages: string;
      received: string;
      interactions: string;
      reactedMessages: string;
      emojiReactions: string;
    }>();

    // Load all chats once because groupBreakdown intentionally remains unfiltered. Headline metrics
    // are then reduced to the selected chat set without erasing receipt totals for comparison rows.
    const receiptAudiences = await this.getReceiptAudiences(
      since,
      until,
      restrictBreakdownToGroupIds ? groupIds : [],
      undefined,
      sessionIds,
    );
    const receiptAudienceByChat = receiptAudiences.byChat;
    const summaryReceiptTotals = this.sumReceiptAudiences(
      groupIds.length ? groupIds.map(groupId => receiptAudienceByChat.get(groupId)) : receiptAudienceByChat.values(),
    );

    const unknownSentAudienceMessages = Number(summaryRaw?.unknownSentAudienceMessages ?? 0);
    const recordedSentRecipients = summaryRaw?.sentRecipients == null ? null : Number(summaryRaw.sentRecipients);
    const summary: MessageAnalyticsSummary = {
      sent: parseInt(summaryRaw?.sent || '0'),
      sentRecipients: unknownSentAudienceMessages > 0 ? null : (recordedSentRecipients ?? 0),
      recordedSentRecipients,
      unknownSentAudienceMessages,
      received: parseInt(summaryRaw?.received || '0'),
      interactions: parseInt(summaryRaw?.interactions || '0'),
      deliveredRecipients: summaryReceiptTotals.delivered,
      readRecipients: summaryReceiptTotals.read,
      reactedMessages: parseInt(summaryRaw?.reactedMessages || '0'),
      emojiReactions: parseInt(summaryRaw?.emojiReactions || '0'),
    };

    // Time series - using raw query for SQLite compatibility
    const timeSeries = await this.getTimeSeries(since, until, interval, groupIds, sessionIds);

    // By type. Rows with no body AND no metadata are content-less system/event rows (e.g. @lid
    // privacy-user events the engine maps to `unknown`) — counting them would put a misleading
    // "unknown" slice in the by-type chart, so they're excluded from the aggregation.
    const byTypeQuery = this.messageRepo
      .createQueryBuilder('m')
      .select('m.type', 'type')
      .addSelect('m.direction', 'direction')
      .addSelect('COUNT(*)', 'count')
      .where('m.createdAt >= :since', { since })
      // Keep the OR branches inside one predicate. Without the outer parentheses, SQL precedence
      // lets any row with a body bypass the date and optional group filters.
      .andWhere("((m.body IS NOT NULL AND m.body != '') OR m.metadata IS NOT NULL)");
    if (until) byTypeQuery.andWhere('m.createdAt < :until', { until });
    if (groupIds.length) byTypeQuery.andWhere('m.chatId IN (:...groupIds)', { groupIds });
    if (sessionIds.length) byTypeQuery.andWhere('m.sessionId IN (:...typeSessionIds)', { typeSessionIds: sessionIds });
    const byTypeRaw = await byTypeQuery
      .groupBy('m.type')
      .addGroupBy('m.direction')
      .getRawMany<{ type: string | null; direction: MessageDirection; count: string }>();

    const byType: Record<string, number> = {};
    const byTypeBreakdownMap = new Map<string, { sent: number; received: number; total: number }>();
    for (const row of byTypeRaw) {
      const type = row.type || 'unknown';
      const count = parseInt(row.count);
      byType[type] = (byType[type] || 0) + count;
      const breakdown = byTypeBreakdownMap.get(type) ?? { sent: 0, received: 0, total: 0 };
      if (row.direction === MessageDirection.OUTGOING) breakdown.sent += count;
      if (row.direction === MessageDirection.INCOMING) breakdown.received += count;
      breakdown.total += count;
      byTypeBreakdownMap.set(type, breakdown);
    }
    const byTypeBreakdown = Array.from(byTypeBreakdownMap, ([type, counts]) => {
      const audiencesByChat = receiptAudiences.byTypeAndChat.get(type);
      const receiptTotals = this.sumReceiptAudiences(
        groupIds.length ? groupIds.map(groupId => audiencesByChat?.get(groupId)) : (audiencesByChat?.values() ?? []),
      );
      return {
        type,
        ...counts,
        deliveredRecipients: receiptTotals.delivered,
        readRecipients: receiptTotals.read,
      };
    }).sort((a, b) => b.total - a.total || a.type.localeCompare(b.type));

    // By session
    const bySessionQuery = this.messageRepo
      .createQueryBuilder('m')
      .select('m.sessionId', 'sessionId')
      .addSelect('m.direction', 'direction')
      .addSelect('COUNT(*)', 'count')
      .where('m.createdAt >= :since', { since });
    if (until) bySessionQuery.andWhere('m.createdAt < :until', { until });
    if (groupIds.length) bySessionQuery.andWhere('m.chatId IN (:...groupIds)', { groupIds });
    if (sessionIds.length) bySessionQuery.andWhere('m.sessionId IN (:...bySessionIds)', { bySessionIds: sessionIds });
    const bySessionRaw = await bySessionQuery
      .groupBy('m.sessionId')
      .addGroupBy('m.direction')
      .getRawMany<{ sessionId: string; direction: string; count: string }>();

    const sessionMap = new Map<string, { sent: number; received: number }>();
    for (const row of bySessionRaw) {
      if (!sessionMap.has(row.sessionId)) {
        sessionMap.set(row.sessionId, { sent: 0, received: 0 });
      }
      const entry = sessionMap.get(row.sessionId)!;
      if (row.direction === 'outgoing') entry.sent = parseInt(row.count);
      else entry.received = parseInt(row.count);
    }

    const sessions = sessionIds.length
      ? await this.sessionRepo.createQueryBuilder('s').where('s.id IN (:...sessionIds)', { sessionIds }).getMany()
      : await this.sessionRepo.find();
    const sessionNames = new Map(sessions.map(s => [s.id, s.name]));

    const bySession = Array.from(sessionMap.entries()).map(([sessionId, stats]) => ({
      sessionId,
      name: sessionNames.get(sessionId) || 'Unknown',
      ...stats,
    }));

    // Top chats
    const topChatsQuery = this.messageRepo
      .createQueryBuilder('m')
      .select('m.chatId', 'chatId')
      .addSelect('COUNT(*)', 'messageCount')
      .addSelect('MAX(m.chatName)', 'chatName')
      .addSelect(`SUM(CASE WHEN m.direction = 'outgoing' THEN 1 ELSE 0 END)`, 'sent')
      .addSelect(`SUM(CASE WHEN m.direction = 'incoming' THEN 1 ELSE 0 END)`, 'received')
      .addSelect(maxCreatedAtSql(this.dataDbType), 'lastActive')
      .where('m.createdAt >= :since', { since });
    if (until) topChatsQuery.andWhere('m.createdAt < :until', { until });
    if (groupIds.length) topChatsQuery.andWhere('m.chatId IN (:...groupIds)', { groupIds });
    if (sessionIds.length)
      topChatsQuery.andWhere('m.sessionId IN (:...topChatSessionIds)', { topChatSessionIds: sessionIds });
    const topChats = await topChatsQuery
      .groupBy('m.chatId')
      // Order by the aggregate expression, not the "messageCount" alias: Postgres folds an unquoted
      // ORDER BY messageCount to lowercase and 42703s against the quoted alias (SQLite tolerated it).
      .orderBy('COUNT(*)', 'DESC')
      // A bounded but useful window for the dashboard's local name/phone search. Ten rows made the
      // search appear broken for every contact outside the tiny chart-oriented result.
      .limit(1000)
      .getRawMany<{
        chatId: string;
        messageCount: string;
        chatName: string | null;
        sent: string;
        received: string;
        lastActive: string;
      }>();

    // Keep this query independent of groupIds so the response always contains every group available
    // in the selected period. The dashboard uses it both as the filter's option list and as the
    // comparative group-level table while the headline/chart queries drill into one group.
    const groupBreakdownQuery = this.messageRepo
      .createQueryBuilder('m')
      .select('m.chatId', 'groupId')
      .addSelect('MAX(m.chatName)', 'groupName')
      .addSelect(`SUM(CASE WHEN m.direction = 'outgoing' THEN 1 ELSE 0 END)`, 'sent')
      .addSelect(`SUM(CASE WHEN m.direction = 'incoming' THEN 1 ELSE 0 END)`, 'received')
      .addSelect(`SUM(CASE WHEN m.direction = 'outgoing' AND m.reactionCount > 0 THEN 1 ELSE 0 END)`, 'reactedMessages')
      .addSelect(`SUM(CASE WHEN m.direction = 'outgoing' THEN m.reactionCount ELSE 0 END)`, 'emojiReactions')
      .addSelect('COUNT(*)', 'total')
      .where('m.createdAt >= :since', { since })
      .andWhere('m.chatId LIKE :groupSuffix', { groupSuffix: '%@g.us' })
      .groupBy('m.chatId');
    if (until) groupBreakdownQuery.andWhere('m.createdAt < :until', { until });
    if (restrictBreakdownToGroupIds && groupIds.length) {
      groupBreakdownQuery.andWhere('m.chatId IN (:...breakdownGroupIds)', { breakdownGroupIds: groupIds });
    }
    if (sessionIds.length) {
      groupBreakdownQuery.andWhere('m.sessionId IN (:...groupSessionIds)', { groupSessionIds: sessionIds });
    }
    const groupBreakdownRaw = await groupBreakdownQuery.orderBy('COUNT(*)', 'DESC').getRawMany<{
      groupId: string;
      groupName: string | null;
      sent: string;
      received: string;
      total: string;
      reactedMessages: string;
      emojiReactions: string;
    }>();

    return {
      summary,
      timeSeries,
      byType,
      byTypeBreakdown,
      bySession,
      topChats: topChats.map(c => {
        const audience = receiptAudienceByChat.get(c.chatId);
        return {
          chatId: c.chatId,
          chatName: c.chatName ?? null,
          sent: parseInt(c.sent || '0'),
          received: parseInt(c.received || '0'),
          messageCount: parseInt(c.messageCount),
          deliveredRecipients: audience?.delivered.size ?? 0,
          readRecipients: audience?.read.size ?? 0,
          lastActive: c.lastActive,
        };
      }),
      groupBreakdown: groupBreakdownRaw.map(group => {
        const audience = receiptAudienceByChat.get(group.groupId);
        return {
          groupId: group.groupId,
          groupName: group.groupName ?? null,
          sent: parseInt(group.sent || '0'),
          received: parseInt(group.received || '0'),
          total: parseInt(group.total || '0'),
          deliveredRecipients: audience?.delivered.size ?? 0,
          readRecipients: audience?.read.size ?? 0,
          reactedMessages: parseInt(group.reactedMessages || '0'),
          emojiReactions: parseInt(group.emojiReactions || '0'),
        };
      }),
    };
  }

  /**
   * Unique people who acknowledged at least one outgoing message, grouped both by chat and by
   * type-within-chat. The denormalized integer columns answer per-message questions, but summing
   * them makes the same member appear once for every message they received. Merge the hidden
   * recipient sets instead; the SQL content flag keeps type analytics aligned without loading
   * message bodies or media metadata.
   */
  private async getReceiptAudiences(
    since: Date,
    until?: Date,
    groupIds: readonly string[] = [],
    sessionId?: string,
    sessionIds: readonly string[] = [],
  ): Promise<ReceiptAudiences> {
    const query = this.messageRepo
      .createQueryBuilder('m')
      .select('m.chatId', 'chatId')
      .addSelect('m.type', 'type')
      .addSelect('m.deliveredTo', 'deliveredTo')
      .addSelect('m.readBy', 'readBy')
      .addSelect('m.from', 'sender')
      .leftJoin(Session, 'receiptSession', 'receiptSession.id = m.sessionId')
      .addSelect('receiptSession.phone', 'senderPhone')
      // Keep the by-type receipt rows aligned with the byType aggregation without selecting body
      // or metadata payloads (which can contain large inline media). Summary/chat audiences still
      // include every receipt-bearing outgoing row.
      .addSelect(
        "CASE WHEN ((m.body IS NOT NULL AND m.body != '') OR m.metadata IS NOT NULL) THEN 1 ELSE 0 END",
        'hasContent',
      )
      .where('m.createdAt >= :since', { since })
      .andWhere('m.direction = :direction', { direction: MessageDirection.OUTGOING })
      .andWhere('(m.deliveryCount > 0 OR m.readCount > 0)');
    if (until) query.andWhere('m.createdAt < :until', { until });
    if (groupIds.length) query.andWhere('m.chatId IN (:...receiptGroupIds)', { receiptGroupIds: groupIds });
    if (sessionId) query.andWhere('m.sessionId = :receiptSessionId', { receiptSessionId: sessionId });
    if (sessionIds.length) {
      query.andWhere('m.sessionId IN (:...receiptSessionIds)', { receiptSessionIds: sessionIds });
    }

    const rows = await query.getRawMany<{
      chatId: string;
      type: string | null;
      deliveredTo: unknown;
      readBy: unknown;
      sender: string;
      senderPhone: string | null;
      hasContent: number | string | boolean;
    }>();
    const byChat = new Map<string, ReceiptAudience>();
    const byTypeAndChat = new Map<string, Map<string, ReceiptAudience>>();
    for (const row of rows) {
      let chat = byChat.get(row.chatId);
      if (!chat) {
        chat = { delivered: new Set(), read: new Set() };
        byChat.set(row.chatId, chat);
      }
      const readMembers = receiptMembers(row.readBy);
      const read = recipientSet(readMembers, row.chatId, row.sender, row.senderPhone);
      const delivered = recipientSet(
        [...receiptMembers(row.deliveredTo), ...readMembers],
        row.chatId,
        row.sender,
        row.senderPhone,
      );
      for (const member of delivered) chat.delivered.add(member);
      for (const member of read) chat.read.add(member);

      if (row.hasContent === false || row.hasContent === 0 || row.hasContent === '0') continue;
      const type = row.type || 'unknown';
      let chatsForType = byTypeAndChat.get(type);
      if (!chatsForType) {
        chatsForType = new Map();
        byTypeAndChat.set(type, chatsForType);
      }
      let typedChat = chatsForType.get(row.chatId);
      if (!typedChat) {
        typedChat = { delivered: new Set(), read: new Set() };
        chatsForType.set(row.chatId, typedChat);
      }
      for (const member of delivered) typedChat.delivered.add(member);
      for (const member of read) typedChat.read.add(member);
    }
    return { byChat, byTypeAndChat };
  }

  /** Add each chat's distinct audience; a person present in two groups counts once in each group. */
  private sumReceiptAudiences(audiences: Iterable<ReceiptAudience | undefined>): {
    delivered: number;
    read: number;
  } {
    let delivered = 0;
    let read = 0;
    for (const audience of audiences) {
      if (!audience) continue;
      delivered += audience.delivered.size;
      read += audience.read.size;
    }
    return { delivered, read };
  }

  async getSessionStats(sessionId: string): Promise<SessionStats> {
    // The memo has no write-path hook, so a `session:<id>` entry can outlive its session row and
    // would keep serving a deleted session's stats until the TTL expires. Re-check existence on
    // every call — a cheap primary-key lookup next to the aggregate scans the memo exists to
    // avoid — and drop the stale entry instead of serving it.
    const key = `session:${sessionId}`;
    if ((await this.sessionRepo.count({ where: { id: sessionId } })) === 0) {
      this.memo.delete(key);
      throw new NotFoundException('Session not found');
    }
    return this.memoized(key, () => this.loadSessionStats(sessionId));
  }

  private async loadSessionStats(sessionId: string): Promise<SessionStats> {
    const session = await this.sessionRepo.findOne({ where: { id: sessionId } });
    if (!session) {
      throw new NotFoundException('Session not found');
    }

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    // Message counts
    const stats = await this.messageRepo
      .createQueryBuilder('m')
      .select('m.direction', 'direction')
      .addSelect('COUNT(*)', 'count')
      .where('m.sessionId = :sessionId', { sessionId })
      .groupBy('m.direction')
      .getRawMany<{ direction: string; count: string }>();

    const todayCount = await this.messageRepo
      .createQueryBuilder('m')
      .where('m.sessionId = :sessionId', { sessionId })
      .andWhere('m.createdAt >= :todayStart', { todayStart })
      .getCount();

    const sent = parseInt(stats.find(s => s.direction === 'outgoing')?.count || '0');
    const received = parseInt(stats.find(s => s.direction === 'incoming')?.count || '0');

    // Count failed messages for this session
    const failed = await this.messageRepo.count({
      where: { sessionId, status: MessageStatus.FAILED },
    });

    // Top chats for this session
    const topChats = await this.messageRepo
      .createQueryBuilder('m')
      .select('m.chatId', 'chatId')
      .addSelect('COUNT(*)', 'count')
      .addSelect(maxCreatedAtSql(this.dataDbType), 'lastActive')
      .addSelect('MAX(m.chatName)', 'chatName')
      .where('m.sessionId = :sessionId', { sessionId })
      .groupBy('m.chatId')
      .orderBy('count', 'DESC')
      .limit(10)
      .getRawMany<{ chatId: string; count: string; lastActive: string; chatName: string | null }>();

    // Hourly activity (last 24h)
    const hourlyActivity = await this.getHourlyActivity(sessionId);

    return {
      session: { id: session.id, name: session.name, status: session.status },
      messages: { sent, received, today: todayCount, failed },
      topChats: topChats.map(c => ({
        chatId: c.chatId,
        chatName: c.chatName ?? null,
        count: parseInt(c.count),
        lastActive: c.lastActive,
      })),
      hourlyActivity,
    };
  }

  private getPeriodStart(period: '24h' | '3d' | '7d' | '30d', now = new Date()): Date {
    switch (period) {
      case '24h':
        return new Date(now.getTime() - 24 * 60 * 60 * 1000);
      case '3d':
        return new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
      case '7d':
        return new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      case '30d':
        return new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    }
  }

  private async getTimeSeries(
    since: Date,
    until: Date | undefined,
    interval: 'hour' | 'day',
    groupIds: readonly string[] = [],
    sessionIds: readonly string[] = [],
  ): Promise<TimeSeriesPoint[]> {
    // Alias the bucket as `bucket`, not `timestamp`: `timestamp` is a reserved type keyword in
    // PostgreSQL, so `GROUP BY timestamp` is not read as the output alias and the query 500s
    // ("column m.createdAt must appear in the GROUP BY"). SQLite tolerates it, hence the dialect-only
    // bug. The API field stays `timestamp` (mapped below).
    const query = this.messageRepo
      .createQueryBuilder('m')
      .select(timeSeriesTimestampSql(this.dataDbType, interval), 'bucket')
      .addSelect(`SUM(CASE WHEN m.direction = 'outgoing' THEN 1 ELSE 0 END)`, 'sent')
      .addSelect(`SUM(CASE WHEN m.direction = 'incoming' THEN 1 ELSE 0 END)`, 'received')
      .where('m.createdAt >= :since', { since });
    if (until) query.andWhere('m.createdAt < :until', { until });
    if (groupIds.length) query.andWhere('m.chatId IN (:...groupIds)', { groupIds });
    if (sessionIds.length)
      query.andWhere('m.sessionId IN (:...timeSeriesSessionIds)', { timeSeriesSessionIds: sessionIds });
    const raw = await query
      .groupBy('bucket')
      .orderBy('bucket', 'ASC')
      .getRawMany<{ bucket: string; sent: string; received: string }>();

    return raw.map(r => ({
      timestamp: r.bucket,
      sent: parseInt(r.sent || '0'),
      received: parseInt(r.received || '0'),
    }));
  }

  private async getHourlyActivity(sessionId: string): Promise<Array<{ hour: number; sent: number; received: number }>> {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const raw = await this.messageRepo
      .createQueryBuilder('m')
      .select(hourBucketSql(this.dataDbType), 'hour')
      .addSelect(`SUM(CASE WHEN m.direction = 'outgoing' THEN 1 ELSE 0 END)`, 'sent')
      .addSelect(`SUM(CASE WHEN m.direction = 'incoming' THEN 1 ELSE 0 END)`, 'received')
      .where('m.sessionId = :sessionId', { sessionId })
      .andWhere('m.createdAt >= :since', { since })
      .groupBy('hour')
      .orderBy('hour', 'ASC')
      .getRawMany<{ hour: string; sent: string; received: string }>();

    // Fill in missing hours
    const result: Array<{ hour: number; sent: number; received: number }> = [];
    const hourMap = new Map(raw.map(r => [parseInt(r.hour), r]));

    for (let h = 0; h < 24; h++) {
      const data = hourMap.get(h);
      result.push({
        hour: h,
        sent: data ? parseInt(data.sent || '0') : 0,
        received: data ? parseInt(data.received || '0') : 0,
      });
    }

    return result;
  }
}
