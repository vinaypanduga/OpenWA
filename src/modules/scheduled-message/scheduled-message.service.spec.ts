import { NotFoundException } from '@nestjs/common';
import { Not, Repository } from 'typeorm';
import { CustomGroupService } from '../custom-group/custom-group.service';
import { BulkBatchCapacityError, BulkMessageService } from '../message/bulk-message.service';
import { BatchStatus } from '../message/entities/message-batch.entity';
import {
  ScheduledMessage,
  ScheduledMessageScheduleType,
  ScheduledMessageStatus,
} from './entities/scheduled-message.entity';
import { ScheduledMessageService } from './scheduled-message.service';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { EngineStatus, IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';

describe('ScheduledMessageService recurrence', () => {
  const repository = {
    create: jest.fn((value: Partial<ScheduledMessage>) => value as ScheduledMessage),
    save: jest.fn((value: ScheduledMessage) => Promise.resolve(value)),
    update: jest.fn((_criteria: unknown, _values: unknown) => Promise.resolve({ affected: 1 })),
    find: jest.fn(),
    findOne: jest.fn(),
    delete: jest.fn(),
  };
  const customGroups = { findOne: jest.fn(() => Promise.resolve({ groupIds: ['group-1@g.us'] })) };
  const bulkMessages = {
    createBatch: jest.fn(),
    getBatchSummary: jest.fn(),
    resumeUntouchedScheduledBatch: jest.fn(),
    hasBatchCapacity: jest.fn(() => false),
  };
  let engines: EngineRegistry;
  let service: ScheduledMessageService;

  beforeEach(() => {
    jest.clearAllMocks();
    repository.findOne.mockImplementation(({ where }) => Promise.resolve(scheduledMessage(where)));
    jest.useFakeTimers().setSystemTime(new Date('2026-09-07T05:00:00.000Z'));
    engines = new EngineRegistry();
    engines.set('session-1', { getStatus: jest.fn(() => EngineStatus.READY) } as unknown as IWhatsAppEngine);
    engines.set('session-2', { getStatus: jest.fn(() => EngineStatus.READY) } as unknown as IWhatsAppEngine);
    service = new ScheduledMessageService(
      repository as unknown as Repository<ScheduledMessage>,
      customGroups as unknown as CustomGroupService,
      bulkMessages as unknown as BulkMessageService,
      engines,
    );
  });

  afterEach(() => jest.useRealTimers());

  it('edits a pending campaign without resetting its run history or jitter', async () => {
    const schedule = scheduledMessage({ runCount: 2 });
    repository.findOne.mockResolvedValueOnce(schedule).mockResolvedValueOnce({ ...schedule, name: 'Edited' });
    await expect(
      service.edit(schedule.sessionId, schedule.id, {
        name: 'Edited',
        customGroupId: schedule.customGroupId,
        messageType: 'text',
        content: { text: 'New text' },
        scheduledAt: '2026-09-08T05:00:00Z',
      }),
    ).resolves.toMatchObject({ name: 'Edited', runCount: 2 });
    expect(repository.update).toHaveBeenCalledWith(
      { id: schedule.id, sessionId: schedule.sessionId, status: ScheduledMessageStatus.PENDING, runCount: 2 },
      expect.objectContaining({ content: { text: 'New text' } }),
    );
    expect(repository.update.mock.calls[0]?.[1]).not.toHaveProperty('runCount');
    expect(repository.update.mock.calls[0]?.[1]).not.toHaveProperty('minDelaySeconds');
  });

  it('deletes a non-processing schedule only inside its session', async () => {
    repository.delete.mockResolvedValueOnce({ affected: 1 });
    await expect(service.remove('session-1', 'schedule-1')).resolves.toBeUndefined();
    expect(repository.delete).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'schedule-1',
        sessionId: 'session-1',
        status: Not(ScheduledMessageStatus.PROCESSING),
      }),
    );
    repository.delete.mockResolvedValueOnce({ affected: 0 });
    repository.findOne.mockResolvedValueOnce(scheduledMessage({ status: ScheduledMessageStatus.PROCESSING }));
    await expect(service.remove('session-1', 'schedule-1')).rejects.toThrow('after its current send finishes');
  });

  it('keeps due schedules pending when all bulk slots are occupied', async () => {
    repository.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'due', sessionId: 'session-1' }])
      .mockResolvedValueOnce([]);
    await (service as unknown as { tick(): Promise<void> }).tick();
    expect(repository.update).not.toHaveBeenCalled();
    expect(bulkMessages.createBatch).not.toHaveBeenCalled();
  });

  it('leaves a due schedule queued while another schedule is processing for the same session', async () => {
    bulkMessages.hasBatchCapacity.mockReturnValue(true);
    const sameSession = scheduledMessage({ id: 'due-1', sessionId: 'session-1' });
    const otherSession = scheduledMessage({ id: 'due-2', sessionId: 'session-2' });
    repository.find
      .mockResolvedValueOnce([{ id: 'active-1', sessionId: 'session-1' }])
      .mockResolvedValueOnce([sameSession, otherSession])
      .mockResolvedValueOnce([]);

    await (service as unknown as { tick(): Promise<void> }).tick();

    expect(repository.update).toHaveBeenCalledTimes(1);
    expect(repository.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'due-2', status: ScheduledMessageStatus.PENDING }),
      expect.objectContaining({ status: ScheduledMessageStatus.PROCESSING }),
    );
    expect(bulkMessages.createBatch).toHaveBeenCalledTimes(1);
    expect(bulkMessages.createBatch).toHaveBeenCalledWith('session-2', expect.any(Object), {
      delayBeforeFirstMessage: true,
      waitForSessionReconnect: true,
    });
  });

  it('keeps a due schedule pending until its disconnected session becomes ready', async () => {
    bulkMessages.hasBatchCapacity.mockReturnValue(true);
    const getStatus = jest.fn(() => EngineStatus.DISCONNECTED);
    engines.set('session-1', { getStatus } as unknown as IWhatsAppEngine);
    const due = scheduledMessage();
    repository.find.mockResolvedValueOnce([]).mockResolvedValueOnce([due]).mockResolvedValueOnce([]);

    await (service as unknown as { tick(): Promise<void> }).tick();

    expect(repository.update).not.toHaveBeenCalled();
    expect(bulkMessages.createBatch).not.toHaveBeenCalled();

    getStatus.mockReturnValue(EngineStatus.READY);
    repository.find.mockResolvedValueOnce([]).mockResolvedValueOnce([due]).mockResolvedValueOnce([]);
    await (service as unknown as { tick(): Promise<void> }).tick();

    expect(repository.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: due.id, status: ScheduledMessageStatus.PENDING }),
      expect.objectContaining({ status: ScheduledMessageStatus.PROCESSING }),
    );
    expect(bulkMessages.createBatch).toHaveBeenCalledTimes(1);
  });

  it('undoes its processing claim when the session disconnects during batch creation', async () => {
    const getStatus = jest
      .fn<EngineStatus, []>()
      .mockReturnValueOnce(EngineStatus.READY)
      .mockReturnValue(EngineStatus.DISCONNECTED);
    engines.set('session-1', { getStatus } as unknown as IWhatsAppEngine);
    bulkMessages.createBatch.mockRejectedValueOnce(new Error("Session 'session-1' is not active"));
    const schedule = scheduledMessage();

    await expect(
      (service as unknown as { start(value: ScheduledMessage): Promise<boolean> }).start(schedule),
    ).resolves.toBe(false);

    expect(repository.update).toHaveBeenLastCalledWith(
      { id: schedule.id, status: ScheduledMessageStatus.PROCESSING },
      expect.objectContaining({
        status: ScheduledMessageStatus.PENDING,
        batchId: null,
        startedAt: null,
      }),
    );
  });

  it('starts only the oldest due schedule when several are queued for one session', async () => {
    bulkMessages.hasBatchCapacity.mockReturnValue(true);
    repository.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        scheduledMessage({ id: 'oldest', sessionId: 'session-1' }),
        scheduledMessage({ id: 'next', sessionId: 'session-1' }),
      ])
      .mockResolvedValueOnce([]);

    await (service as unknown as { tick(): Promise<void> }).tick();

    expect(repository.update).toHaveBeenCalledTimes(1);
    expect(repository.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'oldest', status: ScheduledMessageStatus.PENDING }),
      expect.any(Object),
    );
    expect(bulkMessages.createBatch).toHaveBeenCalledTimes(1);
  });

  it.each([BatchStatus.COMPLETED, BatchStatus.FAILED])(
    'runs both simultaneous schedules in order after the first batch becomes %s',
    async terminal => {
      const first = scheduledMessage({ id: 'first' });
      const second = scheduledMessage({ id: 'second' });
      const firstActive = { ...first, status: ScheduledMessageStatus.PROCESSING, batchId: 'scheduled_first_1' };
      bulkMessages.hasBatchCapacity.mockReturnValue(true);
      bulkMessages.getBatchSummary
        .mockResolvedValueOnce({ status: BatchStatus.PROCESSING })
        .mockResolvedValueOnce({ status: terminal });
      repository.find
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([first, second])
        .mockResolvedValueOnce([firstActive])
        .mockResolvedValueOnce([firstActive])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([firstActive])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([second])
        .mockResolvedValueOnce([]);
      const tick = () => (service as unknown as { tick(): Promise<void> }).tick();

      await tick();
      expect(bulkMessages.createBatch).toHaveBeenCalledTimes(1);
      await tick();
      expect(bulkMessages.createBatch).toHaveBeenCalledTimes(1);
      expect(repository.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: first.id, status: ScheduledMessageStatus.PROCESSING }),
        expect.objectContaining({ status: terminal }),
      );
      await tick();
      expect(bulkMessages.createBatch.mock.calls.map(call => call[1].batchId)).toEqual([
        'scheduled_first_1',
        'scheduled_second_1',
      ]);
      for (const [, batch, options] of bulkMessages.createBatch.mock.calls) {
        expect(batch.options).toMatchObject({ minDelayBetweenMessages: 2000, maxDelayBetweenMessages: 10000 });
        expect(options).toMatchObject({ delayBeforeFirstMessage: true });
      }
    },
  );

  it('puts a schedule back in the queue when the last bulk slot is taken during startup', async () => {
    bulkMessages.createBatch.mockRejectedValueOnce(new BulkBatchCapacityError(1));
    const schedule = scheduledMessage();
    await expect(
      (service as unknown as { start(value: ScheduledMessage): Promise<boolean> }).start(schedule),
    ).resolves.toBe(false);
    expect(repository.update).toHaveBeenLastCalledWith(
      { id: schedule.id, status: ScheduledMessageStatus.PROCESSING },
      expect.objectContaining({ status: ScheduledMessageStatus.PENDING, batchId: null }),
    );
  });

  it('requires at least one second of jitter for scheduled messages', async () => {
    await expect(
      service.create('session-1', {
        name: 'No jitter',
        customGroupId: 'collection-1',
        messageType: 'text',
        content: { text: 'Hello' },
        scheduledAt: '2026-09-08T05:00:00.000Z',
        minDelaySeconds: 0,
        maxDelaySeconds: 10,
      }),
    ).rejects.toThrow('at least 1 second');
  });

  it('creates a scheduled poll with its question, choices, and multi-answer setting intact', async () => {
    await service.create('session-1', {
      name: 'Weekly topic poll',
      customGroupId: 'collection-1',
      messageType: 'poll',
      content: {
        poll: {
          name: 'Which topic should we cover?',
          options: ['Soil health', 'Water conservation'],
          allowMultipleAnswers: true,
        },
      },
      scheduledAt: '2026-09-08T05:00:00.000Z',
      minDelaySeconds: 2,
      maxDelaySeconds: 10,
    });

    expect(repository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        messageType: 'poll',
        content: {
          poll: {
            name: 'Which topic should we cover?',
            options: ['Soil health', 'Water conservation'],
            allowMultipleAnswers: true,
          },
        },
      }),
    );
  });

  it('rejects a scheduled poll with fewer than two non-empty choices', async () => {
    await expect(
      service.create('session-1', {
        name: 'Invalid poll',
        customGroupId: 'collection-1',
        messageType: 'poll',
        content: { poll: { name: 'Choose one', options: ['Only option', '   '] } },
        scheduledAt: '2026-09-08T05:00:00.000Z',
        minDelaySeconds: 2,
        maxDelaySeconds: 10,
      }),
    ).rejects.toThrow('between 2 and 12 non-empty options');
  });

  it('calculates and persists the first selected weekly occurrence', async () => {
    await service.create('session-1', {
      name: 'Parent update',
      customGroupId: 'collection-1',
      messageType: 'text',
      content: { text: 'Hello parents' },
      scheduleType: ScheduledMessageScheduleType.WEEKLY,
      recurrenceDays: [2, 1],
      recurrenceTime: '10:00',
      timezone: 'Asia/Kolkata',
      minDelaySeconds: 2,
      maxDelaySeconds: 10,
    });

    expect(repository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        scheduleType: ScheduledMessageScheduleType.WEEKLY,
        recurrenceDays: [1, 2],
        recurrenceTime: '10:00',
        timezone: 'Asia/Kolkata',
        scheduledAt: new Date('2026-09-08T04:30:00.000Z'),
      }),
    );
  });

  it('returns a completed weekly run to pending with its next occurrence', async () => {
    bulkMessages.getBatchSummary.mockResolvedValue({
      status: BatchStatus.COMPLETED,
      completedAt: new Date('2026-09-08T05:00:00.000Z'),
    });
    const schedule = {
      id: 'schedule-1',
      sessionId: 'session-1',
      batchId: 'scheduled_schedule1_1',
      status: ScheduledMessageStatus.PROCESSING,
      scheduleType: ScheduledMessageScheduleType.WEEKLY,
      recurrenceDays: [1, 2],
      recurrenceTime: '10:00',
      timezone: 'Asia/Kolkata',
      runCount: 0,
    } as ScheduledMessage;

    const reconcile = (service as unknown as { reconcile(value: ScheduledMessage): Promise<void> }).reconcile.bind(
      service,
    );
    await reconcile(schedule);

    expect(repository.update).toHaveBeenCalledWith(
      { id: 'schedule-1', status: ScheduledMessageStatus.PROCESSING, batchId: 'scheduled_schedule1_1' },
      expect.objectContaining({
        status: ScheduledMessageStatus.PENDING,
        scheduledAt: new Date('2026-09-14T04:30:00.000Z'),
        batchId: null,
        runCount: 1,
      }),
    );
  });

  it('saves every selected date together at the same local time', async () => {
    const dto = {
      name: 'Farm update',
      customGroupId: 'collection-1',
      messageType: 'text' as const,
      content: { text: 'Weekly update' },
      dates: ['2026-09-12', '2026-09-09'],
      time: '10:00',
      timezone: 'Asia/Kolkata',
    };
    await service.createCustomDates('session-1', dto);
    expect(repository.save).toHaveBeenCalledTimes(1);
    expect(repository.save).toHaveBeenCalledWith([
      expect.objectContaining({ scheduledAt: new Date('2026-09-09T04:30:00Z'), scheduleType: 'once' }),
      expect.objectContaining({ scheduledAt: new Date('2026-09-12T04:30:00Z'), scheduleType: 'once' }),
    ]);
    repository.save.mockClear();
    await expect(
      service.createCustomDates('session-1', { ...dto, dates: ['2026-09-08', '2026-09-31'] }),
    ).rejects.toThrow();
    expect(repository.save).not.toHaveBeenCalled();
  });

  it('advances a weekly schedule whose interrupted run has a missing batch', async () => {
    const schedule = scheduledMessage({
      status: ScheduledMessageStatus.PROCESSING,
      batchId: 'scheduled_schedule1_1',
      scheduleType: ScheduledMessageScheduleType.WEEKLY,
      recurrenceDays: [1],
      recurrenceTime: '10:00',
      timezone: 'Asia/Kolkata',
      startedAt: new Date('2026-09-07T04:30:00Z'),
    });
    bulkMessages.getBatchSummary.mockRejectedValue(new NotFoundException());
    await (service as unknown as { reconcile(value: ScheduledMessage): Promise<void> }).reconcile(schedule);
    expect(repository.update).toHaveBeenCalledWith(
      expect.objectContaining({ batchId: schedule.batchId, status: ScheduledMessageStatus.PROCESSING }),
      expect.objectContaining({
        status: ScheduledMessageStatus.PENDING,
        scheduledAt: new Date('2026-09-14T04:30:00Z'),
      }),
    );
  });

  it('resumes an untouched pending batch after its session reconnects', async () => {
    bulkMessages.getBatchSummary.mockResolvedValue({ status: BatchStatus.PENDING });
    bulkMessages.resumeUntouchedScheduledBatch.mockResolvedValue(true);
    const schedule = scheduledMessage({
      status: ScheduledMessageStatus.PROCESSING,
      batchId: 'scheduled_schedule1_1',
    });

    await (service as unknown as { reconcile(value: ScheduledMessage): Promise<void> }).reconcile(schedule);

    expect(bulkMessages.resumeUntouchedScheduledBatch).toHaveBeenCalledWith(schedule.sessionId, schedule.batchId);
    expect(repository.update).not.toHaveBeenCalled();
  });
});

function scheduledMessage(overrides: Partial<ScheduledMessage> = {}): ScheduledMessage {
  return {
    id: 'schedule-1',
    sessionId: 'session-1',
    customGroupId: 'collection-1',
    name: 'Campaign',
    messageType: 'text',
    content: { text: 'Hello' },
    scheduledAt: new Date('2026-09-07T04:00:00.000Z'),
    scheduleType: ScheduledMessageScheduleType.ONCE,
    recurrenceDays: null,
    recurrenceTime: null,
    timezone: null,
    runCount: 0,
    lastRunAt: null,
    minDelaySeconds: 2,
    maxDelaySeconds: 10,
    status: ScheduledMessageStatus.PENDING,
    batchId: null,
    error: null,
    startedAt: null,
    completedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}
