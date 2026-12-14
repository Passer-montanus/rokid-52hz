import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setImmediate as flush } from 'node:timers/promises';
import { createContact } from '../mac/web/stage-contact.mjs';
import { voiceRoom } from '../mac/web/rtc.mjs';

const chat = '/api/encounter';
function fixture(t, { microphone, permission, mode = 'agora' } = {}) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const id = randomUUID();
  let frame = {
    mode,
    id,
    status: 'pending',
    kind: 'voice',
    from: '小鲸F21A',
    revision: 1,
    expiresAt: now + 30000,
    messages: [],
  };
  const events = [],
    views = [],
    finished = [];
  const grant =
    mode === 'local'
      ? { mode }
      : {
          mode,
          appId: randomUUID(),
          channel: randomUUID(),
          uid: 'agent-' + randomUUID(),
          token: randomUUID(),
        };
  const api = async (path, body) => {
    if (!body) return frame;
    assert.equal(body.id, id);
    if (path === chat + '/media') {
      events.push('grant');
      return permission ? permission.promise : grant;
    }
    assert.equal(path, chat);
    events.push(body.action);
    const status = { accept: 'accepted', decline: 'declined', end: 'ended' }[body.action];
    assert.ok(status);
    return (frame = { ...frame, status, revision: frame.revision + 1 });
  };
  const track = Object.assign(new EventEmitter(), {
    stop() {
      events.push('stop');
    },
    close() {
      events.push('close');
    },
    async setEnabled(enabled) {
      events.push(enabled ? 'unmute' : 'mute');
    },
  });
  const client = Object.assign(new EventEmitter(), {
    async join(...identity) {
      assert.deepEqual(identity, [grant.appId, grant.channel, grant.token, grant.uid]);
      events.push('join');
    },
    async publish(tracks) {
      assert.deepEqual(tracks, [track]);
      events.push('publish');
    },
    async subscribe(user, type) {
      assert.equal(type, 'audio');
      events.push('subscribe');
    },
    async leave() {
      events.push('leave');
    },
  });
  const sdk = Object.assign(new EventEmitter(), {
    setLogLevel() {},
    disableLogUpload() {},
    createClient() {
      return client;
    },
    async createMicrophoneAudioTrack() {
      events.push('mic');
      return microphone ? microphone(track) : track;
    },
  });
  const control = createContact({
    mode,
    api,
    render: (s) => views.push(s),
    finish: (outcome) => finished.push(outcome),
    roomFactory: (args) =>
      voiceRoom({
        ...args,
        load: async () => {
          events.push('load');
          return sdk;
        },
      }),
  });
  t.after(() => control.close());
  control.start();
  async function press(code = 'Enter', elapsed = 350) {
    now += elapsed;
    control.press(code);
    await flush();
    return control.view();
  }
  return { control, press, views, finished, events, grant, sdk, client, track };
}

test('M11 显式重试麦克风保留同次许可，发布后仍等对方，订阅后才显示通话，远端离开先释放', async (t) => {
  let denied = true;
  const f = fixture(t, {
    microphone(track) {
      if (denied) {
        denied = false;
        throw Error('permission');
      }
      return track;
    },
  });
  const { control, press, client, events, track, finished, sdk } = f;
  await flush();
  assert.equal(control.view().step, 'choice');
  assert.equal((await press()).step, 'accepted');
  assert.equal((await press('Enter', 50)).step, 'accepted');
  assert.deepEqual(events, ['accept']);
  assert.equal((await press()).retry, 'mic');
  assert.deepEqual(events, ['accept', 'grant', 'load', 'mic', 'leave']);
  assert.equal((await press()).title, '已加入 · 等待对方');
  assert.equal(events.filter((v) => v === 'grant').length, 1);
  assert.deepEqual(events.slice(-4), ['load', 'mic', 'join', 'publish']);
  const remote = {
    uid: 'other',
    audioTrack: {
      play() {
        events.push('play');
      },
      stop() {
        events.push('remote-stop');
      },
    },
  };
  client.emit('user-published', remote, 'video');
  assert.equal(control.view().connected, true);
  client.emit('user-published', remote, 'audio');
  await flush();
  assert.equal(control.view().step, 'talk');
  assert.deepEqual(events.slice(-2), ['subscribe', 'play']);
  sdk.emit('autoplay-failed');
  assert.equal(control.view().blocked, true);
  assert.equal((await press()).blocked, false);
  assert.equal(events.at(-1), 'play');
  assert.equal((await press()).muted, true);
  assert.equal(events.at(-1), 'mute');
  client.emit('user-left', remote);
  // The old track must already be closed before the API receives the hangup.
  assert.deepEqual(events.slice(-5), ['remote-stop', 'stop', 'close', 'leave', 'end']);
  await flush();
  assert.equal(control.view(), undefined);
  assert.deepEqual(finished, [{ declined: false }]);
  for (const source of [client, track, sdk]) assert.deepEqual(source.eventNames(), []);
  control.close();
  assert.equal(events.filter((v) => v === 'close').length, 1);
});

test('R3.24 同一轮重复续签信号只请求一次，挂断后迟到的许可不再更新房间', async (t) => {
  const { press, client, events, finished } = fixture(t);
  const gate = Promise.withResolvers();
  let renewals = 0;
  client.renewToken = async () => {
    renewals++;
    await gate.promise;
  };
  await flush();
  await press();
  await press();
  client.emit('token-privilege-will-expire');
  client.emit('token-privilege-will-expire');
  await flush();
  client.emit('token-privilege-will-expire');
  await flush();
  assert.equal(renewals, 1);
  assert.equal(events.filter((v) => v === 'grant').length, 2);
  gate.resolve();
  await flush();
  client.emit('token-privilege-will-expire');
  await flush();
  assert.equal(renewals, 2);
  client.emit('token-privilege-will-expire');
  await press('Backspace');
  await flush();
  assert.equal(renewals, 2);
  assert.equal(events.filter((v) => v === 'close').length, 1);
  assert.deepEqual(finished, [{ declined: false }]);
});

test('M11/M12 加入请求尚未返回便关闭，迟到许可不能启动 SDK 或麦克风', async (t) => {
  const permission = Promise.withResolvers();
  const { control, press, events, grant, views } = fixture(t, { permission });
  await flush();
  await press();
  assert.equal((await press()).step, 'joining');
  control.close();
  permission.resolve(grant);
  await flush();
  assert.deepEqual(events, ['accept', 'grant']);
  assert.equal(control.view(), undefined);
  assert.ok(!views.some((v) => v.step === 'talk'));
});

test('M11/M12 挂断后才取得音轨也须停止，拒绝晚到的发布事件', async (t) => {
  const gate = Promise.withResolvers();
  const { control, press, events, track, client } = fixture(t, { microphone: () => gate.promise });
  await flush();
  await press();
  await press();
  assert.equal(events.at(-1), 'mic');
  await press('Backspace');
  gate.resolve(track);
  client.emit('user-published', { uid: 'other' }, 'audio');
  await flush();
  assert.deepEqual(events, ['accept', 'grant', 'load', 'mic', 'leave', 'end', 'stop', 'close']);
  assert.equal(control.view(), undefined);
});

test('M11 已经发布但底层连接中断，停麦并提示实际故障，不复用媒体回调', async (t) => {
  const { control, press, client, events, finished } = fixture(t);
  await flush();
  await press();
  await press();
  client.emit('connection-state-change', 'RECONNECTING');
  await flush();
  assert.deepEqual(finished, [{ fault: '语聊连接中断' }]);
  assert.deepEqual(events.slice(-3), ['stop', 'close', 'leave']);
  assert.equal(control.view(), undefined);
  client.emit('connection-state-change', 'CONNECTED');
  await press();
  assert.equal(events.filter((v) => v === 'mic').length, 1);
});

test('M11 stageLocal 加入回执缺失或模式不一致不能进入待机或通话', async (t) => {
  const permission = Promise.withResolvers();
  const { press, events, finished, views } = fixture(t, { permission, mode: 'local' });
  await flush();
  await press();
  await press();
  assert.equal((await press()).step, 'joining');
  assert.deepEqual(events, ['accept', 'grant']);
  permission.resolve({ mode: 'agora' });
  await flush();
  assert.deepEqual(finished, [{ fault: '语聊许可已失效' }]);
  assert.ok(!views.some((v) => v.step === 'talk' || v.step === 'local'));
  assert.deepEqual(events, ['accept', 'grant']);
});
