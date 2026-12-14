import { api, button, el, root } from './controls.mjs';
import { ingestLimit, parseBatch, personalView, validSettings } from './personal-data.mjs';
import { locationSession } from './location.mjs';

const locationText = {
  idle: '尚未提供位置',
  locating: '正在请求本机定位…',
  sharing: '已提供位置，前台约每 12 秒刷新',
  revoking: '正在撤回位置…',
  withdrawn: '位置已撤回',
  uncertain: '撤回未确认，请重试。刷新已停止，原位置最多 30 秒有效。',
  denied: '定位权限被拒绝，请在系统或浏览器中允许后重试。',
  revoked: '定位权限已撤销。需要时请重新提供位置。',
  stale: '位置已过期，请重新定位。',
  imprecise: '定位误差超过 30 米，请换到开阔处重试。',
  unavailable: '本机定位不可用，请检查位置服务。',
  timeout: '定位超时，请重试。',
  failed: '位置未获服务确认，请检查连接后重试。',
  hidden: '页面已离开前台，定位已停止。',
};

function line(tag, text, id, cls) {
  const node = el(tag, text, cls);
  node.id = id;
  return node;
}
function choice(id, label, values) {
  const select = line('select', undefined, id);
  select.setAttribute('aria-label', label);
  for (const [value, text] of values) select.add(new Option(text, value));
  return select;
}
function field(title, input) {
  const label = el('label', title);
  label.append(input);
  return label;
}

export function personalPanel(container) {
  const source = root.dataset.source;
  if (!['personal', 'public-replay'].includes(source)) throw Error('personal_required');
  const replay = source === 'public-replay';
  let closed = false,
    busy = false,
    selected;
  const controller = new AbortController();
  const { signal } = controller;
  const panel = el('section', undefined, 'personal');
  panel.setAttribute(
    'aria-label',
    replay ? '公开样本、本人偏好与可见性' : '接收端本人资料与可见性',
  );
  const location = el('div', undefined, 'position');
  const locationStatus = line('p', locationText.idle, 'location-status');
  locationStatus.setAttribute('role', 'status');
  const share = button('提供本机位置', () => session.start(), '', 'locate');
  const revoke = button('撤回位置', () => void session.stop(), 'danger', 'withdraw');
  revoke.hidden = true;
  const session = locationSession({
    api,
    change(state) {
      locationStatus.dataset.state = state;
      locationStatus.textContent = locationText[state];
      const sharing = ['locating', 'sharing', 'revoking', 'uncertain'].includes(state);
      share.hidden = sharing;
      revoke.hidden = !sharing;
      revoke.disabled = state === 'revoking';
      revoke.textContent =
        state === 'uncertain' ? '重试撤回' : state === 'locating' ? '取消定位' : '撤回位置';
    },
  });
  const locationInfo = el('div');
  locationInfo.append(el('h3', '附近可见'), locationStatus);
  location.append(locationInfo, share, revoke);
  const policy = el(
    'p',
    replay
      ? '公开样本只用于基线。这里分享的是本机真实位置，配对还需开启接收。'
      : '仅使用本机定位。提供位置并开启接收，双方资料和阈值都符合时才能配对。',
    'metadata',
  );

  const settings = el('fieldset');
  const gender = choice('gender', '我的性别', [
    ['', '暂不填写'],
    ['masculine', '男'],
    ['feminine', '女'],
    ['other', '其他'],
  ]);
  // The server distinguishes a default from an explicit selection, even
  // when the user selects the same value or explicitly clears the field.
  let genderEdited = false;
  gender.addEventListener('change', () => {
    genderEdited = true;
  });
  const preference = choice('preference', '希望遇见', [
    ['', '请选择'],
    ['any', '性别不限'],
    ['masculine', '男'],
    ['feminine', '女'],
  ]);
  const threshold = line('input', undefined, 'threshold');
  Object.assign(threshold, {
    type: 'number',
    min: '0',
    max: '99',
    step: '1',
    autocomplete: 'off',
    required: true,
  });
  threshold.setAttribute('aria-label', '心动阈值，0 至 99');
  const save = button(
    '保存设置',
    () => {
      const patch = {
        ...(genderEdited && { gender: gender.value || null }),
        preference: preference.value,
        threshold: threshold.valueAsNumber,
      };
      if (!validSettings(patch))
        return report('请选择希望遇见的人，并填写 0 至 99 的整数阈值。', true);
      void request('/api/whale', patch, '设置已保存');
    },
    'primary',
    'save-profile',
  );
  const fields = el('div', undefined, 'profile-fields');
  fields.append(
    field('我的性别', gender),
    field('希望遇见', preference),
    field('心动阈值', threshold),
    save,
  );
  const heading = el('div', undefined, 'profile-head');
  const refresh = button('重新读取', () => void request('/api/whale'), 'link', 'reload-profile');
  heading.append(el('h3', replay ? '我的配对设置' : '我的资料'), refresh);
  const summary = line('p', replay ? '正在读取公开样本…' : '正在读取本人资料…', 'profile-summary');
  const notice = line('p', '', 'profile-notice');
  notice.setAttribute('role', 'status');
  const input = line('input', undefined, 'data-file');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.hidden = true;
  const pick = button('选择资料 JSON', () => input.click(), '', 'select-data');
  const ingest = button('确认导入', () => void importFile(), 'primary', 'import-data');
  const cancel = button('取消', reset, 'link', 'cancel-data');
  const imports = el('div', undefined, 'profile-imports');
  imports.append(input, pick, ingest, cancel);
  function reset() {
    selected = undefined;
    input.value = '';
    pick.hidden = false;
    ingest.hidden = cancel.hidden = true;
    report('');
  }
  function report(text, error = false) {
    notice.textContent = text;
    notice.classList.toggle('problem', error);
  }
  function loading(value) {
    busy = value;
    refresh.disabled = settings.disabled = value;
  }
  function update(raw) {
    const view = personalView(raw, source);
    gender.value = view.settings.gender ?? '';
    genderEdited = false;
    preference.value = view.settings.preference ?? '';
    threshold.value = String(view.settings.threshold);
    summary.dataset.ready = String(view.ready);
    if (replay) {
      summary.textContent = view.ready
        ? '公开样本 · ' +
          view.portrait.days +
          ' 个有效日，仅回放基线，无实时心率。当前模式不接受个人资料导入。'
        : '公开样本未就绪，请检查回放服务。当前模式不接受个人资料导入。';
      return;
    }
    summary.textContent = view.ready
      ? '资料已就绪 · 近 28 天有 ' + view.portrait.days + ' 个有效日'
      : '资料未就绪 · 最近 28 个完整 UTC 日中至少需要 7 个有效日，可一次导入已有记录。';
  }
  async function request(path, data, success = '') {
    if (closed || busy || (replay && path === '/api/whale/ingest')) return;
    reset();
    loading(true);
    try {
      const result = await api(path, data, { signal, timeout: 8000 });
      if (closed) return;
      update(result);
      report(success);
      loading(false);
    } catch {
      if (closed) return;
      loading(false);
      if (data === undefined) {
        settings.disabled = true;
        summary.removeAttribute('data-ready');
        summary.textContent = replay
          ? '暂时无法读取公开样本，请检查回放服务和接收端授权。'
          : '暂时无法读取本人资料，请检查连接和接收端授权。';
      } else if (path === '/api/whale/ingest') {
        report('导入未确认。请检查来源、时间、重复记录和连接，重新读取后再试。', true);
      } else report('保存未确认。请检查设置和连接，重新读取后再试。', true);
    }
  }
  input.onchange = () => {
    const file = input.files?.[0];
    reset();
    if (closed || busy || replay || !file) return;
    if (!file.size || file.size > ingestLimit)
      return report('请选择非空且不超过 1 MiB 的 JSON 文件。', true);
    selected = file;
    pick.hidden = true;
    ingest.hidden = cancel.hidden = false;
    report('仅导入本人的记录，文件将交给本机服务。');
  };
  async function importFile() {
    if (busy || !selected || closed || replay) return;
    const file = selected;
    reset();
    loading(true);
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      if (closed) return;
      const body = parseBatch(text);
      loading(false);
      await request('/api/whale/ingest', body, '已导入本人资料');
    } catch {
      if (closed) return;
      loading(false);
      report('文件或来源无效。请按约定格式提供本人记录，不能使用模拟数据。', true);
    }
  }
  settings.append(fields);
  if (!replay) settings.append(imports);
  panel.append(location, policy, heading, summary, settings, notice);
  container.append(panel);
  void request('/api/whale');
  return {
    withdraw() {
      if (!share.hidden) return;
      void session.stop();
    },
    close() {
      if (closed) return;
      closed = true;
      controller.abort();
      reset();
      void session.close();
      panel.remove();
    },
  };
}
