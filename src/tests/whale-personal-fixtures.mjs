// Synthetic inputs for local tests only. No watch, photograph or account.
import { createPersonalProfile } from '../server/whale-personal.mjs';

export const day = 86_400_000;
export const now = Date.UTC(2026, 11, 12, 12);
export const fixed = { now: () => now, seed: 'synthetic-only' };
export const features = { posture: 'level', outline: 'medium' };
export const moment = { at: now, liked: true, features };

export function history(count = 7, patch = {}) {
  return Array.from({ length: count }, (_, i) => ({
    at: now - (i + 1) * day,
    restingBpm: 65,
    sleepHours: 7,
    steps: 8000,
    ...patch,
  }));
}

export function profile({
  settings,
  days = history(),
  windows = [],
  moments = [],
  ...options
} = {}) {
  const person = createPersonalProfile({ ...fixed, ...options });
  person.update({ preference: 'any', ...settings });
  if (days.length || windows.length || moments.length)
    person.ingest({ source: 'provided', days, windows, moments });
  return person;
}

export function reading(heartRateBpm, at = now, active = false) {
  return { at, heartRateBpm, active };
}
