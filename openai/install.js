'use strict';

// Apply only to the image copy of the pinned API. Fail the build on upstream drift.
const fs = require('node:fs');
const path = require('node:path');

function install(root) {
  function edit(file, pattern, replacement, count = 1) {
    const target = path.join(root, 'lib', file + '.js');
    const source = fs.readFileSync(target, 'utf8');
    if (source.match(pattern)?.length !== count) throw new Error('Unexpected Sonos source in ' + file);
    fs.writeFileSync(target, source.replace(pattern, replacement));
  }

  edit('sonos-http-api', /    if \(discovery.zones.length === 0\)/g,
    `    if (req.url === '/sonos-capabilities') {
      const capabilities = require('../openai/capabilities');
      const { providers } = require('./helpers/legacy-download-tts');
      return sendResponse(200, capabilities(settings, providers));
    }

$&`);
  // Keep the query out of the final positional argument (voice or volume).
  edit('sonos-http-api', /    requestOptions.query = parsedUrl.query;/g,
    `$&
    if (['say', 'sayall', 'saypreset'].includes(requestOptions.action) && parsedUrl.search) {
      const offset = params.length - requestOptions.values.length;
      requestOptions.values = parsedUrl.pathname.substring(1).split('/').slice(offset);
    }`);
  for (const action of ['say', 'sayall', 'saypreset']) {
    edit('actions/' + action, /return \w+Announcement\([^\n]+\);/g,
      match => match.slice(0, -1) + "\n        .then(() => ({ status: 'success', speech: result.speech }));");
  }

  const metadata = {
    'aws-polly': ['polly', 'voice: synthesizeParameters.VoiceId, engine: synthesizeParameters.Engine'],
    elevenlabs: ['elevenlabs', 'voice: synthesizeParameters.voiceId, engine: synthesizeParameters.modelId'],
    'mac-os': ['macSay', 'voice: selectedVoice || null, engine: null'],
    microsoft: ['microsoft', 'voice: settings.name, engine: null'],
    voicerss: ['voicerss', 'voice: null, engine: null, language'],
    'default/google': ['google', 'voice: null, engine: null, language']
  };
  // The pinned ElevenLabs cache otherwise reuses audio across different models.
  edit('tts-providers/elevenlabs', /update\(phrase\)/g, 'update(JSON.stringify(synthesizeParameters))');
  for (const [file, [id, fields]] of Object.entries(metadata)) {
    const target = 'tts-providers/' + file;
    edit(target, /uri: expectedUri/g, `uri: expectedUri, speech: { provider: '${id}', ${fields} }`, 2);
    const voices = file === 'microsoft' ? ', voices: Object.keys(VOICE)' : '';
    edit(target, /$/g, `\nmodule.exports.capabilities = { id: '${id}'${voices} };\n`);
  }
  edit('helpers/legacy-download-tts', /module.exports = tryDownloadTTS;/g,
    '$&\nmodule.exports.providers = providers.map(provider => provider.capabilities);');
}

if (require.main === module) install(process.cwd());
module.exports = install;
