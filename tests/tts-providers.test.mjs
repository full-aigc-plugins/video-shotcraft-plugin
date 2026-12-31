import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildXfyunAuthUrl, listTtsProviders, synthesizeSpeech } from '../src/tts-providers.mjs';

test('listTtsProviders disables providers when env vars are missing and never exposes secret values', () => {
  const providers = listTtsProviders({ DASHSCOPE_API_KEY: 'sk-super-secret-value' });
  assert.equal(providers.length, 5);
  const bailian = providers.find((p) => p.id === 'bailian');
  const mimo = providers.find((p) => p.id === 'mimo');
  assert.equal(bailian.enabled, true);
  assert.equal(mimo.enabled, false);
  assert.deepEqual(mimo.missingEnv, ['MIMO_API_KEY']);
  assert.doesNotMatch(JSON.stringify(providers), /sk-super-secret-value/);
});

test('synthesizeSpeech fails fast with export instructions when env var is missing', async () => {
  await assert.rejects(
    () => synthesizeSpeech({ provider: 'minimax', text: 'hello', outPath: '/tmp/out.wav', env: {} }),
    /export MINIMAX_API_KEY/,
  );
  await assert.rejects(
    () => synthesizeSpeech({ provider: 'xfyun', text: 'hello', outPath: '/tmp/out.wav', env: { XFYUN_APPID: '123' } }),
    /missing env: XFYUN_API_KEY, XFYUN_API_SECRET/,
  );
});

test('synthesizeSpeech works offline with mocked fetch for bailian, mimo, minimax, and qianfan', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shotcraft-tts-'));
  try {
    // Bailian
    const bailianRes = await synthesizeSpeech({
      provider: 'bailian',
      text: '测试百炼',
      outPath: join(dir, 'bailian.wav'),
      env: { DASHSCOPE_API_KEY: 'sk-test' },
      fetchImpl: async (url) => {
        if (String(url).includes('dashscope')) {
          return new Response(JSON.stringify({ output: { audio: { url: 'https://mock.local/audio.wav' } } }), { status: 200 });
        }
        return new Response(Buffer.from('RIFF_BAILIAN'), { status: 200 });
      },
    });
    assert.equal(readFileSync(bailianRes.outPath, 'utf8'), 'RIFF_BAILIAN');

    // MiMo
    const mimoRes = await synthesizeSpeech({
      provider: 'mimo',
      text: '测试MiMo',
      outPath: join(dir, 'mimo.wav'),
      env: { MIMO_API_KEY: 'mk-test' },
      fetchImpl: async () => new Response(JSON.stringify({
        choices: [{ message: { audio: { data: Buffer.from('RIFF_MIMO').toString('base64') } } }],
      }), { status: 200 }),
    });
    assert.equal(readFileSync(mimoRes.outPath, 'utf8'), 'RIFF_MIMO');

    // MiniMax
    const mmRes = await synthesizeSpeech({
      provider: 'minimax',
      text: '测试MiniMax',
      outPath: join(dir, 'minimax.wav'),
      env: { MINIMAX_API_KEY: 'mm-test' },
      fetchImpl: async () => new Response(JSON.stringify({
        data: { audio: Buffer.from('RIFF_MINIMAX').toString('hex') },
      }), { status: 200 }),
    });
    assert.equal(readFileSync(mmRes.outPath, 'utf8'), 'RIFF_MINIMAX');

    // Qianfan
    const qfRes = await synthesizeSpeech({
      provider: 'qianfan',
      text: '测试千帆',
      outPath: join(dir, 'qianfan.wav'),
      env: { QIANFAN_API_KEY: 'qf-test' },
      fetchImpl: async () => new Response(Buffer.from('RIFF_QIANFAN'), { status: 200 }),
    });
    assert.equal(readFileSync(qfRes.outPath, 'utf8'), 'RIFF_QIANFAN');

    // Xfyun auth URL builder
    const wsUrl = buildXfyunAuthUrl({ apiKey: 'k', apiSecret: 's', date: 'Thu, 31 Dec 2026 00:00:00 GMT' });
    assert.match(wsUrl, /^wss:\/\/tts-api\.xfyun\.cn\/v2\/tts\?authorization=/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
