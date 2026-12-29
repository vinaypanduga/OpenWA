import { createHash } from 'node:crypto';
import type * as Baileys from '@whiskeysockets/baileys';
import type { PollVoteEvent } from '../interfaces/whatsapp-engine.interface';
import { toUnixSeconds } from './baileys-history';

function pollBytes(value: unknown): Uint8Array | undefined {
  if (typeof value === 'string') return Buffer.from(value, 'base64');
  if (value instanceof Uint8Array) return value;
}

/** Decode an incoming selection using the poll creation already stored for this session. */
export function decodeBaileysPollVote(
  lib: typeof Baileys,
  message: Baileys.WAMessage,
  creation: Baileys.WAMessage,
  selfIds: string[],
): PollVoteEvent | undefined {
  const update = lib.normalizeMessageContent(message.message)?.pollUpdateMessage;
  const key = update?.pollCreationMessageKey;
  const messageId = key?.id;
  const content = lib.normalizeMessageContent(creation.message);
  const poll = content?.pollCreationMessage ?? content?.pollCreationMessageV2 ?? content?.pollCreationMessageV3;
  const secret = pollBytes(
    content?.messageContextInfo?.messageSecret ?? creation.message?.messageContextInfo?.messageSecret,
  );
  const encIv = pollBytes(update?.vote?.encIv);
  const encPayload = pollBytes(update?.vote?.encPayload);
  if (
    !messageId ||
    messageId !== creation.key.id ||
    !creation.key.fromMe ||
    !poll?.options?.length ||
    !secret?.length ||
    !encIv?.length ||
    !encPayload?.length
  )
    return;

  const normalized = (ids: (string | null | undefined)[]) => [
    ...new Set(
      ids
        .filter((id): id is string => !!id)
        .map(id => lib.jidNormalizedUser(id))
        .filter(Boolean),
    ),
  ];
  const creators = normalized([creation.key.participant, creation.key.participantAlt, ...selfIds]);
  const voters = normalized(
    message.key.fromMe
      ? selfIds
      : [message.key.participant, message.key.participantAlt, message.key.remoteJid, message.key.remoteJidAlt],
  ).filter(id => id.endsWith('@s.whatsapp.net') || id.endsWith('@lid'));
  const names = new Map(
    poll.options.flatMap(({ optionName }) =>
      optionName ? [[createHash('sha256').update(optionName).digest('hex'), optionName] as const] : [],
    ),
  );
  for (const pollCreatorJid of creators) {
    for (const voterJid of voters) {
      try {
        const vote = lib.decryptPollVote(
          { encIv, encPayload },
          { pollCreatorJid, pollMsgId: messageId, pollEncKey: secret, voterJid },
        );
        const selected = (vote.selectedOptions ?? []).map(hash => names.get(Buffer.from(hash).toString('hex')));
        if (selected.some(option => option === undefined)) return;
        return {
          messageId,
          voterId: voterJid,
          selectedOptions: selected as string[],
          timestamp: Math.floor(Number(update?.senderTimestampMs) / 1000) || toUnixSeconds(message.messageTimestamp),
        };
      } catch {
        // Poll encryption can name either the phone JID or the linked identity.
      }
    }
  }
}
