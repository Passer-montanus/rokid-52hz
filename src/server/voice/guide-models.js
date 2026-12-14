// The audio gateway is pinned to the same competition origin as chat.
export const eventChatURL = 'https://api.openai-next.com/v1/chat/completions';
export const eventSpeechURL = 'https://api.openai-next.com/v1/audio/speech';

// Server-only model configuration. Keep vendor keys out of the glasses bundle.
function required(env, name) {
  const value = env[name]?.trim();
  if (!value || /^(replace[-_]|your[-_]|<)/i.test(value))
    throw new Error(`Set ${name} in examples/server/.env.shengwang.`);
  return value;
}

export function guideLanguageModel(env) {
  const llmKey = required(env, 'MINIMAX_LLM_API_KEY');
  const voice = env.OPENER_TTS?.trim();
  if (voice && voice !== 'event') throw new Error('Unsupported OPENER_TTS.');
  const eventSpeech = voice === 'event';
  const url = env.MINIMAX_LLM_URL?.trim() || 'https://api.minimax.cn/v1/chat/completions';
  if (eventSpeech && url !== eventChatURL)
    throw new Error('OPENER_TTS=event requires the exact competition MINIMAX_LLM_URL.');
  let endpoint;
  try {
    endpoint = new URL(url);
  } catch {
    throw new Error('Set MINIMAX_LLM_URL to a valid HTTPS Chat Completions endpoint.');
  }
  if (
    endpoint.protocol !== 'https:' ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error(
      'Set MINIMAX_LLM_URL to an HTTPS endpoint without credentials, query or fragment.',
    );
  const model = env.MINIMAX_LLM_MODEL?.trim() || 'MiniMax-M3';
  return {
    url,
    api_key: llmKey,
    params: { model, ...(model === 'MiniMax-M3' ? { thinking: { type: 'disabled' } } : {}) },
  };
}

export function guideModels(env = process.env) {
  const llm = guideLanguageModel(env);
  const llmKey = llm.api_key;
  const eventSpeech = env.OPENER_TTS?.trim() === 'event';
  const managed = env.AGORA_TTS_PRESET?.trim();
  if (eventSpeech && managed) throw new Error('Clear AGORA_TTS_PRESET for event speech.');
  if (managed && managed !== 'minimax_speech_2_8_turbo')
    throw new Error('Unsupported AGORA_TTS_PRESET.');
  const ttsKey = managed || eventSpeech ? undefined : required(env, 'MINIMAX_TTS_API_KEY');
  if (new URL(llm.url).hostname === 'api.openai-next.com' && ttsKey === llmKey)
    throw new Error('Do not send an event key to native MiniMax TTS.');
  return {
    ...(managed ? { preset: managed } : {}),
    asr: { vendor: 'fengming', language: 'zh-CN' },
    llm,
    tts: eventSpeech
      ? {
          vendor: 'generic_http',
          url: eventSpeechURL,
          headers: { Authorization: 'Bearer ' + llmKey },
          params: {
            model: 'qwen3-tts-flash',
            voice: 'Cherry',
            response_format: 'pcm',
            sample_rate: 24000,
          },
        }
      : {
          vendor: 'minimax',
          params: {
            ...(!managed && {
              key: ttsKey,
              ...(env.MINIMAX_GROUP_ID?.trim() ? { group_id: env.MINIMAX_GROUP_ID.trim() } : {}),
              model: env.MINIMAX_TTS_MODEL?.trim() || 'speech-2.8-turbo',
            }),
            voice_setting: { voice_id: env.MINIMAX_TTS_VOICE_ID?.trim() || 'female-shaonv' },
            audio_setting: { sample_rate: 16000 },
          },
        },
  };
}
