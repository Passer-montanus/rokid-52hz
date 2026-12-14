// Dedicated, disposable receiver for the solo demo. The Mac microphone and
// the sender's history are never exposed to the receiver or to the models.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { validBody, validId, validClientId } from '../server/encounter-wire.mjs';
import { createPeerReply, createPeerVoice } from '../server/voice/xiaoyu.js';
import { validGrant } from '../mac/development.mjs';

const encounter = '/api/encounter';
const receiving = encounter + '/receiving';
const profile = '/api/whale';
const media = encounter + '/media';
const isActive = (s) => ['accepted', 'unread', 'pending'].includes(s);
const requireOk = (ok) => {
  if (!ok) throw Error('demo_peer_unavailable');
};
function receiverApi(origin, token) {
  requireOk(
    validGrant(token) &&
      /^http:\/\/127\.0\.0\.1:\d{1,5}$/u.test(origin) &&
      !['8792', '8793'].includes(new URL(origin).port),
  );
  return async (path, body, signal) => {
    requireOk([profile, encounter, receiving, media].includes(path));
    const timeout = AbortSignal.timeout(body?.action ? 16000 : 4000);
    const res = await fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + token },
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw Error('peer_request_failed');
    }
    return res.json();
  };
}

function initial(enabled = false, phase = 'idle') {
  return {
    enabled,
    phase,
    expiresAt: null,
    messages: [],
    captions: [],
    incoming: false,
    outgoing: false,
  };
}
function safeMessages(data) {
  requireOk(Array.isArray(data) && data.length <= 40);
  return data.map(({ from, text, clientId }) => {
    requireOk(['sender', 'peer'].includes(from) && validBody(text) && validClientId(clientId));
    return { role: from, text };
  });
}

export async function startXiaoyu({
  env,
  origin,
  report = () => {},
  api = receiverApi(origin, env.JINGYU_PEER_TOKEN),
  reply = createPeerReply(env),
  voice = createPeerVoice(env),
  selectedModel,
  pollMs = 520,
  initiallyEnabled = true,
  now = Date.now,
}) {
  // Validate the explicit booth flag and a pristine, in-memory second profile
  // before changing a setting. A normal receiver must never auto-consent.
  const check = (p) => p?.source === 'public-replay' && p.demoPeer === 'ai' && p.ready === true;
  requireOk(
    typeof selectedModel === 'function' &&
      typeof initiallyEnabled === 'boolean' &&
      check(await api(profile)),
  );
  const initialRoom = await api(encounter);
  requireOk(initialRoom.mode === 'agora' && !isActive(initialRoom.status));
  requireOk((await api(receiving)).enabled === false);
  const who = await api(profile, {
    userId: '小屿',
    gender: 'feminine',
    preference: 'any',
    threshold: 75,
  });
  requireOk(
    check(who) &&
      who.settings.gender === 'feminine' &&
      who.settings.preference === 'any' &&
      who.settings.threshold === 75,
  );
  let view = initial(),
    current,
    waiting,
    timer,
    closed = false,
    sequence = 0;
  let switches = Promise.resolve();
  const finishing = new Set();
  function cleanup(job) {
    const work = Promise.resolve(job)
      .catch(() => {})
      .finally(() => finishing.delete(work));
    finishing.add(work);
  }
  function reset(phase) {
    const old = current;
    current = undefined;
    view = initial(view.enabled, phase);
    if (!old) return;
    clearTimeout(old.deadline);
    old.control.abort();
    if (old.room) cleanup(old.room.close());
    report(phase === 'error' ? 'failed' : 'ended');
  }
  const live = (job) => current === job && !closed && view.enabled && !job.control.signal.aborted;
  const set = (job, patch) => {
    if (!live(job)) return;
    if (patch.phase && patch.phase !== view.phase) report(patch.phase);
    view = { ...view, ...patch };
  };
  function timeout(job, until) {
    if (until === job.expiresAt) return;
    clearTimeout(job.deadline);
    job.expiresAt = until;
    job.deadline = setTimeout(
      () => {
        if (live(job)) reset('ended');
      },
      Math.max(1, until - now()),
    );
    job.deadline.unref?.();
  }
  function fail(job) {
    if (!live(job)) return;
    const { id } = job;
    reset('error');
    blocked = id;
    cleanup(api(encounter, { action: 'end', id }));
  }
  let blocked;
  async function answer(job, state) {
    const batch = state.messages;
    const last = batch.at(-1);
    const messages = safeMessages(batch);
    set(job, { messages });
    if (!last || last.from !== 'sender' || job.responding || last.clientId === job.lastSent) {
      if (!job.responding) set(job, { phase: 'text' });
      return;
    }
    job.responding = true;
    set(job, { phase: 'writing' });
    const { signal } = job.control;
    try {
      const text = await reply(
        messages,
        AbortSignal.any([signal, AbortSignal.timeout(12000)]),
        job.selected,
      );
      if (!live(job)) return;
      requireOk(validBody(text));
      // If several senders' lines arrived during inference, regenerate on the
      // next poll instead of replying to an abandoned or superseded turn.
      const latest = await api(encounter, undefined, signal);
      if (
        !live(job) ||
        latest.id !== job.id ||
        latest.status !== 'accepted' ||
        latest.messages?.at(-1)?.clientId !== last.clientId
      )
        return;
      const clientId = randomUUID();
      const sent = await api(encounter, { action: 'send', id: job.id, text, clientId }, signal);
      if (!live(job)) return;
      requireOk(
        sent.id === job.id &&
          sent.status === 'accepted' &&
          sent.messages.some(
            (m) => m.from === 'peer' && m.clientId === clientId && m.text === text,
          ),
      );
      job.lastSent = last.clientId;
      set(job, { phase: 'text', messages: safeMessages(sent.messages) });
      report('reply-confirmed');
    } finally {
      job.responding = false;
    }
  }
  // The glasses stop their WHIP tracks immediately. RTC can therefore report
  // user-left before the matching HTTP end reaches the service. Stop media and
  // hide captions at once, but classify only after checking the same call.
  function mediaStopped(job) {
    if (!live(job) || job.checkingEnd) return;
    job.checkingEnd = true;
    if (job.room) {
      cleanup(job.room.close());
      job.room = undefined;
    }
    view = initial(true, 'ended');
    const signal = AbortSignal.any([job.control.signal, AbortSignal.timeout(1500)]);
    cleanup(
      (async () => {
        try {
          for (const ms of [0, 110, 255, 530]) {
            if (ms) await delay(ms, undefined, { signal });
            if (!live(job)) return;
            const state = await api(encounter, undefined, signal);
            if (!live(job)) return;
            if (state.mode !== 'agora') break;
            if (state.id === job.id && state.status === 'ended') {
              reset('ended');
              return;
            }
            if (state.id !== job.id || state.status !== 'accepted') break;
          }
        } catch {
          // If the server cannot confirm the exit, leave the failure visible.
        }
        if (live(job)) fail(job);
      })(),
    );
  }
  async function speak(job) {
    const signal = job.control.signal;
    const grant = await api(media, { id: job.id }, signal);
    if (!live(job)) return;
    const room = await voice({
      selected: job.selected,
      grant,
      signal,
      onFailure: () => mediaStopped(job),
      update: (patch) => {
        if (!live(job) || job.checkingEnd) return;
        if (patch.incoming && !view.incoming) report('received-audio');
        if (patch.outgoing && !view.outgoing) report('sent-audio');
        if (patch.captions?.some((line) => line.role === 'sender') && !job.heard) {
          job.heard = true;
          report('heard');
        }
        const captions = patch.captions ?? [];
        const request = captions.findIndex((line) => line.role === 'sender');
        if (captions[0]?.role === 'peer' && !job.greeted && !job.heard) {
          job.greeted = true;
          report('greeted');
        }
        if (
          request >= 0 &&
          !job.answered &&
          captions.slice(request + 1).some((line) => line.role === 'peer')
        ) {
          job.answered = true;
          report('answered');
        }
        set(job, patch);
      },
    });
    if (!live(job) || job.checkingEnd) return room.close();
    job.room = room;
    set(job, { phase: 'voice' });
  }
  function observe(state) {
    requireOk(state.mode === 'agora');
    if (!isActive(state.status)) {
      if (current) reset('ended');
      return;
    }
    requireOk(
      validId(state.id) &&
        ['text', 'voice'].includes(state.kind) &&
        Number.isSafeInteger(state.expiresAt),
    );
    if (state.id === blocked || state.expiresAt <= now()) return;
    if (current && current.id !== state.id) reset('ended');
    if (!current) {
      // Never adopt a conversation accepted elsewhere.
      if (state.status === 'accepted') return;
      current = {
        id: state.id,
        kind: state.kind,
        selected: selectedModel(),
        control: new AbortController(),
      };
      view = initial(true);
    }
    const job = current;
    requireOk(job.kind === state.kind);
    if (job.checkingEnd) return;
    timeout(job, state.expiresAt);
    set(job, { expiresAt: state.expiresAt });
    if (state.status !== 'accepted') {
      if (job.accepting || job.accepted) return;
      requireOk(
        (state.status === 'unread' && state.kind === 'text') ||
          (state.status === 'pending' && state.kind === 'voice'),
      );
      set(job, { phase: state.kind === 'text' ? 'unread' : 'invited' });
      if (!['gemini-live', 'minimax'].includes(job.selected)) {
        fail(job);
        return;
      }
      report(state.kind + '-' + job.selected);
      job.accepting = true;
      cleanup(
        api(encounter, { action: 'accept', id: state.id }, job.control.signal)
          .then((result) => {
            if (!live(job)) return;
            requireOk(
              result.id === job.id && result.kind === job.kind && result.status === 'accepted',
            );
            job.accepted = true;
            report('accepted');
            observe(result);
          })
          .catch(() => fail(job)),
      );
      return;
    }
    if (!job.accepted) return;
    if (state.kind === 'text') cleanup(answer(job, state).catch(() => fail(job)));
    else if (!job.joining) {
      job.joining = true;
      set(job, { phase: 'joining' });
      cleanup(
        speak(job).catch(() => {
          if (!job.checkingEnd) fail(job);
        }),
      );
    }
  }
  function running(id) {
    return !closed && view.enabled && id === sequence;
  }
  async function poll(id) {
    try {
      const state = await api(encounter);
      if (running(id)) observe(state);
    } catch {
      if (running(id)) {
        if (current) fail(current);
        else view = initial(true, 'error');
      }
    } finally {
      if (running(id))
        timer = setTimeout(() => {
          waiting = poll(id);
        }, pollMs);
    }
  }
  async function toggle(enabled) {
    requireOk(typeof enabled === 'boolean');
    const id = ++sequence;
    clearTimeout(timer);
    const active = current?.id;
    if (!enabled) {
      reset('idle');
      view = initial(false);
    }
    const work = async () => {
      if (active && !enabled) await api(encounter, { action: 'end', id: active }).catch(() => {});
      const state = await api(receiving, { enabled });
      requireOk(state.enabled === enabled);
      if (id !== sequence || closed) return;
      if (!enabled) {
        // This also handles a just-accepted invitation whose response raced
        // the local close. Withdrawal ends independently accepted chats too.
        const latest = await api(encounter);
        if (isActive(latest.status) && validId(latest.id))
          await api(encounter, { action: 'end', id: latest.id });
      }
      view = initial(enabled);
      report(enabled ? 'enabled' : 'disabled');
      if (enabled) waiting = poll(id);
    };
    const job = switches.then(work);
    switches = job.catch(() => {
      if (id === sequence) view = initial(false, 'error');
    });
    return job;
  }
  const start = async () => {
    try {
      if (initiallyEnabled) await toggle(true);
      else report('disabled');
    } catch (error) {
      await toggle(false).catch(() => {});
      throw error;
    }
  };
  await start();
  return {
    read() {
      return structuredClone(view);
    },
    setEnabled(enabled) {
      if (closed || typeof enabled !== 'boolean') throw Error('closed');
      if (enabled && view.enabled) return switches;
      return toggle(enabled);
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        await toggle(false);
      } finally {
        await Promise.allSettled([waiting, ...finishing]);
      }
    },
  };
}
