import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startMcpTextServer } from '../lib/mcp-server.js';
import capabilities from '../../openai/capabilities.js';

async function withServer(handler, run) {
  const server = http.createServer(handler);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  try {
    await run({
      url: `http://127.0.0.1:${port}`
    });
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });
  }
}

async function withClient(options, run) {
  const startedServer = await startMcpTextServer({ port: 0, ...options });
  const client = new Client({ name: 'mcp-text-server-test-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(startedServer.url));

  try {
    await client.connect(transport);
    await run(client);
    await transport.terminateSession();
    await client.close();
  } finally {
    await startedServer.close();
  }
}

function readJsonRpcResponse(text) {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  const payload = dataLine ? dataLine.slice('data: '.length) : text;

  return JSON.parse(payload);
}

async function withRawMcpResponse(message, run) {
  const startedServer = await startMcpTextServer({ port: 0 });

  try {
    const response = await fetch(startedServer.url, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-06-18'
      },
      body: JSON.stringify(message)
    });
    const text = await response.text();

    await run({
      response,
      payload: readJsonRpcResponse(text),
      text
    });
  } finally {
    await startedServer.close();
  }
}

test('MCP server exposes the text-processing tool', async () => {
  await withClient({}, async (client) => {
    const response = await client.listTools({});

    assert.deepEqual(
      response.tools.map((tool) => tool.name).sort(),
      ['get-sonos-capabilities', 'list-sonos-rooms', 'play-sonos-clip', 'process-chat-text', 'speak-on-sonos', 'stop-sonos-announcement']
    );
  });
});

test('MCP server lists resources without initialization', async () => {
  await withRawMcpResponse({
    jsonrpc: '2.0',
    id: 1,
    method: 'resources/list',
    params: {}
  }, async ({ response, payload }) => {
    assert.equal(response.status, 200);
    assert.deepEqual(payload, {
      jsonrpc: '2.0',
      id: 1,
      result: {
        resources: []
      }
    });
  });
});

test('MCP server lists tools without initialization', async () => {
  await withRawMcpResponse({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
    params: {}
  }, async ({ response, payload }) => {
    assert.equal(response.status, 200);
    assert.deepEqual(
      payload.result.tools.map((tool) => tool.name).sort(),
      ['get-sonos-capabilities', 'list-sonos-rooms', 'play-sonos-clip', 'process-chat-text', 'speak-on-sonos', 'stop-sonos-announcement']
    );
  });
});

test('MCP server initialize response does not create a session', async () => {
  await withRawMcpResponse({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: {
        name: 'raw-mcp-test-client',
        version: '1.0.0'
      }
    }
  }, async ({ response, payload }) => {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('mcp-session-id'), null);
    assert.equal(payload.result.protocolVersion, '2025-06-18');
  });
});

test('MCP server lists flattened Sonos room details', async () => {
  await withServer((req, res) => {
    assert.equal(req.url, '/zones');
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify([
      {
        uuid: 'zone-1',
        coordinator: {
          uuid: 'room-office',
          state: 'PLAYING',
          playMode: 'NORMAL',
          roomName: 'Office',
          coordinator: 'room-office',
          groupState: 'PLAYING'
        },
        members: [
          {
            uuid: 'room-kitchen',
            state: 'PLAYING',
            playMode: 'NORMAL',
            roomName: 'Kitchen',
            coordinator: 'room-office',
            groupState: 'PLAYING'
          }
        ]
      }
    ]));
  }, async ({ url }) => {
    await withClient({ sonosApiBaseUrl: url }, async (client) => {
      const result = await client.callTool({
        name: 'list-sonos-rooms',
        arguments: {}
      });

      assert.notEqual(result.isError, true);
      assert.deepEqual(result.content, [{ type: 'text', text: 'Found 2 Sonos rooms.' }]);
      assert.deepEqual(result.structuredContent, {
        action: 'list-sonos-rooms',
        requestPath: '/zones',
        statusCode: 200,
        rooms: [
          {
            uuid: 'room-kitchen',
            roomName: 'Kitchen',
            state: 'PLAYING',
            playMode: 'NORMAL',
            groupState: 'PLAYING',
            coordinatorUuid: 'room-office',
            zoneUuid: 'zone-1',
            isCoordinator: false
          },
          {
            uuid: 'room-office',
            roomName: 'Office',
            state: 'PLAYING',
            playMode: 'NORMAL',
            groupState: 'PLAYING',
            coordinatorUuid: 'room-office',
            zoneUuid: 'zone-1',
            isCoordinator: true
          }
        ]
      });
    });
  });
});

test('MCP server normalizes valid chat text', async () => {
  await withClient({}, async (client) => {
    const result = await client.callTool({
      name: 'process-chat-text',
      arguments: {
        text: '  hello   team\r\n\r\nmessage   '
      }
    });

    assert.notEqual(result.isError, true);
    assert.deepEqual(result.content, [{ type: 'text', text: 'hello team\n\nmessage' }]);
    assert.deepEqual(result.structuredContent, {
      originalLength: 28,
      normalizedLength: 19,
      normalizedText: 'hello team\n\nmessage',
      changed: true
    });
  });
});

test('MCP server rejects structured payload text', async () => {
  await withClient({}, async (client) => {
    const result = await client.callTool({
      name: 'process-chat-text',
      arguments: {
        text: '{"messages":[{"role":"user","content":"hello"}]}'
      }
    });

    assert.equal(result.isError, true);
    assert.equal(result.content[0].type, 'text');
    assert.match(result.content[0].text, /simple plain text/);
  });
});

test('MCP server surfaces room discovery errors from the Sonos API', async () => {
  await withServer((req, res) => {
    assert.equal(req.url, '/zones');
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: 'No system discovered' }));
  }, async ({ url }) => {
    await withClient({ sonosApiBaseUrl: url }, async (client) => {
      const result = await client.callTool({
        name: 'list-sonos-rooms',
        arguments: {}
      });

      assert.equal(result.isError, true);
      assert.equal(result.content[0].type, 'text');
      assert.match(result.content[0].text, /No system discovered/);
    });
  });
});

test('MCP discovery projects public settings and styled requests preserve the backend selection', async () => {
  const config = capabilities({ aws: { name: 'Amy', credentials: { key: 'private' } } },
    [{ id: 'polly' }, { id: 'google' }], { OPENAI_SECRET: 'private', OPENAI_VOICE: 'cedar' });
  config.providers.openai.secret = 'private';
  const urls = [];
  const speech = { provider: 'openai', voice: 'cedar', engine: 'gpt-realtime-2.1-mini' };
  await withServer((req, res) => {
    urls.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url === '/sonos-capabilities' ? config : { status: 'success', speech }));
  }, async ({ url }) => {
    await withClient({ sonosApiBaseUrl: url }, async client => {
      const result = await client.callTool({ name: 'get-sonos-capabilities', arguments: {} });
      assert.equal(result.structuredContent.defaultProvider, 'polly');
      assert.deepEqual(result.structuredContent.mcpDefaults, {
        targetType: 'all', volume: 70, language: 'openai:sage'
      });
      assert.equal(result.structuredContent.providers.openai.voice, 'cedar');
      assert.deepEqual(result.structuredContent.providers.openai.selectors, ['openai', 'openai:<voice>']);
      assert.equal(result.structuredContent.providers.openai.deliveryInstructions, true);
      assert.deepEqual(result.structuredContent.audio, {
        speech: true, clips: true, soundEffects: false, music: false,
        targets: ['room', 'all', 'preset'], volume: ['room', 'all']
      });
      assert.doesNotMatch(JSON.stringify(result), /private/);
      assert.deepEqual(urls, ['/sonos-capabilities']);
      for (const [targetType, target, path] of [
        ['room', 'Office', '/Office/say/Hello/openai/70'],
        ['all', undefined, '/sayall/Hello/openai/70'],
        ['preset', 'Bell', '/saypreset/Bell/Hello/openai']
      ]) {
        const deliveryInstructions = 'Slow & warm + 50% / 日本語';
        const answer = await client.callTool({
          name: 'speak-on-sonos',
          arguments: { targetType, target, text: 'Hello', language: 'openai', deliveryInstructions }
        });
        assert.deepEqual(answer.structuredContent.speech, speech);
        assert.equal(answer.structuredContent.requestPath, path);
        assert.equal(urls.at(-1), path + '?' + new URLSearchParams({ deliveryInstructions }));
      }
    });
  });
});

test('MCP playback defaults preserve named rooms, zero volume and preset routing', async () => {
  const urls = [];
  await withServer((req, res) => {
    urls.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ status: 'success' }));
  }, async ({ url }) => {
    await withClient({ sonosApiBaseUrl: url }, async client => {
      for (const [name, input, expected] of [
        ['speak-on-sonos', { text: 'Hello' }, '/sayall/Hello/openai%3Asage/70'],
        ['play-sonos-clip', { clipName: 'bell.mp3' }, '/clipall/bell.mp3/70'],
        ['play-sonos-clip', { targetType: 'room', target: 'Office', clipName: 'bell.mp3', volume: 0 }, '/Office/clip/bell.mp3/0'],
        ['play-sonos-clip', { targetType: 'preset', target: 'Bell', clipName: 'bell.mp3' }, '/clippreset/Bell/bell.mp3']
      ]) {
        const result = await client.callTool({ name, arguments: input });
        assert.equal(result.structuredContent.requestPath, expected);
        assert.equal(urls.at(-1), expected);
      }
      const count = urls.length;
      for (const name of ['speak-on-sonos', 'play-sonos-clip']) {
        const input = name === 'speak-on-sonos' ? { text: 'Hello' } : { clipName: 'bell.mp3' };
        const result = await client.callTool({ name, arguments: { ...input, target: 'Office' } });
        assert.equal(result.isError, true);
      }
      assert.equal(urls.length, count);
    });
  });
});

test('invalid directions and old backends cannot trigger styled announcements', async () => {
  const urls = [];
  await withServer((req, res) => {
    urls.push(req.url);
    res.statusCode = 404;
    res.end('private');
  }, async ({ url }) => {
    await withClient({ sonosApiBaseUrl: url }, async client => {
      const speak = (language, deliveryInstructions) => client.callTool({
        name: 'speak-on-sonos', arguments: { targetType: 'all', text: 'Hello', language, deliveryInstructions }
      });
      for (const language of ['Amy', 'openai:']) {
        assert.equal((await speak(language, 'slow')).isError, true);
      }
      for (const invalid of ['  ', 'a\nb', 'x'.repeat(501)]) {
        assert.equal((await speak('openai', invalid)).isError, true);
      }
      assert.deepEqual(urls, []);
      const answer = await speak(undefined, 'slow');
      assert.equal(answer.isError, true);
      assert.match(answer.content[0].text, /capabilities unavailable/);
      assert.doesNotMatch(JSON.stringify(answer), /private/);
      assert.deepEqual(urls, ['/sonos-capabilities']);
    });
  });
});

test('MCP server delegates room speech requests to the Sonos API', async () => {
  await withServer((req, res) => {
    assert.equal(req.url, '/Office/say/hello%20team/en-gb/55');
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ status: 'success' }));
  }, async ({ url }) => {
    await withClient({ sonosApiBaseUrl: url }, async (client) => {
      const result = await client.callTool({
        name: 'speak-on-sonos',
        arguments: {
          targetType: 'room',
          target: 'Office',
          text: '  hello   team  ',
          language: 'en-gb',
          volume: 55
        }
      });

      assert.notEqual(result.isError, true);
      assert.match(result.content[0].text, /Backend did not report/);
      assert.deepEqual(result.structuredContent, {
        action: 'speak-on-sonos',
        targetType: 'room',
        target: 'Office',
        normalizedText: 'hello team',
        speech: null,
        changed: true,
        language: 'en-gb',
        volume: 55,
        requestPath: '/Office/say/hello%20team/en-gb/55',
        statusCode: 200,
        sonosResponse: { status: 'success' }
      });
    });
  });
});

test('MCP server rejects preset speech volume overrides', async () => {
  await withClient({}, async (client) => {
    const result = await client.callTool({
      name: 'speak-on-sonos',
      arguments: {
        targetType: 'preset',
        target: 'Dinner',
        text: 'Dinner is ready',
        volume: 50
      }
    });

    assert.equal(result.isError, true);
    assert.equal(result.content[0].type, 'text');
    assert.match(result.content[0].text, /Preset speech does not support a custom volume/);
  });
});

test('MCP server surfaces missing room errors from the Sonos API', async () => {
  await withServer((req, res) => {
    assert.equal(req.url, '/Office/say/Dinner%20is%20ready/openai%3Asage/70');
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ status: 'error', error: "Player 'Office' not found." }));
  }, async ({ url }) => {
    await withClient({ sonosApiBaseUrl: url }, async (client) => {
      const result = await client.callTool({
        name: 'speak-on-sonos',
        arguments: {
          targetType: 'room',
          target: 'Office',
          text: 'Dinner is ready'
        }
      });

      assert.equal(result.isError, true);
      assert.equal(result.content[0].type, 'text');
      assert.match(result.content[0].text, /Player 'Office' not found/);
    });
  });
});

test('announcement cancellation validates targets and sends only the scoped request', async () => {
  const paths = [];
  await withServer((req, res) => {
    paths.push(req.url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'success', cancelled: 1 }));
  }, async ({ url }) => {
    await withClient({ sonosApiBaseUrl: url }, async client => {
      const stop = args => client.callTool({ name: 'stop-sonos-announcement', arguments: args });
      for (const args of [{ targetType: 'room' }, { targetType: 'all', target: 'Room' },
        { targetType: 'preset', target: '..' }]) {
        assert.equal((await stop(args)).isError, true);
      }
      for (const args of [{ targetType: 'room', target: 'Front Room' },
        { targetType: 'preset', target: 'A/B' }, { targetType: 'all' }]) {
        assert.deepEqual((await stop(args)).structuredContent, { cancelled: 1 });
      }
      assert.deepEqual(paths, ['/stopannouncement/room/Front%20Room', '/stopannouncement/preset/A%2FB', '/stopannouncement/all']);
    });
  });
});

test('MCP server rejects unsafe clip names', async () => {
  await withClient({}, async (client) => {
    const result = await client.callTool({
      name: 'play-sonos-clip',
      arguments: {
        targetType: 'room',
        target: 'Office',
        clipName: '../secret.mp3'
      }
    });

    assert.equal(result.isError, true);
    assert.equal(result.content[0].type, 'text');
    assert.match(result.content[0].text, /simple filename/);
  });
});
