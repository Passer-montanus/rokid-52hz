import assert from 'node:assert/strict';
import test from 'node:test';
import { createLensApi } from '../agent/pages/meet/api.js';
import { createLens } from '../agent/pages/meet/lens.js';
import { readVoiceModels } from '../agent/pages/meet/model.js';
import { rehearsal } from '../lens-preview/rehearsal.mjs';

const gemini = 'gemini-live',
  mini = 'minimax';
const choices = [gemini, mini];
const list = (selected = gemini, available = choices) => ({ selected, available });

test('R2.5 读取挂起、旧服务无路由或网络错误均不阻塞独立问答和个人命中', async (t) => {
  for (const route of ['solo', 'ask']) {
    for (const why of ['pending', 'offline', 'service']) {
      const r = suite(t);
      const pending = Promise.withResolvers(),
        reads = [];
      r.api.voiceModels = async (signal) => {
        reads.push(signal);
        if (why === 'pending') return pending.promise;
        throw Error(why);
      };
      await r.jump(route);
      assert.equal(r.page().phase, 'assistant');
      assert.equal(r.page().voiceModel, null);
      assert.equal(reads.length, 1);
      assert.equal(reads[0].aborted, true);
      assert.equal(r.calls[0].purpose, 'assistant');
      const page = r.page();
      pending.resolve(list(mini));
      await r.clock.advance(0);
      assert.equal(r.page(), page);
      assert.equal(r.calls.length, 1);
    }
  }
});

test('R2.5 显式切换须收到同一选择的有效回执，失败只可重新读取，不盲目重发', async (t) => {
  for (const bad of ['offline', list(), list(null), list(mini, [gemini]), {}, null]) {
    const r = suite(t);
    let writes = 0;
    r.api.setVoiceModel = async (selected) => {
      assert.equal(selected, mini);
      writes++;
      if (bad === 'offline') throw Error('offline');
      return bad;
    };
    await r.jump('voiceModel');
    await r.select(1);
    assert.equal(r.page().phase, 'modelError');
    assert.equal(r.page().title, '保存未确认');
    assert.doesNotMatch(r.page().tip, /生效|成功|已保存/);
    await r.press('Enter');
    assert.equal(r.page().phase, 'voiceModel');
    assert.equal(r.page().models.selected, gemini);
    assert.equal(r.page().cursor, 0);
    assert.equal(writes, 1);
    await r.keys('Backspace', 'Backspace', 'ArrowUp', 'ArrowUp', 'Enter');
    assert.equal(r.page().voiceModel, gemini);
  }
});

test('R2.5 读取和保存超时、返回、掉线或退后台均取消，迟到结果不能覆盖新状态', async (t) => {
  for (const save of [false, true])
    for (const exit of ['back', 'hide', 'timeout', 'offline']) {
      const r = suite(t);
      const wait = Promise.withResolvers();
      let signal;
      await r.jump('settings');
      const name = save ? 'setVoiceModel' : 'voiceModels';
      const original = r.api[name];
      if (save) await r.select(2);
      r.api[name] = (...args) => {
        signal = args.at(-1);
        return wait.promise;
      };
      await r.select(save ? 1 : 2);
      assert.equal(r.page().phase, 'modelBusy');
      r.api[name] = original;
      if (exit === 'back') await r.press('Backspace');
      else if (exit === 'hide') r.app.hide();
      else if (exit === 'offline') r.app.offline();
      else await r.clock.advance(save ? 4200 : 3200);
      assert.ok(signal.aborted);
      assert.equal(
        r.page().phase,
        exit === 'back' ? 'settings' : exit === 'hide' ? 'hidden' : 'modelError',
      );
      const before = r.page();
      wait.resolve(list(mini));
      await r.clock.advance(0);
      assert.equal(r.page(), before);
      assert.equal(r.calls.length, 0);
      assert.deepEqual(r.trace, []);
      await r.jump('voiceModel');
      assert.equal(r.page().models.selected, gemini);
    }
});

test('R2.5 再次进入按本档重新读取，勾选不会跨档保留，也不影响 AI 小屿的媒体入口', async (t) => {
  const r = suite(t, { mode: 'demo', replay: true });
  await r.jump('voiceModel');
  await r.select(1);
  assert.equal(r.state.selected, mini);
  await r.jump('invite');
  await r.clock.advance(2700);
  assert.equal(r.page().phase, 'approved');
  assert.equal(r.page().voiceModel, undefined);
  assert.deepEqual(r.calls, []);
  await r.press('Enter');
  assert.equal(r.page().phase, 'room');
  assert.equal(r.page().voiceModel, undefined);
  assert.equal(r.calls[0].purpose, 'peer');
  await r.press('Backspace');
  await r.jump('ask');
  assert.equal(r.page().voiceModel, mini);
  assert.equal(r.calls[0].purpose, 'assistant');
  r.state.selected = gemini;
  assert.equal(r.page().voiceModel, mini);
  await r.jump('solo');
  assert.equal(r.page().voiceModel, gemini);
  assert.deepEqual(r.calls[0].options, { moment: 'none' });
  const personal = suite(t);
  await personal.jump('voiceModel');
  assert.equal(personal.page().models.selected, gemini);
});

function suite(t, options = {}) {
  const state = { selected: gemini };
  const r = rehearsal(createLens, { mode: 'personal', modelState: state, ...options });
  const page = r.app.view;
  const keys = async (...codes) => {
    for (const code of codes) await r.press(code);
  };
  t.after(async () => {
    r.app.hide();
    await r.clock.advance(0);
    assert.equal(r.clock.pending(), 0);
    assert.ok(r.calls.every((call) => call.stopped));
  });
  return { ...r, state, page, keys, ids: () => page().rows?.map((row) => row.id) };
}

test('R2.5 只解析已知且互异的可用模型和确认过的选择，丢弃多余字段', () => {
  for (const sample of [list(), list(mini, [mini, gemini]), list(null, []), list(null, [mini])]) {
    const result = readVoiceModels({ ...sample, debug: 'not for display' });
    assert.deepEqual(result, sample);
    assert.notEqual(result.available, sample.available);
  }
  for (const invalid of [
    null,
    {},
    { available: choices },
    list(gemini, [mini]),
    list('other'),
    list(false),
    list(null, ['unknown']),
    list(null, [mini, mini]),
    list(null, [gemini, mini, gemini]),
    list(null, 'minimax'),
    list(null, [null]),
  ])
    assert.throws(() => readVoiceModels(invalid), /model_unavailable/);
});

test('R2.5 仅真实发起端支持读写，拒绝未知标识，旧端口四个入口，模型不可用仍支持独立问答', async (t) => {
  for (const [role, synthetic] of [
    ['sender', true],
    ['peer', false],
    ['sender', null],
  ]) {
    const api = createLensApi({ role, synthetic, url: 'http://fixture.invalid' }, assert.fail);
    assert.equal(api.voiceModels, undefined);
    assert.equal(api.setVoiceModel, undefined);
  }
  const api = createLensApi(
    { role: 'sender', synthetic: false, url: 'http://fixture.invalid' },
    assert.fail,
  );
  for (const value of ['Gemini Live', 'MiniMax', null, {}, undefined])
    await assert.rejects(api.setVoiceModel(value), /model_unavailable/);
  const r = suite(t, { modelState: undefined });
  await r.jump('settings');
  assert.deepEqual(r.ids(), ['profile', 'heart', 'voiceModel', 'probe']);
  assert.equal(r.page().rows[2].detail, '暂不可用');
  await r.select(2);
  assert.equal(r.page().phase, 'modelError');
  await r.press('Backspace');
  assert.equal(r.page().cursor, 2);
  await r.keys('ArrowDown', 'Enter');
  assert.equal(r.page().phase, 'probeResult');
  await r.jump('solo');
  assert.equal(r.calls[0].purpose, 'assistant');
  assert.equal(r.page().voiceModel, undefined);
});

test('R2.5 首页下滑进入设置后选择语音模型，核对当前选项，确认后下一次个人问询生效', async (t) => {
  for (const replay of [true, false]) {
    const r = suite(t, { replay });
    const writes = [];
    const send = r.api.setVoiceModel;
    r.api.setVoiceModel = (selected, signal) => {
      writes.push(selected);
      return send(selected, signal);
    };
    await r.jump('home');
    await r.keys('ArrowDown', 'ArrowUp', 'ArrowUp');
    assert.equal(r.page().phase, 'settings');
    assert.deepEqual(r.ids(), ['profile', 'heart', 'voiceModel', 'probe']);
    assert.equal(r.page().cursor, 2);
    assert.equal(r.page().rows[2].detail, 'Gemini Live');
    await r.press('Enter');
    assert.deepEqual(r.ids(), choices);
    assert.equal(r.page().rows[0].icon, 'check');
    await r.press('ArrowUp');
    assert.equal(r.page().cursor, 1);
    assert.deepEqual(writes, []);
    await r.press('Backspace');
    assert.equal(r.page().cursor, 2);
    assert.deepEqual(writes, []);
    await r.keys('Enter', 'ArrowDown', 'Enter');
    r.app.press('Enter', 'tap');
    assert.equal(r.page().phase, 'settings');
    assert.equal(r.page().tip, '下次对话生效');
    assert.equal(r.page().rows[2].detail, 'MiniMax');
    assert.deepEqual(writes, [mini]);
    assert.deepEqual(r.trace, []);
    assert.deepEqual(r.calls, []);
    await r.keys('Backspace', 'Enter');
    await r.clock.advance(400);
    assert.equal(r.page().phase, 'found');
    await r.complete();
    assert.equal(r.page().phase, 'personal');
    await r.press('Enter');
    assert.equal(r.page().phase, 'assistant');
    assert.equal(r.page().voiceModel, mini);
    assert.deepEqual(r.calls[0].options, { moment: r.current().matchId });
    await r.press('Backspace');
    await r.press('Backspace');
    assert.equal(r.page().phase, 'ending');
    await r.clock.advance(1500);
    await r.keys('ArrowDown', 'ArrowUp', 'ArrowUp', 'Enter');
    assert.equal(r.page().cursor, 1);
    assert.equal(r.page().rows[1].icon, 'check');
    await r.keys('ArrowUp', 'Enter');
    assert.deepEqual(writes, [mini, gemini]);
    await r.jump('ask');
    assert.equal(r.page().voiceModel, gemini);
  }
});

test('R2.5 尊重服务端顺序、单项、无默认与空列表，未提供的模型无法提交', async (t) => {
  for (const sample of [
    list(gemini, [mini, gemini]),
    list(mini, [mini]),
    list(null, [gemini]),
    list(null, []),
  ]) {
    const r = suite(t);
    const writes = [];
    r.api.voiceModels = async () => sample;
    r.api.setVoiceModel = async (id) => {
      writes.push(id);
      return list(id, sample.available);
    };
    await r.jump('voiceModel');
    if (!sample.available.length) {
      assert.equal(r.page().phase, 'modelError');
      assert.equal(r.page().title, '暂无可用模型');
      await r.press('Enter');
      assert.deepEqual(writes, []);
      await r.press('Backspace');
      assert.equal(r.page().phase, 'settings');
      continue;
    }
    assert.deepEqual(r.ids(), sample.available);
    assert.equal(r.page().cursor, Math.max(0, sample.available.indexOf(sample.selected)));
    assert.equal(
      r.page().rows.filter((row) => row.icon === 'check').length,
      sample.selected === null ? 0 : 1,
    );
    await r.press('ArrowDown');
    const chosen = r.ids()[r.page().cursor];
    await r.press('Enter');
    assert.deepEqual(writes, [chosen]);
    assert.ok(sample.available.includes(chosen));
  }
});
