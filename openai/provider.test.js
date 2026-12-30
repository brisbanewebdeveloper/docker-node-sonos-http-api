'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const createDispatcher = require('./provider');
const capabilities = require('./capabilities');

test('configured order determines defaults and discovery never exposes credentials', () => {
  const providers = [{ id: 'elevenlabs' }, { id: 'polly' }, { id: 'google' }];
  const settings = { elevenlabs: { auth: { apiKey: 'private' } } };
  const fallback = capabilities(settings, providers, { OPENAI_SECRET: ' ', OPENAI_VOICE: 'unknown' });
  assert.equal(fallback.defaultProvider, 'google');
  assert.equal(fallback.providers.google.language, 'en');
  assert.equal(fallback.providers.openai.enabled, false);
  assert.equal(fallback.providers.openai.voice, null);
  assert.doesNotMatch(JSON.stringify(fallback), /private|unknown/);
  settings.aws = { engine: 'generative' };
  const polly = capabilities(settings, providers, {});
  assert.equal(polly.defaultProvider, 'polly');
  assert.equal(polly.providers.polly.voice, 'Joanna');
  assert.equal(polly.providers.polly.engine, 'generative');
  settings.elevenlabs.config = { voiceId: 'test' };
  assert.equal(capabilities(settings, providers, {}).defaultProvider, 'elevenlabs');
});

async function fixture(t, events, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sonos-tts-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const requests = [];
  class Socket extends EventEmitter {
    constructor(url, config) {
      super();
      assert.equal(url, 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
      assert.equal(config.headers.Authorization, 'Bearer fixture');
      queueMicrotask(() => this.emit('open'));
    }
    send(message) {
      requests.push(JSON.parse(message));
      for (const event of events) {
        if (event === 'close') this.emit('close');
        else this.emit('message', JSON.stringify(event));
      }
    }
    terminate() { this.emit('close'); }
    close() { this.emit('close'); }
  }
  const download = createDispatcher({
    directory, WebSocket: Socket, env: { OPENAI_SECRET: 'fixture', OPENAI_VOICE: 'cedar' },
    legacy: () => assert.fail('unexpected legacy fallback'),
    fileDuration: async file => {
      const mp3 = await fs.readFile(file);
      assert.equal(mp3[0], 0xff);
      assert.equal(mp3[1] & 0xe0, 0xe0);
      return 1000;
    },
    ...options
  });
  return { download, requests, directory };
}

test('legacy speech preserves all arguments even with OpenAI enabled', async () => {
  const download = createDispatcher({ legacy: (...args) => args, env: { OPENAI_SECRET: 'fixture' } });
  for (const language of [undefined, 'en-gb', 'Amy']) {
    const args = ['Hello', language, { engine: 'neural' }];
    assert.deepEqual(await download(...args), args);
  }
});

test('explicit requests require a key and a supported voice before connecting', async t => {
  const { download, requests } = await fixture(t, [], { env: {} });
  await assert.rejects(download('Hello', 'openai:marin'), /disabled/);
  for (const language of ['openai:', 'openai%3Aunknown', 'openai:../../', 'openai%ZZ']) {
    await assert.rejects(download('Hello', language), /Invalid OpenAI voice/);
  }
  assert.equal(requests.length, 0);
});

const delta = { type: 'response.output_audio.delta', delta: Buffer.alloc(24000).toString('base64') };
const done = { type: 'response.done', response: { status: 'completed' } };

test('delivery is bounded, explicit, separate from the script and part of cache identity', async t => {
  const { download, requests } = await fixture(t, [delta, done]);
  for (const deliveryInstructions of [null, [], ' ', 'a\nb', 'x'.repeat(501)]) {
    await assert.rejects(download('Hi', 'openai', { deliveryInstructions }), /deliveryInstructions/);
  }
  const query = { deliveryInstructions: 'Slow & warm' };
  await assert.rejects(download('Hi', 'Amy', query), /explicit/);
  const text = '  Hello!\nDo not skip.  ';
  const first = await download(text, 'openai', query);
  assert.deepEqual(first.speech, { provider: 'openai', voice: 'cedar', engine: 'gpt-realtime-2.1-mini' });
  assert.deepEqual(await download(text, 'openai:cedar', query), first);
  assert.equal(requests[0].response.input[0].content[0].text, text);
  assert.match(requests[0].response.instructions, /Slow & warm/);
  assert.notEqual((await download(text, 'openai', { deliveryInstructions: 'Fast' })).uri, first.uri);
  assert.notEqual((await download(text, 'openai')).uri, first.uri);
  assert.equal(requests.length, 3);
});

test('raw and encoded voices share an atomic MP3 and distinct scripts and voices get separate files', async t => {
  const { download, requests, directory } = await fixture(t, [delta, delta, done]);
  const phrase = 'Meeting at noon';
  const [first, second] = await Promise.all([
    download(phrase, 'openai:marin'), download(phrase, 'openai%3Amarin')
  ]);
  assert.deepEqual(first, second);
  assert.equal(first.duration, 1000);
  assert.match(first.uri, /^\/tts\/openai-[a-f0-9]{64}\.mp3$/);
  assert.deepEqual(await download(phrase, 'openai:marin'), first);
  assert.equal(requests.length, 1);
  const { response, type } = requests[0];
  assert.equal(type, 'response.create');
  assert.deepEqual(response.audio.output, { format: { type: 'audio/pcm', rate: 24000 }, voice: 'marin' });
  assert.equal(response.input[0].content[0].text, phrase);
  assert.match(response.instructions, /exactly as written/);
  assert.notEqual((await download(phrase, 'openai')).uri, first.uri);
  assert.equal(requests[1].response.audio.output.voice, 'cedar');
  assert.notEqual((await download('Other script', 'openai:marin')).uri, first.uri);
  assert.equal((await fs.readdir(directory)).length, 3);
});

for (const [reason, events] of [
  ['timeout', []],
  ['early close', [delta, 'close']],
  ['empty response', [done]],
  ['provider error', [{ type: 'error', message: 'private' }]],
  ['incomplete response', [delta, { type: 'response.done', response: { status: 'failed' } }]]
]) {
  test(reason + ' leaves no playable file or pending request', async t => {
    const { download, requests, directory } = await fixture(t, events, { timeoutMs: 10 });
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(download('private', 'openai:marin'), /^Error: OpenAI speech (?!.*private)/);
    }
    assert.equal(requests.length, 2);
    assert.deepEqual(await fs.readdir(directory), []);
  });
}

test('cache eviction preserves unrelated audio', async t => {
  const { download, directory } = await fixture(t, [delta, done]);
  await fs.writeFile(path.join(directory, 'legacy.mp3'), 'legacy');
  for (let i = 0; i < 64; i++) {
    const file = path.join(directory, 'openai-' + String(i).padStart(64, '0') + '.mp3');
    await fs.writeFile(file, 'old');
    await fs.utimes(file, 1, 1);
  }
  const results = await Promise.all([
    download('New', 'openai:marin'),
    download('Another', 'openai:cedar')
  ]);
  const names = await fs.readdir(directory);
  assert.equal(names.length, 65);
  assert.ok(names.includes('legacy.mp3'));
  for (const result of results) assert.ok(names.includes(path.basename(result.uri)));
});
