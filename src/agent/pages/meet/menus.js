import { choices, prefNames, genders, impactStyles, impactNames, chargeRule } from './model.js';

// Stable intent keys keep permissions, displayed order and current focus separate.
function item(id, label, icon, detail = '') {
  return { id, label, icon, detail };
}
const genderLabels = ['暂不填写', '男', '女', '其他'];
const ask = item('ask', '问问鲸遇', 'ask', '轻点开麦');
const modelNames = { 'gemini-live': 'Gemini Live', minimax: 'MiniMax' };
export function modelLabel(models) {
  if (!models) return '轻点查看';
  return modelNames[models.selected] || (models.available.length ? '尚未选择' : '暂无可用模型');
}

export function menuRows(phase, state = {}) {
  const settings = state.settings;
  switch (phase) {
    case 'choose':
    case 'options':
      return [
        ask,
        item('find', phase === 'choose' ? '寻找同频' : '重新寻找', 'tide', '附近优先'),
        ...(phase === 'choose' &&
        state.real &&
        state.replay &&
        !state.wearable &&
        state.demoPeer === 'ai'
          ? [item('demo', '遇见小屿', 'heart', 'AI 小屿')]
          : []),
      ];
    case 'settings':
      return [
        item('profile', '我的资料', 'id', settings.userId),
        item('heart', '心动设置', 'sliders', settings.threshold + ' 分'),
        item('voiceModel', '语音模型', 'voice', state.modelLabel || '暂不可用'),
        item('probe', '网络自检', 'link'),
      ];
    case 'profile':
      return [
        item('id', '鲸名', 'id', settings.userId),
        item(
          'gender',
          '我的性别',
          'gear',
          genderLabels[genders.indexOf(settings.gender)] || '暂不填写',
        ),
        item(
          'preference',
          '心动偏好',
          'heart',
          prefNames[choices.indexOf(settings.preference)] || '未设置',
        ),
      ];
    case 'voiceModel':
      return state.models.available.map((id) =>
        item(
          id,
          modelNames[id],
          id === state.models.selected ? 'check' : 'voice',
          state.wearable
            ? id === 'gemini-live'
              ? '语音 · 读字 · 看快照'
              : '语音 · 读字'
            : id === 'gemini-live'
              ? '语音 · 按指令看快照'
              : '声网 RTC · 仅语音',
        ),
      );
    case 'gender':
      return genders.map((value, i) =>
        item('gender', genderLabels[i], 'id', value === settings.gender ? '已选' : ''),
      );
    case 'heartSettings':
      return [
        item('threshold', '心动阈值', 'sliders', settings.threshold + ' 分'),
        item(
          'impact',
          '心动动效',
          'heart',
          impactNames[impactStyles.indexOf(settings.impactStyle)],
        ),
        item('charge', '心动节奏', 'tide', chargeRule(settings.chargeLevel).name),
      ];
    case 'interact':
      if (state.role === 'peer') return null;
      return state.canContact === true
        ? [item('letter', '写一封信', 'send'), item('invite', '邀请语聊', 'voice'), ask]
        : [ask];
    case 'personal':
      return [
        ask,
        state.saved
          ? item('details', '查看记录', 'check')
          : item('save', '记录此刻', 'sun', '含本次照片'),
      ];
    case 'feedback':
      return [
        item('like', '确实心动', 'heart', state.feedback === 'like' ? '已标注' : ''),
        item('dislike', '这次是误触', 'sliders', state.feedback === 'dislike' ? '已标注' : ''),
      ];
    default:
      return null;
  }
}
