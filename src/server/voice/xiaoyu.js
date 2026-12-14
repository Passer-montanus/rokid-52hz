// Only the explicitly selected demonstration peer can call this adapter.
// It has no assistant commands, private profile, sender token or camera access.
import { validBody, validId } from '../encounter-wire.mjs';
import { postJson } from '../jingyu-json.mjs';
import { guideLanguageModel } from './guide-models.js';
import { createGeminiLive } from './gemini-live.js';
import { connectGrantedRoom } from './live-rtc.js';

import { modelRequest } from './model-request.js';
import { createMiniMaxLive } from './minimax-live.js';
import { liveText } from './live-text.js';

const role = JSON.stringify({
  名称: 'AI 小屿',
  场景: '鲸遇同频演示，AI 对端',
  可见信息: '仅当前对话，没有本人档案、现实位置、图像或操作权限',
});
const letter = {
  name: 'submit_reply',
  description: '将回信发送给对方，单封信最多 200 个字符。',
  parameters: {
    type: 'object',
    properties: { text: { type: 'string', description: '回信正文' } },
    required: ['text'],
  },
};
export function createPeerReply(env, fetcher = globalThis.fetch, connect) {
  return async (messages, signal, selected) => {
    if (!Array.isArray(messages) || messages.at(-1)?.role !== 'sender')
      throw Error('missing_letter');
    const lines = messages.slice(-8).map(({ role, text }) => {
      if (!validBody(text) || !['sender', 'peer'].includes(role)) throw Error('invalid_letter');
      return { role: role === 'sender' ? 'user' : 'assistant', content: text };
    });
    if (lines[0].role === 'assistant') lines.shift();
    let content;
    if (selected === 'gemini-live') {
      const data = await liveText(env, {
        signal,
        connect,
        tool: letter,
        turns: [
          {
            role: 'user',
            parts: [
              {
                text: JSON.stringify({
                  对端: JSON.parse(role),
                  通信记录: lines,
                  操作: '用 submit_reply 回复最新来信',
                }),
              },
            ],
          },
        ],
      });
      if (Object.keys(data).length === 1) content = data.text;
    } else if (selected === 'minimax') {
      const llm = guideLanguageModel(env);
      const data = await postJson(
        modelRequest(fetcher),
        llm.url,
        llm.api_key,
        {
          model: llm.params.model,
          stream: false,
          messages: [{ role: 'system', content: role + '\n信件正文容量为 200 个字符。' }, ...lines],
        },
        signal,
        65536,
      );
      const choice = data?.choices?.[0];
      if (choice?.finish_reason === 'stop' && !choice?.message?.tool_calls)
        content = choice?.message?.content;
    }
    const text = typeof content === 'string' ? content.trim().replace(/[\r\n]+/gu, ' ') : null;
    if (!validBody(text) || /<\/?think>|https?:\/\//iu.test(text)) throw Error('reply_unavailable');
    return text;
  };
}

function audible(value) {
  if (!value) return false;
  const b = Buffer.from(value, 'base64');
  try {
    if (!b.length || b.length % 2) return false;
    let sum = 0;
    for (let i = 0; i < b.length; i += 2) sum += b.readInt16LE(i) ** 2;
    return Math.sqrt((2 * sum) / b.length) > 32768 * 10 ** (-48 / 20);
  } finally {
    b.fill(0);
  }
}

export function createPeerVoice(
  env,
  { join = connectGrantedRoom, connectModel, fetcher, log } = {},
) {
  const { GEMINI_API_KEY, GEMINI_LIVE_MODEL, CAPTION_CHROME_PATH } = env;
  const expected = env.AGORA_RTC_APP_ID ?? env.AGORA_APP_ID;
  return async ({ grant, signal, onFailure, update, selected }) => {
    signal.throwIfAborted();
    const { mode, appId, channel, uid: botUid, token } = grant ?? {};
    if (
      mode !== 'agora' ||
      !expected ||
      appId !== expected ||
      typeof token !== 'string' ||
      !token ||
      !channel?.startsWith('jy-') ||
      !validId(channel.slice(3)) ||
      !botUid?.startsWith('agent-') ||
      !validId(botUid.slice(6))
    )
      throw Error('invalid_peer_media');
    const uid = 'aiui-' + botUid.slice(6);
    let incoming = false,
      outgoing = false,
      closed = false;
    const active = () => !signal.aborted && !closed;
    const fail = () => {
      if (active()) onFailure();
    };
    if (!['gemini-live', 'minimax'].includes(selected)) throw Error('peer_model_unavailable');
    const gemini = selected === 'gemini-live';
    const bridge = (gemini ? createGeminiLive : createMiniMaxLive)({
      env: gemini
        ? { GEMINI_API_KEY, GEMINI_LIVE_MODEL, CAPTION_CHROME_PATH }
        : {
            OPENER_TTS: env.OPENER_TTS,
            MINIMAX_LLM_URL: env.MINIMAX_LLM_URL,
            MINIMAX_LLM_API_KEY: env.MINIMAX_LLM_API_KEY,
            MINIMAX_LLM_MODEL: env.MINIMAX_LLM_MODEL,
            CAPTION_CHROME_PATH,
          },
      connectModel,
      fetcher,
      log,
      companion: {
        instruction: JSON.stringify({
          ...JSON.parse(role),
          交互: '眼镜实时语音通话，回答将直接播放',
        }),
        welcome: '双方已同意并加入语音通话，请打个招呼。',
        hasSpeech: () => incoming,
      },
      connectRoom: async (options) => {
        const room = await join({
          appId,
          channel,
          uid,
          botUid,
          token,
          executablePath: CAPTION_CHROME_PATH || undefined,
          signal: options.signal,
          onFailure: options.onFailure,
          onJoined: options.onJoined,
          onInput(value) {
            if (!active()) return;
            if (!incoming && audible(value)) update({ incoming: (incoming = true) });
            options.onInput(value);
          },
        });
        return {
          close: () => room.close(),
          async play(value) {
            if (!active()) return;
            await room.play(value);
            if (active() && !outgoing && audible(value)) update({ outgoing: (outgoing = true) });
          },
        };
      },
    });
    const subscription = bridge.subscribe(
      { channel, userId: uid, agentUserId: botUid },
      {
        onState() {},
        onUpdate(history) {
          if (active())
            update({
              captions: history.slice(-8).map(({ role, text }) => ({
                role: role === 'user' ? 'sender' : 'peer',
                text: text.slice(0, 360),
              })),
            });
        },
      },
    );
    let closing;
    function close() {
      closed = true;
      signal.removeEventListener('abort', close);
      return (closing ??= subscription.close().catch(() => {}));
    }
    signal.addEventListener('abort', close, { once: true });
    try {
      await subscription.ready;
      signal.throwIfAborted();
      const agent = bridge.createAgent({
        channel,
        uid,
        botUid,
        active,
        onFailure: fail,
        maxDurationSeconds: 90,
      });
      await agent.start();
      signal.throwIfAborted();
      return { close };
    } catch {
      await close();
      throw Error('peer_voice_unavailable');
    }
  };
}
