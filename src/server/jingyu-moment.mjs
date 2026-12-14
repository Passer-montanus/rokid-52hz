import { ServiceError } from './voice/errors.js';
import { imageType } from './jingyu-frames.mjs';

// The opaque grant and the regular context never include pixels, feature labels,
// authorization state of another person, or their location.
export function createMoment({
  matchId,
  route,
  at,
  place,
  score,
  appliedThreshold,
  snapshot,
  features,
  whale,
  memories,
}) {
  if (
    !Number.isInteger(appliedThreshold) ||
    appliedThreshold < 0 ||
    score <= appliedThreshold ||
    (route === 'personal') !== Buffer.isBuffer(snapshot)
  )
    throw new ServiceError(503, 'match_unavailable');
  const detail = { route, at, place, score, appliedThreshold, hasSnapshot: !!snapshot };
  let cues = features && { posture: features.posture, outline: features.outline };
  let saved = false;
  let liked;
  function clear() {
    snapshot?.fill(0);
    snapshot = cues = undefined;
  }
  function apply(action) {
    if (action === 'save') {
      if (!saved) {
        memories.save({ id: matchId, ...detail }, snapshot);
        saved = true;
      }
    } else if (action === 'like' || action === 'dislike') {
      if (memories.mark) {
        if (route !== 'personal' || !saved) throw new ServiceError(409, 'feedback_unavailable');
        return memories.mark(matchId, action);
      }
      if (route !== 'personal' || !cues) throw new ServiceError(409, 'feedback_unavailable');
      const next = action === 'like';
      if (next !== liked) {
        try {
          whale.feedback({ features: { ...cues }, at, liked: next });
          liked = next;
        } catch (error) {
          if (error.message === 'invalid_feedback') throw new ServiceError(400, 'invalid_feedback');
          throw new ServiceError(503, 'settings_unavailable');
        }
      }
    } else if (action !== 'discard') throw new ServiceError(400, 'invalid_moment');
    return { ok: true, saved };
  }
  return {
    grant: Object.freeze({}),
    context: () => ({ matchId, ...detail, saved }),
    snapshot() {
      if (!snapshot) return null;
      const mimeType = imageType(snapshot);
      if (!mimeType) return null;
      // The caller owns and erases its copy. Never reopen a saved image.
      const bytes = Buffer.alloc(snapshot.length);
      snapshot.copy(bytes);
      return { bytes, mimeType };
    },
    apply,
    clear,
  };
}
