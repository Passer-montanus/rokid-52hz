import { strict as assert } from 'node:assert';
import { createStageProfile } from '../server/whale-personal.mjs';
import { createStageDevice } from '../server/jingyu-stage-device.mjs';
import { createStageWearable } from '../server/whale-stage-wearable.mjs';
import { at, chat, find, fixture, profile, receiving } from './jingyu-service-personal-fixture.mjs';

const days = (restingBpm) =>
  Array.from({ length: 7 }, (_, i) => ({
    date: '2024-03-0' + (i + 1),
    restingBpm,
    sleepHours: 7,
    steps: 8000,
  }));
export const replay = { sender: days(63), peer: days(68) };
export const entry = { real: true, publicReplay: replay, stageWearable: true, offlinePair: true };
export const presence = '/api/nearby/presence';
export const confirm = '/api/nearby/confirm';
export const shared = '/api/nearby/current';
export const media = chat + '/media';
export const compose = chat + '/compose';
export const voice = '/voice/sessions';
export const empty = { state: 'empty' };
export const on = { enabled: true };
export const off = { enabled: false };
export const windowState = (patch = {}) => ({
  online: true,
  visible: true,
  frequencyHz: null,
  ...patch,
});
export const invite = (matchId, kind = 'voice') => ({ action: 'invite', kind, matchId });
export const prepare = (matchId, text = '你好，最近读了什么书？') => ({
  action: 'prepare',
  matchId,
  text,
});
export const action = (matchId, action) => ({ matchId, action });
export const status = (status) => ({ status });

// Use the same adapter as the server for fault injection. Only the RTM,
// vision and model boundaries are replaced. The real entry never sends.
export async function stage(t, { transform, ...options } = {}) {
  const f = await fixture(t, {
    stageWearable: true,
    profileFactory({ now }, role) {
      const stream = createStageWearable({ role, now, startAt: at });
      const device = createStageDevice({
        role,
        now,
        startAt: at,
        stream: transform
          ? {
              read(time) {
                return transform(stream.read(time), role, time);
              },
              setFrequencyHz: stream.setFrequencyHz,
            }
          : stream,
      });
      return createStageProfile({ now, days: replay[role], device });
    },
    ...options,
  });
  const register = (patch) => f.peer(presence, windowState(patch));
  async function setupPair(enabled = true) {
    await f.call(profile, { preference: 'feminine' });
    await f.peer(profile, { preference: 'masculine' });
    assert.deepEqual(await register(), { ok: true });
    assert.deepEqual(await f.peer(receiving, { enabled }), { enabled });
  }
  async function pair(enabled = true) {
    await setupPair(enabled);
    const candidate = await f.call(find, {});
    assert.equal(candidate.state, 'found');
    assert.equal(candidate.canContact, false);
    const result = await f.call(confirm, { matchId: candidate.matchId });
    assert.deepEqual(result, { ...candidate, canContact: enabled });
    return result;
  }
  return { ...f, register, setupPair, pair };
}
