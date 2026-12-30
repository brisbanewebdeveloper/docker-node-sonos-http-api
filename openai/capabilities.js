'use strict';

const { openaiCapabilities } = require('./provider');

// Only project public selectors. Never return settings, credentials or the environment.
module.exports = function capabilities(settings, providers, env) {
  const pollyName = settings.aws?.name || 'Joanna';
  const neural = pollyName.endsWith('Neural');
  const defaults = {
    polly: {
      enabled: Boolean(settings.aws),
      voice: neural ? pollyName.slice(0, -6) : pollyName,
      engine: neural ? 'neural' : settings.aws?.engine || 'standard'
    },
    elevenlabs: {
      enabled: Boolean(settings.elevenlabs),
      voice: settings.elevenlabs?.config?.voiceId || null,
      engine: settings.elevenlabs?.config?.modelId || 'eleven_multilingual_v2'
    },
    macSay: { enabled: Boolean(settings.macSay), voice: settings.macSay?.voice || null },
    microsoft: { enabled: Boolean(settings.microsoft?.key), voice: settings.microsoft?.name || 'ZiraRUS' },
    voicerss: { enabled: Boolean(settings.voicerss), language: 'en-gb' },
    google: { enabled: true, language: 'en' }
  };
  const available = { openai: openaiCapabilities(env) };
  let defaultProvider = null;
  // Use the actual loader order. ElevenLabs declines requests without a voice.
  for (const { id, voices } of providers) {
    const config = defaults[id];
    available[id] = { voice: null, engine: null, ...config, voices: voices || [] };
    if (config.enabled && (id !== 'elevenlabs' || config.voice)) defaultProvider ??= id;
  }
  return {
    defaultProvider,
    providers: available,
    audio: {
      speech: true, clips: true, soundEffects: false, music: false,
      targets: ['room', 'all', 'preset'], volume: ['room', 'all']
    }
  };
};
