import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import type { IncomingMessage } from '../interfaces/whatsapp-engine.interface';
import { BAILEYS_HISTORY_BATCH_SIZE, BaileysHistory, BaileysHistoryHost } from './baileys-history';

/**
 * `groupFetchAllParticipating` yields `{}` for BOTH an unanswered query and an account with no groups —
 * the same ambiguity `getGroups` is bounded against in baileys-groups.ts. Nothing in the VALUE separates
 * them, so only a clock we own can.
 *
 * That makes the stub shape load-bearing: a stub resolving `{}` immediately models the BENIGN case, and
 * a test built on it passes with or without a deadline. The unanswered case has to be modelled as a
 * promise that does not settle, with the clock advanced past the budget.
 */

function history(sock: Record<string, jest.Mock>) {
  const logger = { warn: jest.fn(), debug: jest.fn(), info: jest.fn(), error: jest.fn() };
  const upsertChats = jest.fn();
  const host = {
    getSocket: () => sock as unknown as WASocket,
    logger,
    upsertChats,
    loadLib: () => Promise.resolve({ ALL_WA_PATCH_NAMES: [] }),
  } as unknown as BaileysHistoryHost;
  return { history: new BaileysHistory(host), logger, upsertChats };
}

const groupWarnCount = (logger: { warn: jest.Mock }): number =>
  (logger.warn.mock.calls as unknown[][]).filter(call => String(call[0]).includes('Group name hydration')).length;

describe('hydrateNames', () => {
  afterEach(() => jest.useRealTimers());

  it('reports a group query WhatsApp never answered instead of finishing silently', async () => {
    jest.useFakeTimers();
    const {
      history: h,
      logger,
      upsertChats,
    } = history({
      groupFetchAllParticipating: jest.fn(() => new Promise<never>(() => undefined)),
      resyncAppState: jest.fn().mockResolvedValue(undefined),
    });

    const settled = h.hydrateNames();
    await jest.advanceTimersByTimeAsync(120_000);
    await settled;

    expect(upsertChats).not.toHaveBeenCalled();
    expect(groupWarnCount(logger)).toBe(1);
  });

  it('stays quiet when WhatsApp answers that the account has no groups', async () => {
    // The benign twin of the case above, and the reason the deadline must not simply warn on an empty
    // result: this answer ARRIVED, so it is not a failure and must not be reported as one.
    const {
      history: h,
      logger,
      upsertChats,
    } = history({
      groupFetchAllParticipating: jest.fn().mockResolvedValue({}),
      resyncAppState: jest.fn().mockResolvedValue(undefined),
    });

    await h.hydrateNames();

    expect(upsertChats).not.toHaveBeenCalled();
    expect(groupWarnCount(logger)).toBe(0);
  });

  it('hydrates the names an answered query returns', async () => {
    const {
      history: h,
      logger,
      upsertChats,
    } = history({
      groupFetchAllParticipating: jest.fn().mockResolvedValue({
        '1@g.us': { id: '1@g.us', subject: 'Engineering' },
        '2@g.us': { id: '2@g.us' },
      }),
      resyncAppState: jest.fn().mockResolvedValue(undefined),
    });

    await h.hydrateNames();

    // The subject-less group is skipped: a chat row with no name is worse than no row.
    expect(upsertChats).toHaveBeenCalledWith([{ id: '1@g.us', name: 'Engineering' }]);
    expect(groupWarnCount(logger)).toBe(0);
  });

  it('still runs the app-state resync after an unanswered group query', async () => {
    // The two steps are independent best-effort work. Bounding the first exists partly so the second is
    // reached on the repo's own budget rather than the library's much longer default.
    jest.useFakeTimers();
    const resyncAppState = jest.fn().mockResolvedValue(undefined);
    const { history: h } = history({
      groupFetchAllParticipating: jest.fn(() => new Promise<never>(() => undefined)),
      resyncAppState,
    });

    const settled = h.hydrateNames();
    await jest.advanceTimersByTimeAsync(120_000);
    await settled;

    expect(resyncAppState).toHaveBeenCalledTimes(1);
  });
});

describe('captureHistoryMessages', () => {
  it('projects confirmed receipts for imported direct and group messages after history is saved', async () => {
    const onReceipt = jest.fn();
    const onHistoryMessages = jest.fn(async () => {
      expect(onReceipt).not.toHaveBeenCalled();
    });
    const host = {
      loadLib: () =>
        Promise.resolve({
          normalizeMessageContent: (content: unknown) => content,
          getContentType: () => 'conversation',
        }),
      toNeutralJid: (jid: string) => jid.replace('@s.whatsapp.net', '@c.us'),
      normalizedSelfJid: () => '42@s.whatsapp.net',
      recordMessage: jest.fn(),
      extractEphemeralDuration: jest.fn(),
      getOnHistoryMessages: () => onHistoryMessages,
      getOnMessageReceipt: () => onReceipt,
    } as unknown as BaileysHistoryHost;
    const sent = (id: string, remoteJid: string, status: number): WAMessage => ({
      key: { id, remoteJid, fromMe: true },
      message: { conversation: 'test' },
      messageTimestamp: 1_700_000_000,
      status,
    });
    await new BaileysHistory(host).captureHistoryMessages([
      sent('direct', '123@s.whatsapp.net', 4),
      sent('group-without-member-receipts', '123@g.us', 4),
      {
        ...sent('group', '123@g.us', 2),
        userReceipt: [{ userJid: '456@s.whatsapp.net', readTimestamp: 1_700_000_001 }],
      },
    ]);
    expect(onReceipt.mock.calls).toEqual([
      [{ messageId: 'direct', deliveredTo: ['123@c.us'], readBy: ['123@c.us'] }],
      [{ messageId: 'group', deliveredTo: ['456@c.us'], readBy: ['456@c.us'] }],
    ]);
  });

  it('projects a large reconnect history in bounded sequential batches', async () => {
    let active = 0;
    let peakActive = 0;
    const onHistoryMessages = jest.fn(async () => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      await new Promise(resolve => setImmediate(resolve));
      active -= 1;
    });
    const host = {
      logger: { warn: jest.fn(), debug: jest.fn(), info: jest.fn(), error: jest.fn() },
      loadLib: () =>
        Promise.resolve({
          normalizeMessageContent: (content: unknown) => content,
          getContentType: () => 'conversation',
        }),
      toNeutralJid: (jid: string) => jid,
      normalizedSelfJid: () => 'me@s.whatsapp.net',
      recordMessage: jest.fn(),
      upsertContacts: jest.fn(),
      upsertChats: jest.fn(),
      extractEphemeralDuration: jest.fn(),
      getOnHistoryMessages: () => onHistoryMessages,
    } as unknown as BaileysHistoryHost;
    const messages = Array.from({ length: BAILEYS_HISTORY_BATCH_SIZE * 2 + 1 }, (_, index) => ({
      key: { id: `history-${index}`, remoteJid: 'peer@s.whatsapp.net', fromMe: false },
      message: { conversation: `message ${index}` },
      messageTimestamp: 1_700_000_000 + index,
    })) as WAMessage[];

    await new BaileysHistory(host).captureHistoryMessages(messages);

    expect(onHistoryMessages).toHaveBeenCalledTimes(3);
    const batches = onHistoryMessages.mock.calls as unknown as [IncomingMessage[]][];
    expect(batches.map(([batch]) => batch.length)).toEqual([BAILEYS_HISTORY_BATCH_SIZE, BAILEYS_HISTORY_BATCH_SIZE, 1]);
    expect(peakActive).toBe(1);
  });
});
