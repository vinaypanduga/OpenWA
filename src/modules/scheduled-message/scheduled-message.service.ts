import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThanOrEqual, Not, QueryDeepPartialEntity, Repository } from 'typeorm';
import { BulkBatchCapacityError, BulkMessageService } from '../message/bulk-message.service';
import { BatchStatus } from '../message/entities/message-batch.entity';
import { CustomGroupService } from '../custom-group/custom-group.service';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { EngineStatus } from '../../engine/interfaces/whatsapp-engine.interface';
import { CreateCustomDateSchedulesDto, CreateScheduledMessageDto } from './dto';
import {
  ScheduledMessage,
  ScheduledMessageScheduleType,
  ScheduledMessageStatus,
} from './entities/scheduled-message.entity';
import { customDateOccurrence, isValidTimeZone, nextWeeklyOccurrence } from './weekly-recurrence';

const POLL_INTERVAL_MS = 5000;
const MISSING_BATCH_GRACE_MS = 120_000;

@Injectable()
export class ScheduledMessageService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ScheduledMessageService.name);
  private timer?: NodeJS.Timeout;
  private ticking = false;

  constructor(
    @InjectRepository(ScheduledMessage, 'data') private readonly repository: Repository<ScheduledMessage>,
    private readonly customGroups: CustomGroupService,
    private readonly bulkMessages: BulkMessageService,
    private readonly engines: EngineRegistry,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.tick(), POLL_INTERVAL_MS);
    void this.tick();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async create(sessionId: string, dto: CreateScheduledMessageDto): Promise<ScheduledMessage> {
    return this.repository.save(await this.prepareSchedule(sessionId, dto));
  }

  async createCustomDates(sessionId: string, dto: CreateCustomDateSchedulesDto): Promise<ScheduledMessage[]> {
    if (!dto.timezone || !isValidTimeZone(dto.timezone)) throw new BadRequestException('Choose a valid timezone');
    const dates = [...new Set(dto.dates)].sort();
    if (!dates.length || dates.length > 30 || dates.length !== dto.dates.length)
      throw new BadRequestException('Select between 1 and 30 different dates');
    const now = Date.now();
    const occurrences = dates.map(date => {
      const instant = customDateOccurrence(date, dto.time, dto.timezone);
      if (!instant || instant.getTime() <= now)
        throw new BadRequestException(`Choose a valid future send time for ${date}`);
      return instant;
    });
    const first = await this.prepareSchedule(sessionId, {
      ...dto,
      scheduleType: ScheduledMessageScheduleType.ONCE,
      scheduledAt: occurrences[0].toISOString(),
    });
    return this.repository.save(occurrences.map(scheduledAt => this.repository.create({ ...first, scheduledAt })));
  }

  private async prepareSchedule(sessionId: string, dto: CreateScheduledMessageDto): Promise<ScheduledMessage> {
    const scheduleType = dto.scheduleType ?? ScheduledMessageScheduleType.ONCE;
    let scheduledAt: Date;
    let recurrenceDays: number[] | null = null;
    let recurrenceTime: string | null = null;
    let timezone: string | null = null;
    if (scheduleType === ScheduledMessageScheduleType.WEEKLY) {
      recurrenceDays = [...new Set(dto.recurrenceDays ?? [])].sort((left, right) => left - right);
      recurrenceTime = dto.recurrenceTime ?? '';
      timezone = dto.timezone ?? '';
      if (!recurrenceDays.length) throw new BadRequestException('Select at least one weekday');
      if (recurrenceDays.some(day => !Number.isInteger(day) || day < 0 || day > 6)) {
        throw new BadRequestException('recurrenceDays must contain weekdays from 0 to 6');
      }
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(recurrenceTime)) {
        throw new BadRequestException('recurrenceTime must use 24-hour HH:mm format');
      }
      if (!timezone || !isValidTimeZone(timezone)) {
        throw new BadRequestException('timezone must be a valid IANA timezone');
      }
      scheduledAt = nextWeeklyOccurrence(recurrenceDays, recurrenceTime, timezone, new Date());
    } else {
      scheduledAt = new Date(dto.scheduledAt ?? '');
      if (Number.isNaN(scheduledAt.getTime()) || scheduledAt.getTime() <= Date.now()) {
        throw new BadRequestException('scheduledAt must be a future date and time');
      }
    }
    const minDelaySeconds = dto.minDelaySeconds ?? 2;
    const maxDelaySeconds = dto.maxDelaySeconds ?? 10;
    if (minDelaySeconds < 1 || maxDelaySeconds < 1) {
      throw new BadRequestException('Scheduled-message jitter must be at least 1 second');
    }
    if (maxDelaySeconds < minDelaySeconds) {
      throw new BadRequestException('maxDelaySeconds must be greater than or equal to minDelaySeconds');
    }
    this.validateContent(dto.messageType, dto.content);
    await this.customGroups.findOne(sessionId, dto.customGroupId);
    return this.repository.create({
      sessionId,
      customGroupId: dto.customGroupId,
      name: dto.name.trim(),
      messageType: dto.messageType,
      content: dto.content as Record<string, unknown>,
      scheduledAt,
      scheduleType,
      recurrenceDays,
      recurrenceTime,
      timezone,
      runCount: 0,
      lastRunAt: null,
      minDelaySeconds,
      maxDelaySeconds,
      status: ScheduledMessageStatus.PENDING,
      batchId: null,
      error: null,
      startedAt: null,
      completedAt: null,
    });
  }

  findBySession(sessionId: string): Promise<ScheduledMessage[]> {
    return this.repository.find({ where: { sessionId }, order: { scheduledAt: 'ASC' } });
  }

  async findOne(sessionId: string, id: string): Promise<ScheduledMessage> {
    const schedule = await this.repository.findOne({ where: { id, sessionId } });
    if (!schedule) throw new NotFoundException(`Scheduled message with id '${id}' not found`);
    return schedule;
  }

  async edit(sessionId: string, id: string, dto: CreateScheduledMessageDto): Promise<ScheduledMessage> {
    const current = await this.findOne(sessionId, id);
    if (current.status !== ScheduledMessageStatus.PENDING)
      throw new ConflictException('Only pending schedules can be edited');
    const replacement = await this.prepareSchedule(sessionId, {
      ...dto,
      minDelaySeconds: current.minDelaySeconds,
      maxDelaySeconds: current.maxDelaySeconds,
    });
    const result = await this.repository.update(
      { id, sessionId, status: ScheduledMessageStatus.PENDING, runCount: current.runCount },
      {
        customGroupId: replacement.customGroupId,
        name: replacement.name,
        messageType: replacement.messageType,
        content: replacement.content as QueryDeepPartialEntity<ScheduledMessage['content']>,
        scheduledAt: replacement.scheduledAt,
        scheduleType: replacement.scheduleType,
        recurrenceDays: replacement.recurrenceDays,
        recurrenceTime: replacement.recurrenceTime,
        timezone: replacement.timezone,
      },
    );
    if (!result.affected) throw new ConflictException('The schedule changed while you were editing it');
    return this.findOne(sessionId, id);
  }

  async remove(sessionId: string, id: string): Promise<void> {
    const result = await this.repository.delete({ id, sessionId, status: Not(ScheduledMessageStatus.PROCESSING) });
    if (result.affected) return;
    await this.findOne(sessionId, id);
    throw new ConflictException('A processing schedule can be deleted after its current send finishes');
  }

  async cancel(sessionId: string, id: string): Promise<ScheduledMessage> {
    const schedule = await this.findOne(sessionId, id);
    if (![ScheduledMessageStatus.PENDING, ScheduledMessageStatus.PROCESSING].includes(schedule.status)) {
      throw new BadRequestException(`Scheduled message is already ${schedule.status}`);
    }
    schedule.status = ScheduledMessageStatus.CANCELLED;
    schedule.completedAt = new Date();
    return this.repository.save(schedule);
  }

  private validateContent(
    type: CreateScheduledMessageDto['messageType'],
    content: CreateScheduledMessageDto['content'],
  ): void {
    if (type === 'poll') {
      const poll = content.poll;
      if (!poll || typeof poll !== 'object' || !poll.name?.trim()) {
        throw new BadRequestException('Poll question is required');
      }
      const options = poll.options?.map(option => option.trim()) ?? [];
      if (options.length < 2 || options.length > 12 || options.some(option => !option || option.length > 100)) {
        throw new BadRequestException('Poll must contain between 2 and 12 non-empty options');
      }
      return;
    }
    const media = type === 'text' ? undefined : content[type];
    if (type === 'text' && !content.text?.trim()) throw new BadRequestException('Text message content is required');
    if (type !== 'text' && (!media || typeof media !== 'object' || !(media.url || media.base64))) {
      throw new BadRequestException(`${type} media must include a URL or base64 data`);
    }
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      // A PROCESSING schedule owns its WhatsApp session until its bulk batch reaches a terminal
      // state. Other due schedules for that session remain PENDING, making the database rows the
      // durable queue while still allowing independent WhatsApp sessions to work concurrently.
      const processing = await this.repository.find({
        select: { id: true, sessionId: true },
        where: { status: ScheduledMessageStatus.PROCESSING },
      });
      const busySessions = new Set(processing.map(schedule => schedule.sessionId));
      const due = await this.repository.find({
        where: {
          status: ScheduledMessageStatus.PENDING,
          scheduledAt: LessThanOrEqual(new Date()),
          ...(busySessions.size ? { sessionId: Not(In([...busySessions])) } : {}),
        },
        order: { scheduledAt: 'ASC', createdAt: 'ASC', id: 'ASC' },
        take: 20,
      });
      for (const schedule of due) {
        if (busySessions.has(schedule.sessionId)) continue;
        // A due schedule is a durable promise, not a one-shot timer. Keep it PENDING while its
        // WhatsApp session is disconnected so the next poll after READY can start it.
        if (!this.isSessionReady(schedule.sessionId)) continue;
        // Leave due schedules queued when send capacity is full, rather than fail the campaign.
        if (!this.bulkMessages.hasBatchCapacity()) break;
        if (await this.start(schedule)) busySessions.add(schedule.sessionId);
      }
      const active = await this.repository.find({
        select: {
          id: true,
          sessionId: true,
          batchId: true,
          startedAt: true,
          scheduleType: true,
          recurrenceDays: true,
          recurrenceTime: true,
          timezone: true,
          runCount: true,
        },
        where: { status: ScheduledMessageStatus.PROCESSING },
      });
      for (const schedule of active) await this.reconcile(schedule);
    } catch (error) {
      this.logger.error(
        `Scheduled-message worker tick failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.ticking = false;
    }
  }

  private async start(schedule: ScheduledMessage): Promise<boolean> {
    // Close the gap between tick()'s readiness check and claiming the row. A reconnect replaces the
    // engine instance, so status must be read again immediately before PENDING -> PROCESSING.
    if (!this.isSessionReady(schedule.sessionId)) return false;
    const batchId = `scheduled_${schedule.id.replace(/-/g, '').slice(0, 20)}_${schedule.runCount + 1}`;
    const claimed = await this.repository.update(
      { id: schedule.id, status: ScheduledMessageStatus.PENDING, scheduledAt: LessThanOrEqual(new Date()) },
      { status: ScheduledMessageStatus.PROCESSING, startedAt: new Date(), batchId, error: null },
    );
    if (!claimed.affected) return false;
    try {
      // An edit can commit after the due query. Read the claimed row before using its payload.
      const claimedSchedule = await this.repository.findOne({
        where: { id: schedule.id, sessionId: schedule.sessionId, status: ScheduledMessageStatus.PROCESSING, batchId },
      });
      if (!claimedSchedule) return false;
      schedule = claimedSchedule;
      const collection = await this.customGroups.findOne(schedule.sessionId, schedule.customGroupId);
      if (!collection.groupIds.length) throw new BadRequestException('The custom group has no selected groups');
      // Clamp legacy rows that may have been saved before jitter became mandatory.
      const minDelaySeconds = Math.max(1, schedule.minDelaySeconds);
      const maxDelaySeconds = Math.max(minDelaySeconds, schedule.maxDelaySeconds);
      await this.bulkMessages.createBatch(
        schedule.sessionId,
        {
          batchId,
          messages: collection.groupIds.map(chatId => ({
            chatId,
            type: schedule.messageType,
            content: schedule.content,
          })),
          options: {
            delayBetweenMessages: minDelaySeconds * 1000,
            minDelayBetweenMessages: minDelaySeconds * 1000,
            maxDelayBetweenMessages: maxDelaySeconds * 1000,
            randomizeDelay: true,
            stopOnError: false,
          },
        },
        { delayBeforeFirstMessage: true, waitForSessionReconnect: true },
      );
    } catch (error) {
      const completedAt = new Date();
      const message = error instanceof Error ? error.message : String(error);
      // The session can disconnect after the readiness check but before createBatch validates its
      // engine. Undo the claim and let the normal poll retry after reconnection; this is not a run.
      if (error instanceof BulkBatchCapacityError || !this.isSessionReady(schedule.sessionId)) {
        await this.repository.update(
          { id: schedule.id, status: ScheduledMessageStatus.PROCESSING },
          {
            status: ScheduledMessageStatus.PENDING,
            batchId: null,
            startedAt: null,
            completedAt: null,
            error: null,
          },
        );
        this.logger.debug(`Scheduled message ${schedule.id} remains queued: ${message}`);
        return false;
      } else if (schedule.scheduleType === ScheduledMessageScheduleType.WEEKLY) {
        await this.rescheduleWeekly(schedule, completedAt, message);
      } else {
        await this.repository.update(
          { id: schedule.id, status: ScheduledMessageStatus.PROCESSING },
          {
            status: ScheduledMessageStatus.FAILED,
            completedAt,
            lastRunAt: completedAt,
            runCount: schedule.runCount + 1,
            error: message,
          },
        );
      }
      this.logger.error(`Scheduled message ${schedule.id} failed to start: ${message}`);
    }
    return true;
  }

  private isSessionReady(sessionId: string): boolean {
    return this.engines.get(sessionId)?.getStatus() === EngineStatus.READY;
  }

  private async reconcile(schedule: ScheduledMessage): Promise<void> {
    if (!schedule.batchId) return;
    try {
      const batch = await this.bulkMessages.getBatchSummary(schedule.sessionId, schedule.batchId);
      // A crash can land after createBatch persisted its row but before its asynchronous worker
      // began. The schedule is then PROCESSING while the batch stays untouched PENDING forever,
      // blocking every later campaign for that session. Once the session is ready, restart only
      // that provably-unsent batch; BulkMessageService rejects any partial/ambiguous run.
      if (batch.status === BatchStatus.PENDING && this.isSessionReady(schedule.sessionId)) {
        await this.bulkMessages.resumeUntouchedScheduledBatch(schedule.sessionId, schedule.batchId);
        return;
      }
      const terminalStatus =
        batch.status === BatchStatus.COMPLETED
          ? ScheduledMessageStatus.COMPLETED
          : batch.status === BatchStatus.FAILED
            ? ScheduledMessageStatus.FAILED
            : batch.status === BatchStatus.CANCELLED
              ? ScheduledMessageStatus.CANCELLED
              : undefined;
      if (terminalStatus) {
        const completedAt = batch.completedAt ?? new Date();
        const error = terminalStatus === ScheduledMessageStatus.FAILED ? 'One or more scheduled messages failed' : null;
        if (
          schedule.scheduleType === ScheduledMessageScheduleType.WEEKLY &&
          terminalStatus !== ScheduledMessageStatus.CANCELLED
        ) {
          await this.rescheduleWeekly(schedule, completedAt, error);
        } else {
          await this.repository.update(
            { id: schedule.id, status: ScheduledMessageStatus.PROCESSING },
            {
              status: terminalStatus,
              completedAt,
              lastRunAt: completedAt,
              runCount: schedule.runCount + 1,
              error,
            },
          );
        }
      }
    } catch (error) {
      if (
        error instanceof NotFoundException &&
        schedule.startedAt &&
        Date.now() - schedule.startedAt.getTime() >= MISSING_BATCH_GRACE_MS
      ) {
        const completedAt = new Date();
        const reason = 'Previous run interrupted before its batch was available';
        if (schedule.scheduleType === ScheduledMessageScheduleType.WEEKLY) {
          await this.rescheduleWeekly(schedule, completedAt, reason);
        } else {
          await this.repository.update(
            { id: schedule.id, status: ScheduledMessageStatus.PROCESSING, batchId: schedule.batchId },
            {
              status: ScheduledMessageStatus.FAILED,
              completedAt,
              lastRunAt: completedAt,
              runCount: schedule.runCount + 1,
              error: reason,
            },
          );
        }
        return;
      }
      // A newly-created batch may not be visible in the same database read yet; leave it processing
      // and retry on the next worker tick rather than sending a duplicate batch.
      this.logger.warn(
        `Could not reconcile scheduled message ${schedule.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async rescheduleWeekly(schedule: ScheduledMessage, completedAt: Date, error: string | null): Promise<void> {
    if (!schedule.recurrenceDays?.length || !schedule.recurrenceTime || !schedule.timezone) {
      throw new Error(`Weekly scheduled message ${schedule.id} is missing recurrence settings`);
    }
    await this.repository.update(
      {
        id: schedule.id,
        status: ScheduledMessageStatus.PROCESSING,
        ...(schedule.batchId ? { batchId: schedule.batchId } : {}),
      },
      {
        status: ScheduledMessageStatus.PENDING,
        scheduledAt: nextWeeklyOccurrence(
          schedule.recurrenceDays,
          schedule.recurrenceTime,
          schedule.timezone,
          completedAt,
        ),
        batchId: null,
        startedAt: null,
        completedAt,
        lastRunAt: completedAt,
        runCount: schedule.runCount + 1,
        error,
      },
    );
  }
}
