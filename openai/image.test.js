'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const install = require('./install');

test('image overlay discovers runtime settings and returns fresh and cached synthesis on all routes', async t => {
  let source = path.join(__dirname, '../node-sonos');
  if (!fs.existsSync(path.join(source, 'lib/sonos-http-api.js'))) {
    // Linked worktrees can reuse the primary checkout's initialized submodule.
    const git = (...args) => require('node:child_process').execFileSync('git', args, {
      cwd: __dirname, encoding: 'utf8'
    }).trim();
    source = path.resolve(__dirname, git('rev-parse', '--git-common-dir'), '../node-sonos');
    assert.equal(git('-C', source, 'rev-parse', 'HEAD'), git('rev-parse', 'HEAD:node-sonos'));
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sonos-image-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function write(file, content) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  for (const file of ['lib/sonos-http-api.js', 'lib/helpers/require-dir.js',
    'lib/actions/say.js', 'lib/actions/sayall.js', 'lib/actions/saypreset.js']) {
    write(file, fs.readFileSync(path.join(source, file)));
  }
  fs.cpSync(path.join(source, 'lib/tts-providers'), path.join(root, 'lib/tts-providers'), { recursive: true });
  write('lib/helpers/legacy-download-tts.js', fs.readFileSync(path.join(source, 'lib/helpers/try-download-tts.js')));
  write('lib/helpers/try-download-tts.js', fs.readFileSync(path.join(__dirname, 'try-download-tts.js')));
  for (const file of ['provider.js', 'capabilities.js']) {
    write('openai/' + file, fs.readFileSync(path.join(__dirname, file)));
  }
  install(root);
  for (const action of ['clip', 'clipall', 'clippreset']) {
    const file = 'lib/actions/' + action + '.js';
    write(file, fs.readFileSync(path.join(source, file)));
  }
  write('lib/helpers/announcement-manager.js', fs.readFileSync(path.join(__dirname, '../announcements/manager.js')));
  write('lib/actions/stopannouncement.js', fs.readFileSync(path.join(__dirname, '../announcements/stop.js')));
  require('../announcements/install')(root);

  // Replace only external services, playback, and local configuration.
  write('settings.js', "module.exports = { webroot: __dirname, aws: { name: 'AmyNeural', credentials: { key: 'private' } } };");
  fs.mkdirSync(path.join(root, 'tts'));
  write('lib/presets-loader.js', 'module.exports = { Dinner: {} };');
  write('lib/helpers/file-duration.js', 'module.exports = async () => 1000;');
  write('lib/helpers/http-event-server.js', 'module.exports = class {};');
  for (const name of ['all-player', 'preset']) {
    write('lib/helpers/' + name + '-announcement.js', 'module.exports = async () => {};');
  }
  write('node_modules/sonos-discovery/lib/helpers/require-dir.js', "module.exports = require('../../../../lib/helpers/require-dir');");
  write('node_modules/sonos-discovery/lib/helpers/logger.js', 'module.exports = { info() {}, error() {} };');
  write('node_modules/sonos-discovery/lib/helpers/request.js', '');
  write('node_modules/html-entities/index.js', '');
  write('node_modules/elevenlabs-node/index.js', '');
  write('openai/node_modules/ws/index.js', `
    module.exports = class Socket extends require('node:events').EventEmitter {
      static requests = [];
      constructor() { super(); queueMicrotask(() => this.emit('open')); }
      send(message) {
        Socket.requests.push(JSON.parse(message).response);
        this.emit('message', JSON.stringify({
          type: 'response.output_audio.delta', delta: Buffer.alloc(24000).toString('base64')
        }));
        this.emit('message', JSON.stringify({ type: 'response.done', response: { status: 'completed' } }));
      }
      close() {}
    };`);
  // The Node test runner isolates this fixture in its own process.
  process.env.OPENAI_SECRET = 'private';
  process.env.OPENAI_VOICE = 'marin';
  write('node_modules/aws-sdk/index.js', `
    exports.calls = [];
    exports.Polly = class {
      synthesizeSpeech(params) {
        exports.calls.push(params);
        return { promise: async () => ({ AudioStream: 'audio' }) };
      }
    };`);
  const HttpAPI = require(path.join(root, 'lib/sonos-http-api'));
  const settings = require(path.join(root, 'settings'));
  const player = Object.assign(new (require('node:events').EventEmitter)(), { system: {} });
  write('lib/helpers/is-radio-or-line-in.js', fs.readFileSync(path.join(source, 'lib/helpers/is-radio-or-line-in.js')));
  Object.assign(player, {
    uuid: 'a', coordinator: player, roomName: 'Room', avTransportUri: 'music',
    state: { volume: 19, playbackState: 'PLAYING', playMode: { repeat: false } },
    async stop() { commands.push('stop'); }
  });
  const commands = [];
  player.system.zones = [{ coordinator: player, members: [player] }];
  player.system.localEndpoint = 'localhost';
  player.system.applyPreset = async preset => {
    player.avTransportUri = preset.uri;
    commands.push(preset.uri);
    setImmediate(() => player.emit('transport-state', { playbackState: 'STOPPED' }));
  };
  const api = new HttpAPI({
    on() {}, zones: [], getPlayer: name => name === 'Room' ? player : null, getAnyPlayer: () => player
  }, settings);
  function request(url) {
    return new Promise(resolve => {
      api.requestHandler({ url, socket: {} }, {
        setHeader() {}, write(data) { resolve(JSON.parse(data)); }, end() {}
      });
    });
  }
  const capabilities = await request('/sonos-capabilities');
  assert.equal(capabilities.defaultProvider, 'polly');
  assert.deepEqual(capabilities.providers.polly, { enabled: true, engine: 'neural', voice: 'Amy', voices: [] });
  assert.ok(capabilities.providers.microsoft.voices.includes('ZiraRUS'));
  assert.doesNotMatch(JSON.stringify(capabilities), /private|credentials/);
  api.discovery.zones.push({});
  assert.deepEqual(await request('/stopannouncement/all'), { status: 'success', cancelled: 0 });
  api.registerAction('other', (player, values) => values);
  assert.deepEqual(await request('/other/value?x=1'), ['value?x=1']);
  const calls = require(path.join(root, 'node_modules/aws-sdk')).calls;
  for (const url of ['/Room/say/Hi', '/sayall/Hi/AmyNeural/35', '/saypreset/Dinner/Hi/AmyNeural']) {
    assert.deepEqual(await request(url), {
      status: 'success', speech: { provider: 'polly', voice: 'Amy', engine: 'neural' }
    });
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].VoiceId, 'Amy');
  assert.equal(calls[0].Engine, 'neural');
  assert.match((await request('/sayall/Hi/Amy?deliveryInstructions=slow')).error, /explicit/);
  assert.match((await request('/sayall/Hi/openai%3Amarin?deliveryInstructions=slow&deliveryInstructions=fast')).error, /Invalid delivery/);
  for (const url of ['/Room/say/Hi/openai%3Amarin/35', '/sayall/Hi/openai', '/saypreset/Dinner/Hi/openai']) {
    assert.deepEqual(await request(url + '?deliveryInstructions=slow+%26+warm'), {
      status: 'success', speech: { provider: 'openai', voice: 'marin', engine: 'gpt-realtime-2.1-mini' }
    });
  }
  const { requests } = require(path.join(root, 'openai/node_modules/ws'));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].input[0].content[0].text, 'Hi');
  assert.match(requests[0].instructions, /slow & warm/);
  assert.equal(calls.length, 1);
  commands.length = 0;
  const clip = request('/Room/clip/bell.mp3');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await request('/stopannouncement/room/Room'), { status: 'success', cancelled: 1 });
  await clip;
  assert.match(commands[0], /\/clips\/bell\.mp3$/);
  assert.deepEqual(commands.slice(1), ['stop', 'music']);
});
