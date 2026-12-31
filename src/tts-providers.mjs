import { createHmac } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const TTS_PROVIDERS = {
  bailian: {
    id: 'bailian',
    name: '阿里云百炼 (Qwen-TTS)',
    requiredEnv: ['DASHSCOPE_API_KEY'],
    defaultModel: 'qwen3-tts-flash',
    defaultVoice: 'Cherry',
    docsUrl: 'https://docs.bailian.console.aliyun.com/zh/model-studio/qwen-tts-api',
    setupHint: 'export DASHSCOPE_API_KEY="sk-..."',
  },
  mimo: {
    id: 'mimo',
    name: '小米 MiMo-TTS (OpenAI 兼容)',
    requiredEnv: ['MIMO_API_KEY'],
    defaultModel: 'mimo-v2.5-tts',
    defaultVoice: 'mimo_default',
    docsUrl: 'https://mimo.mi.com/docs/zh-CN/api/audio/tts-post',
    setupHint: 'export MIMO_API_KEY="..."',
  },
  minimax: {
    id: 'minimax',
    name: 'MiniMax 语音合成 (T2A v2)',
    requiredEnv: ['MINIMAX_API_KEY'],
    optionalEnv: ['MINIMAX_GROUP_ID'],
    defaultModel: 'speech-02-hd',
    defaultVoice: 'male-qn-qingse',
    docsUrl: 'https://platform.minimax.cn/docs/guides/speech-t2a-websocket',
    setupHint: 'export MINIMAX_API_KEY="..."',
  },
  xfyun: {
    id: 'xfyun',
    name: '讯飞语音合成 (WebAPI)',
    requiredEnv: ['XFYUN_APPID', 'XFYUN_API_KEY', 'XFYUN_API_SECRET'],
    defaultModel: 'x4_lingxiaoxuan_oral',
    defaultVoice: 'xiaoyan',
    docsUrl: 'https://www.xfyun.cn/doc/tts/online_tts/API.html',
    setupHint: 'export XFYUN_APPID="..." XFYUN_API_KEY="..." XFYUN_API_SECRET="..."',
  },
  qianfan: {
    id: 'qianfan',
    name: '百度千帆语音合成',
    requiredEnv: ['QIANFAN_API_KEY'],
    defaultModel: 'qianfan-tts',
    defaultVoice: 'default',
    docsUrl: 'https://cloud.baidu.com/doc/qianfan-docs/s/sm8pqtkt3',
    setupHint: 'export QIANFAN_API_KEY="bce-v3/..."',
  },
};

export function listTtsProviders(env = process.env) {
  return Object.values(TTS_PROVIDERS).map((p) => {
    const missingEnv = p.requiredEnv.filter((k) => !String(env[k] ?? '').trim());
    return {
      id: p.id,
      name: p.name,
      enabled: missingEnv.length === 0,
      requiredEnv: p.requiredEnv,
      missingEnv,
      defaultModel: p.defaultModel,
      defaultVoice: p.defaultVoice,
      setupHint: p.setupHint,
      docsUrl: p.docsUrl,
    };
  });
}

function assertProviderEnv(providerId, env = process.env) {
  const provider = TTS_PROVIDERS[providerId];
  if (!provider) {
    throw new Error(`unknown tts provider "${providerId}"; supported: ${Object.keys(TTS_PROVIDERS).join(', ')}`);
  }
  const missing = provider.requiredEnv.filter((k) => !String(env[k] ?? '').trim());
  if (missing.length) {
    throw new Error(`TTS provider "${providerId}" is disabled (missing env: ${missing.join(', ')}). Configure with:\n  ${provider.setupHint}`);
  }
  return provider;
}

export function buildXfyunAuthUrl({ apiKey, apiSecret, host = 'tts-api.xfyun.cn', path = '/v2/tts', date = new Date().toUTCString() }) {
  const signatureOrigin = `host: ${host}\ndate: ${date}\nGET ${path} HTTP/1.1`;
  const signature = createHmac('sha256', apiSecret).update(signatureOrigin).digest('base64');
  const authorizationOrigin = `api_key="${apiKey}", algorithm="hmac-sha256", headers="host date request-line", signature="${signature}"`;
  const authorization = Buffer.from(authorizationOrigin).toString('base64');
  const params = new URLSearchParams({ authorization, date, host });
  return `wss://${host}${path}?${params.toString()}`;
}

async function synthesizeXfyun({ text, voice, appId, apiKey, apiSecret }) {
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Error('xfyun WebSocket TTS requires Node >= 22 with global WebSocket');
  }
  const url = buildXfyunAuthUrl({ apiKey, apiSecret });
  return new Promise((resolve, reject) => {
    const chunks = [];
    const ws = new globalThis.WebSocket(url);
    ws.onopen = () => {
      ws.send(JSON.stringify({
        common: { app_id: appId },
        business: { aue: 'lame', sfl: 1, auf: 'audio/L16;rate=16000', vcn: voice, tte: 'utf8' },
        data: { status: 2, text: Buffer.from(text, 'utf8').toString('base64') },
      }));
    };
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        if (msg.code !== 0) {
          ws.close();
          reject(new Error(`xfyun TTS error ${msg.code}: ${msg.message}`));
          return;
        }
        if (msg.data?.audio) chunks.push(Buffer.from(msg.data.audio, 'base64'));
        if (msg.data?.status === 2) {
          ws.close();
          resolve(Buffer.concat(chunks));
        }
      } catch (err) {
        ws.close();
        reject(err);
      }
    };
    ws.onerror = () => reject(new Error('xfyun WebSocket connection failed'));
  });
}

export async function synthesizeSpeech({
  provider: providerId,
  text,
  outPath,
  voice,
  model,
  env = process.env,
  fetchImpl = globalThis.fetch,
}) {
  if (!String(text ?? '').trim()) throw new Error('tts text is required');
  if (!String(outPath ?? '').trim()) throw new Error('tts outPath is required');
  const provider = assertProviderEnv(providerId, env);
  const chosenVoice = voice || provider.defaultVoice;
  const chosenModel = model || provider.defaultModel;
  let audioBuffer;

  if (providerId === 'bailian') {
    const res = await fetchImpl('https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.DASHSCOPE_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: chosenModel, input: { text, voice: chosenVoice }, parameters: { language_type: 'Chinese' } }),
    });
    if (!res.ok) throw new Error(`bailian TTS HTTP ${res.status}: ${await res.text()}`);
    const data = await res.json();
    const audioUrl = data?.output?.audio?.url;
    if (!audioUrl) throw new Error('bailian TTS response missing output.audio.url');
    const dl = await fetchImpl(audioUrl);
    if (!dl.ok) throw new Error(`bailian audio download HTTP ${dl.status}`);
    audioBuffer = Buffer.from(await dl.arrayBuffer());
  } else if (providerId === 'mimo') {
    const res = await fetchImpl('https://api.xiaomimimo.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.MIMO_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: chosenModel,
        messages: [
          { role: 'user', content: '清晰、自然、有科技发布会质感的中文旁白。' },
          { role: 'assistant', content: text },
        ],
        audio: { format: 'wav', voice: chosenVoice },
      }),
    });
    if (!res.ok) throw new Error(`mimo TTS HTTP ${res.status}: ${await res.text()}`);
    const data = await res.json();
    const b64 = data?.choices?.[0]?.message?.audio?.data;
    if (!b64) throw new Error('mimo TTS response missing audio.data');
    audioBuffer = Buffer.from(b64, 'base64');
  } else if (providerId === 'minimax') {
    const groupSuffix = env.MINIMAX_GROUP_ID ? `?GroupId=${encodeURIComponent(env.MINIMAX_GROUP_ID)}` : '';
    const res = await fetchImpl(`https://api.minimaxi.com/v1/t2a_v2${groupSuffix}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.MINIMAX_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: chosenModel,
        text,
        stream: false,
        voice_setting: { voice_id: chosenVoice, speed: 1, vol: 1, pitch: 0 },
        audio_setting: { sample_rate: 48000, format: 'wav', channel: 1 },
      }),
    });
    if (!res.ok) throw new Error(`minimax TTS HTTP ${res.status}: ${await res.text()}`);
    const data = await res.json();
    const hex = data?.data?.audio;
    if (!hex) throw new Error(`minimax TTS error: ${JSON.stringify(data?.base_resp ?? data)}`);
    audioBuffer = Buffer.from(hex, 'hex');
  } else if (providerId === 'qianfan') {
    const res = await fetchImpl('https://qianfan.baidubce.com/v2/audio/speech', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.QIANFAN_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: chosenModel, input: text, voice: chosenVoice, response_format: 'wav' }),
    });
    if (!res.ok) throw new Error(`qianfan TTS HTTP ${res.status}: ${await res.text()}`);
    audioBuffer = Buffer.from(await res.arrayBuffer());
  } else if (providerId === 'xfyun') {
    audioBuffer = await synthesizeXfyun({
      text,
      voice: chosenVoice,
      appId: env.XFYUN_APPID,
      apiKey: env.XFYUN_API_KEY,
      apiSecret: env.XFYUN_API_SECRET,
    });
  }

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, audioBuffer);
  return { provider: providerId, model: chosenModel, voice: chosenVoice, outPath, bytes: audioBuffer.length };
}
