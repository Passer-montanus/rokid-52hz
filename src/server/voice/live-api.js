// The connection owns its capabilities. Tool arguments never contain an
// account, grant, filename, URL, coordinates, arbitrary path or match id.
const object = (properties = {}) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
});
const actions = ['save', 'like', 'dislike', 'discard'];
export const assistantTools = [
  {
    name: 'read_encounter',
    description:
      '查询本次相遇的时间、地点、匹配分数、阈值、来源及保存状态。没有当前相遇时返回空。无需提供任何标识。',
    parameters: object(),
  },
  {
    name: 'read_frequency',
    description:
      '查询本人的鲸遇频率、有效天数、匹配阈值和数据来源。赫兹是产品指标，公开样本不代表本人。',
    parameters: object(),
  },
  {
    name: 'read_session',
    description: '查询当前通话实际使用的模型、当前时间和可用能力。',
    parameters: object(),
  },
  {
    name: 'record_encounter',
    description:
      '执行佩戴者明确要求的操作，取得后端回执。save 保存本次相遇，like 心动，dislike 误判，discard 放弃未保存的本轮。每条语音只执行一次，不会删除历史。',
    parameters: object({ action: { type: 'string', enum: actions } }),
  },
];

// The lens pair keeps provenance inside the service. Its optional feedback
// belongs to saved record details, never a voice action or scoring input.
export const stageAssistantTools = assistantTools.map((tool) => {
  if (tool.name === 'read_frequency')
    return { ...tool, description: '查询本人的鲸遇频率、有效天数和匹配阈值。赫兹是产品指标。' };
  if (tool.name === 'read_encounter')
    return {
      ...tool,
      description: '查询本次相遇的时间、方式、匹配分数、阈值及保存状态。没有当前相遇时返回空。',
    };
  if (tool.name === 'record_encounter')
    return {
      ...tool,
      description: '仅执行本人明确要求的保存或放弃本次相遇，以回执为准。不会删除历史。',
      parameters: object({ action: { type: 'string', enum: ['save', 'discard'] } }),
    };
  return tool;
});

export const visibleTextTool = {
  name: 'read_visible_text',
  description:
    '佩戴者询问眼前画面中的字、书名、数字、招牌、屏幕或翻译时，读取本次相遇首帧的文字。无需口令或额外拍摄。',
  parameters: object(),
};

export function encounterData(
  context,
  { live = false, publicReplay = false, demoPeer = false, stageWearable = false } = {},
) {
  if (!context) return null;
  const { at, place, route, score, appliedThreshold, hasSnapshot, saved } = context;
  if (
    !Number.isSafeInteger(at) ||
    at < 0 ||
    at > 8640000000000000 ||
    !Number.isInteger(score) ||
    !Number.isInteger(appliedThreshold) ||
    !['personal', 'nearby'].includes(route) ||
    appliedThreshold < 0 ||
    score <= appliedThreshold ||
    score > 100
  )
    throw Error('invalid_moment');
  const demo = !stageWearable && demoPeer && publicReplay && route === 'nearby';
  return {
    ...(!stageWearable && {
      来源: publicReplay
        ? '公开样本回放，分数不代表任何真人感受'
        : '本人档，分数是产品指标，不代表对方意愿',
    }),
    方式:
      route === 'nearby'
        ? demo
          ? '与 AI 小屿模拟同频'
          : '附近双方同频'
        : '仅本人心动，没有对方账号',
    相遇时间: new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' }).format(
      at,
    ),
    时区: Intl.DateTimeFormat().resolvedOptions().timeZone,
    地点:
      typeof place === 'string' && place.trim()
        ? place
            .trim()
            .replace(/[\p{Cc}\p{Cf}]/gu, '')
            .slice(0, 68) || '未知'
        : '未知',
    粗略定位: typeof place === 'string' && place.startsWith('约·'),
    心动分: score,
    阈值: appliedThreshold,
    超出: score - appliedThreshold,
    快照可用: !!hasSnapshot && live,
    已保存: !!saved,
  };
}

const fail = (error) => ({ ok: false, error });
export function liveApi({
  active,
  context,
  profile,
  record,
  readText,
  model,
  flags,
  log = () => {},
}) {
  // No invocation survives a change of session, even for the independent
  // assistant. Bounded IDs deduplicate network retries and parallel calls.
  const seen = new Map();
  async function invoke(name, args, signal) {
    if (!active() || signal?.aborted) return fail('expired');
    if (!args || typeof args !== 'object' || Array.isArray(args)) return fail('invalid_arguments');
    if (name === 'record_encounter') {
      if (
        Object.keys(args).length !== 1 ||
        !Object.hasOwn(args, 'action') ||
        (flags.stageWearable && !['save', 'discard'].includes(args.action)) ||
        !actions.includes(args.action)
      )
        return fail('invalid_arguments');
      return record(args.action, signal);
    }
    if (Object.keys(args).length) return fail('invalid_arguments');
    if (name === 'read_visible_text' && flags.stageWearable && readText) {
      const scene = context();
      if (scene?.route !== 'personal' || !scene.hasSnapshot) return fail('no_snapshot');
      const text = await readText(signal);
      return text ? { ok: true, text } : fail('no_visible_text');
    }
    if (name === 'read_session')
      return {
        ok: true,
        model,
        now: new Date().toISOString(),
        supportsSnapshot: flags.live,
        hasEncounter: !!context(),
      };
    if (name === 'read_encounter') return { ok: true, encounter: encounterData(context(), flags) };
    if (name === 'read_frequency') {
      const data = profile?.();
      if (!data || !['personal', 'public-replay'].includes(data.source)) return fail('unavailable');
      const { portrait, settings } = data;
      return {
        ok: true,
        ...(!flags.stageWearable && { source: data.source }),
        frequencyHz: portrait?.frequencyHz ?? null,
        days: portrait?.days ?? 0,
        threshold: settings?.threshold ?? null,
      };
    }
    return fail('unknown_tool');
  }
  return async ({ id, name, args = {}, signal }) => {
    if (!active() || signal?.aborted) return fail('expired');
    if (
      typeof id !== 'string' ||
      !id ||
      id.length > 256 ||
      typeof name !== 'string' ||
      name.length > 64
    )
      return fail('invalid_call');
    const key = JSON.stringify([name, args]);
    if (key.length > 1024) return fail('invalid_arguments');
    const last = seen.get(id);
    if (last) return last.key === key ? last.result : fail('conflict');
    if (seen.size >= 64) return fail('limit');
    const result = Promise.resolve()
      .then(() => invoke(name, args, signal))
      .catch(() => fail('unavailable'))
      .then((value) => {
        if (!active() || signal?.aborted) return fail('expired');
        log(
          'assistant.tool',
          assistantTools.some((t) => t.name === name) || name === visibleTextTool.name
            ? name
            : 'unknown',
          value.ok === true,
          value.error,
        );
        return value;
      });
    seen.set(id, { key, result });
    return result;
  };
}
