// Shared HTTP and RTM message constraints. A preview carries only the tone enum.
export const validId = (value) =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
export const validClientId = (id) => typeof id === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(id);
export const validGesture = (value) => ['none', 'pat', 'stroke'].includes(value);
export const validRating = (value) => value === 'friendly' || value === 'caution';
export const validAlias = (value) => typeof value === 'string' && /^小鲸[A-F0-9]{4}$/.test(value);

// A chat reply keeps its original code points, including emoji with a ZWJ.
// The first letter and suggested questions receive additional safety checks.
export function validBody(text) {
  return (
    typeof text === 'string' &&
    text.length <= 400 &&
    [...text].length <= 200 &&
    !/[\p{Cc}\p{Cs}\u200b\u200c\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u.test(text) &&
    /[\p{L}\p{N}\p{P}\p{S}]/u.test(text.replace(/[\p{Default_Ignorable_Code_Point}\u2800]/gu, ''))
  );
}

// Project the public envelope here too. Future additions to a draft or
// encounter must never appear in an RTM invitation by object spreading.
export function firstPacket({ action, id, from, kind, expiresAt, preview }) {
  if (
    !validId(id) ||
    !validAlias(from) ||
    !['voice', 'text'].includes(kind) ||
    !Number.isSafeInteger(expiresAt)
  )
    throw new Error('rtm_invalid');
  const packet = { action, id, from, kind, expiresAt };
  if (action === 'invite') return packet;
  const rating = preview?.rating;
  if (kind !== 'text' || !(rating === 'unrated' || validRating(rating))) throw new Error('rtm_invalid');
  packet.preview = { rating };
  return packet;
}

export function subsequentPacket(record, role, frame) {
  const { action, id, from, text, clientId, gesture, hasVoice } = frame;
  if (['accept', 'decline'].includes(action) && role === 'peer') return { action, id };
  if (action === 'end' || (action === 'cancel' && role === 'sender')) return { action, id };
  if (
    action !== 'send' ||
    record.kind !== 'text' ||
    !record.accepted ||
    from !== role ||
    !validBody(text) ||
    !validClientId(clientId)
  )
    throw new Error('rtm_invalid');
  const packet = { action, id, from, text, clientId };
  if (record.needsOriginal) {
    if (
      role !== 'sender' ||
      !validGesture(gesture) ||
      (hasVoice !== undefined && hasVoice !== true)
    )
      throw new Error('rtm_invalid');
    packet.gesture = gesture;
    if (hasVoice === true) packet.hasVoice = true;
  } else if (gesture !== undefined || hasVoice !== undefined) throw new Error('rtm_invalid');
  return packet;
}
