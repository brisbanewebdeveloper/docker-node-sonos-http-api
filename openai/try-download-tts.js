'use strict';

const path = require('node:path');
const createDispatcher = require('../../openai/provider');

module.exports = createDispatcher({
  legacy: require('./legacy-download-tts'),
  directory: path.join(require('../../settings').webroot, 'tts'),
  fileDuration: require('./file-duration'),
  WebSocket: require('../../openai/node_modules/ws')
});
