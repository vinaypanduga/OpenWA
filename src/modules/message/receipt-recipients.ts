import { isAddressableParticipant, isIndividualWid, toNeutralJid, toParticipantWid } from '../../engine/identity/wa-id';

/** A sender's own device acknowledgments are not recipient receipts. */
export function recipientSet(members: readonly string[], chatId: string, ...senders: Array<string | null | undefined>) {
  const owners = new Set(senders.filter((id): id is string => !!id && isAddressableParticipant(id)).map(normalize));
  const recipients = new Set<string>();
  for (const value of members) {
    if (!value) continue;
    const member = normalize(value);
    if (owners.has(member)) continue;
    recipients.add(isIndividualWid(chatId) ? normalize(chatId) : member);
  }
  return recipients;
}

function normalize(value: string): string {
  return toNeutralJid(toParticipantWid(value));
}
