import { Repository } from 'typeorm';
import { CustomGroupService } from '../custom-group/custom-group.service';
import { BulkMessageService } from '../message/bulk-message.service';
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
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
    find: jest.fn(),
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
      { id: 'due-2', status: ScheduledMessageStatus.PENDING },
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
      { id: due.id, status: ScheduledMessageStatus.PENDING },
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
      { id: 'oldest', status: ScheduledMessageStatus.PENDING },
      expect.any(Object),
    );
    expect(bulkMessages.createBatch).toHaveBeenCalledTimes(1);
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
      { id: 'schedule-1', status: ScheduledMessageStatus.PROCESSING },
      expect.objectContaining({
        status: ScheduledMessageStatus.PENDING,
        scheduledAt: new Date('2026-09-14T04:30:00.000Z'),
        batchId: null,
        runCount: 1,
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
