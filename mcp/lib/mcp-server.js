import http from 'node:http';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { ChatTextValidationError, MAX_TEXT_LENGTH, normalizeChatText } from './normalize-chat-text.js';
import {
  capabilitiesSchema,
  deliverySchema,
  speechSchema,
  createSonosApiClient,
  DEFAULT_SONOS_API_BASE_URL,
  DEFAULT_SONOS_API_TIMEOUT_MS,
  SonosApiError
} from './sonos-api-client.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3101;
const DEFAULT_PATH = '/mcp';
const MAX_BODY_BYTES = 64 * 1024;
const EXPOSED_HEADERS = 'Mcp-Session-Id, Mcp-Protocol-Version';
const TARGET_TYPES = ['room', 'all', 'preset'];

function createRoomDetailsSchema() {
  return z.object({
    uuid: z.string(),
    roomName: z.string(),
    state: z.string().nullable(),
    playMode: z.string().nullable(),
    groupState: z.string().nullable(),
    coordinatorUuid: z.string().nullable(),
    zoneUuid: z.string().nullable(),
    isCoordinator: z.boolean()
  });
}

function toNullableString(value) {
  return typeof value === 'string' && value ? value : null;
}

function flattenRoomsFromZones(zonesPayload) {
  if (!Array.isArray(zonesPayload)) {
    throw new SonosApiError('Sonos API returned an unexpected zones payload.');
  }

  const roomsByUuid = new Map();

  for (const zone of zonesPayload) {
    const zoneUuid = toNullableString(zone?.uuid);
    const coordinatorUuid = toNullableString(zone?.coordinator?.uuid);
    const players = [];

    if (zone?.coordinator && typeof zone.coordinator === 'object') {
      players.push({ player: zone.coordinator, isCoordinator: true });
    }

    if (Array.isArray(zone?.members)) {
      for (const member of zone.members) {
        players.push({
          player: member,
          isCoordinator: coordinatorUuid !== null && member?.uuid === coordinatorUuid
        });
      }
    }

    for (const entry of players) {
      const uuid = toNullableString(entry.player?.uuid);
      const roomName = toNullableString(entry.player?.roomName);

      if (!uuid || !roomName) {
        continue;
      }

      const room = {
        uuid,
        roomName,
        state: toNullableString(entry.player?.state),
        playMode: toNullableString(entry.player?.playMode),
        groupState: toNullableString(entry.player?.groupState),
        coordinatorUuid: toNullableString(entry.player?.coordinator) || coordinatorUuid,
        zoneUuid,
        isCoordinator: Boolean(entry.isCoordinator)
      };

      const existingRoom = roomsByUuid.get(uuid);

      if (!existingRoom || (!existingRoom.isCoordinator && room.isCoordinator)) {
        roomsByUuid.set(uuid, room);
      }
    }
  }

  return Array.from(roomsByUuid.values()).sort((left, right) => left.roomName.localeCompare(right.roomName));
}

function buildToolError(error, fallbackMessage) {
  const message = error instanceof ChatTextValidationError || error instanceof SonosApiError
    ? error.message
    : fallbackMessage;

  return {
    content: [
      {
        type: 'text',
        text: message
      }
    ],
    isError: true
  };
}

function requireTargetWhenNeeded(value, ctx) {
  if ((value.targetType === 'room' || value.targetType === 'preset') && !value.target) {
    ctx.addIssue({
      code: 'custom',
      path: ['target'],
      message: 'Target is required when targetType is room or preset.'
    });
  }

  if (value.targetType === 'all' && value.target) {
    ctx.addIssue({
      code: 'custom',
      path: ['target'],
      message: 'Target must be omitted when targetType is all.'
    });
  }
}

const mcpDefaults = { targetType: 'all', volume: 70, language: 'openai:sage' };

function createSpeechToolSchema() {
  return z.strictObject({
    targetType: z.enum(TARGET_TYPES).default(mcpDefaults.targetType).describe('One room, all rooms (default), or a named preset.'),
    target: z.string().trim().min(1).max(120).optional().describe('Required room or preset name when targetType is not all.'),
    text: z.string().max(MAX_TEXT_LENGTH).describe('Plain chat text to speak on Sonos.'),
    language: z.string().trim().min(1).max(120).default(mcpDefaults.language).describe('Defaults to openai:sage. Require explicit authorization for OpenAI, including when omitted. Legacy selectors depend on the configured provider, e.g. AmyNeural for Polly.'),
    deliveryInstructions: deliverySchema.optional().describe('OpenAI only. Up to 500 single-line characters for tone, pacing or emphasis. Keep the spoken script in text.'),
    volume: z.number().int().min(0).max(100).optional().describe('Volume from 0 to 100. Defaults to 70 for rooms and all. Omit for presets.')
  }).superRefine((value, ctx) => {
    requireTargetWhenNeeded(value, ctx);

    if (value.targetType === 'preset' && value.volume !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['volume'],
        message: 'Preset speech does not support a custom volume.'
      });
    }
  });
}

function createClipToolSchema() {
  return z.strictObject({
    targetType: z.enum(TARGET_TYPES).default(mcpDefaults.targetType).describe('One room, all rooms (default), or a named preset.'),
    target: z.string().trim().min(1).max(120).optional().describe('Required room or preset name when targetType is not all.'),
    clipName: z.string().trim().min(1).max(255).describe('Clip filename from the Sonos clips directory.'),
    volume: z.number().int().min(0).max(100).optional().describe('Volume from 0 to 100. Defaults to 70 for rooms and all. Omit for presets.')
  }).superRefine((value, ctx) => {
    requireTargetWhenNeeded(value, ctx);

    if (value.targetType === 'preset' && value.volume !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['volume'],
        message: 'Preset clip playback does not support a custom volume.'
      });
    }
  });
}

function describeTarget(targetType, target) {
  if (targetType === 'all') {
    return 'all Sonos players';
  }

  if (targetType === 'room') {
    return `room "${target}"`;
  }

  return `preset "${target}"`;
}

function createTextProcessingServer(options = {}) {
  const sonosClient = createSonosApiClient({
    baseUrl: options.sonosApiBaseUrl || DEFAULT_SONOS_API_BASE_URL,
    timeoutMs: options.sonosApiTimeoutMs || DEFAULT_SONOS_API_TIMEOUT_MS
  });
  const server = new McpServer(
    {
      name: 'sonos-http-api-mcp',
      version: '1.0.0'
    },
    {
      instructions: 'Use get-sonos-capabilities for MCP defaults and HTTP provider settings. Use list-sonos-rooms for room names. Speak or play clips only when requested. MCP defaults to all rooms at volume 70. Speech defaults to openai:sage. Obtain explicit authorization before using OpenAI, including by default. It sends text and delivery directions externally and may incur charges.'
    }
  );

  server.registerTool(
    'get-sonos-capabilities',
    {
      title: 'Get Sonos capabilities',
      description: 'Read runtime speech providers, defaults, known voices, delivery limits and audio targets without playing audio or calling a speech service. Enabled indicates configuration, not verified access.',
      inputSchema: z.object({}),
      outputSchema: capabilitiesSchema.extend({
        mcpDefaults: z.object({
          targetType: z.literal(mcpDefaults.targetType),
          volume: z.literal(mcpDefaults.volume),
          language: z.literal(mcpDefaults.language)
        })
      }),
      annotations: { readOnlyHint: true, idempotentHint: true }
    },
    async () => {
      try {
        const capabilities = { ...await sonosClient.getCapabilities(), mcpDefaults };
        return {
          content: [{ type: 'text', text: JSON.stringify(capabilities) }],
          structuredContent: capabilities
        };
      } catch (error) {
        return buildToolError(error, 'Unable to read Sonos capabilities.');
      }
    }
  );

  server.registerTool(
    'list-sonos-rooms',
    {
      title: 'List Sonos rooms',
      description: 'List the available Sonos rooms discovered by the Sonos HTTP API.',
      inputSchema: z.object({}),
      outputSchema: z.object({
        action: z.literal('list-sonos-rooms'),
        requestPath: z.string(),
        statusCode: z.number().int(),
        rooms: z.array(createRoomDetailsSchema())
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true
      }
    },
    async () => {
      try {
        const result = await sonosClient.listRooms();
        const rooms = flattenRoomsFromZones(result.body);

        return {
          content: [
            {
              type: 'text',
              text: `Found ${rooms.length} Sonos rooms.`
            }
          ],
          structuredContent: {
            action: 'list-sonos-rooms',
            requestPath: result.requestPath,
            statusCode: result.statusCode,
            rooms
          }
        };
      } catch (error) {
        return buildToolError(error, 'Unable to list Sonos rooms.');
      }
    }
  );

  server.registerTool(
    'process-chat-text',
    {
      title: 'Process chat text',
      description: 'Validate and normalize plain text for chat-session use.',
      inputSchema: z.object({
        text: z.string().max(MAX_TEXT_LENGTH).describe('Plain chat text as a single UTF-8 string.')
      }),
      outputSchema: z.object({
        originalLength: z.number().int(),
        normalizedLength: z.number().int(),
        normalizedText: z.string(),
        changed: z.boolean()
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true
      }
    },
    async ({ text }) => {
      try {
        const normalized = normalizeChatText(text);
        return {
          content: [
            {
              type: 'text',
              text: normalized.normalizedText
            }
          ],
          structuredContent: normalized
        };
      } catch (error) {
        return buildToolError(error, 'Unable to process chat text.');
      }
    }
  );

  server.registerTool(
    'speak-on-sonos',
    {
      title: 'Speak on Sonos',
      description: 'Speak aloud by default in all rooms at volume 70 using openai:sage. OpenAI requires explicit authorization to send text and directions externally and may incur charges. Check get-sonos-capabilities for selectors.',
      inputSchema: createSpeechToolSchema(),
      outputSchema: z.object({
        action: z.literal('speak-on-sonos'),
        targetType: z.enum(TARGET_TYPES),
        target: z.string().nullable(),
        normalizedText: z.string(),
        changed: z.boolean(),
        language: z.string().nullable(),
        speech: speechSchema.nullable(),
        volume: z.number().int().nullable(),
        requestPath: z.string(),
        statusCode: z.number().int(),
        sonosResponse: z.unknown()
      })
    },
    async ({ targetType, target, text, language, volume, deliveryInstructions }) => {
      try {
        const normalized = normalizeChatText(text);
        if (targetType !== 'preset') volume ??= mcpDefaults.volume;
        const result = await sonosClient.speak({
          targetType,
          target,
          text: normalized.normalizedText,
          language,
          deliveryInstructions,
          volume
        });
        const reported = speechSchema.safeParse(result.body?.speech);
        const speech = reported.success ? reported.data : null;

        return {
          content: [
            {
              type: 'text',
              text: `Delegated speech to ${describeTarget(targetType, target)}.`
                + (speech ? ' ' + JSON.stringify(speech) : ' Backend did not report synthesis details.')
            }
          ],
          structuredContent: {
            action: 'speak-on-sonos',
            targetType,
            target: target || null,
            normalizedText: normalized.normalizedText,
            changed: normalized.changed,
            language: language || null,
            speech,
            volume: volume ?? null,
            requestPath: result.requestPath,
            statusCode: result.statusCode,
            sonosResponse: result.body
          }
        };
      } catch (error) {
        return buildToolError(error, 'Unable to delegate speech to Sonos.');
      }
    }
  );

  server.registerTool(
    'play-sonos-clip',
    {
      title: 'Play Sonos clip',
      description: 'Play an existing file from the backend clips directory. Defaults to all rooms at volume 70. Supply a filename only. This does not synthesize speech.',
      inputSchema: createClipToolSchema(),
      outputSchema: z.object({
        action: z.literal('play-sonos-clip'),
        targetType: z.enum(TARGET_TYPES),
        target: z.string().nullable(),
        clipName: z.string(),
        volume: z.number().int().nullable(),
        requestPath: z.string(),
        statusCode: z.number().int(),
        sonosResponse: z.unknown()
      })
    },
    async ({ targetType, target, clipName, volume }) => {
      try {
        if (targetType !== 'preset') volume ??= mcpDefaults.volume;
        const result = await sonosClient.playClip({
          targetType,
          target,
          clipName,
          volume
        });

        return {
          content: [
            {
              type: 'text',
              text: `Delegated clip playback to ${describeTarget(targetType, target)}.`
            }
          ],
          structuredContent: {
            action: 'play-sonos-clip',
            targetType,
            target: target || null,
            clipName: clipName.trim(),
            volume: volume ?? null,
            requestPath: result.requestPath,
            statusCode: result.statusCode,
            sonosResponse: result.body
          }
        };
      } catch (error) {
        return buildToolError(error, 'Unable to delegate clip playback to Sonos.');
      }
    }
  );

  server.registerTool(
    'stop-sonos-announcement',
    {
      title: 'Stop Sonos announcement',
      description: 'Cancel speech or clips for the original target. Use all only for all-room announcements. Ordinary music is left alone.',
      inputSchema: z.strictObject({
        targetType: z.enum(TARGET_TYPES),
        target: z.string().trim().min(1).max(120).refine(name => name !== '.' && name !== '..').optional()
      }).superRefine(requireTargetWhenNeeded),
      outputSchema: z.object({ cancelled: z.number().int().nonnegative() })
    },
    async options => {
      try {
        const cancelled = await sonosClient.stopAnnouncement(options);
        return {
          content: [{ type: 'text', text: cancelled ? `Cancelled ${cancelled} announcement(s).` : 'No matching announcement.' }],
          structuredContent: { cancelled }
        };
      } catch (error) {
        return buildToolError(error, 'Unable to stop Sonos announcement.');
      }
    }
  );

  server.setResourceRequestHandlers();

  return server;
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Mcp-Session-Id, Mcp-Protocol-Version');
  res.setHeader('Access-Control-Expose-Headers', EXPOSED_HEADERS);
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    const chunks = [];

    req.on('data', (chunk) => {
      totalBytes += chunk.length;

      if (totalBytes > MAX_BODY_BYTES) {
        reject(new Error('Request body exceeds the 64KB limit.'));
        req.destroy();
        return;
      }

      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) {
        resolve(undefined);
        return;
      }

      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(new Error('Request body must be valid JSON.'));
      }
    });

    req.on('error', reject);
  });
}

function createHttpHandler(options, routePath) {
  return async function handleHttpRequest(req, res) {
    setCorsHeaders(res);

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const requestUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);

    if (requestUrl.pathname === '/health') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }

    if (requestUrl.pathname !== routePath) {
      sendJson(res, 404, { error: 'Not found.' });
      return;
    }

    if (!['GET', 'POST', 'DELETE'].includes(req.method)) {
      res.statusCode = 405;
      res.setHeader('Allow', 'GET, POST, DELETE, OPTIONS');
      res.end();
      return;
    }

    try {
      const body = req.method === 'GET' ? undefined : await readJsonBody(req);
      const mcpServer = createTextProcessingServer(options);
      const transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: undefined
      });

      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);

      if (req.method !== 'GET') {
        await transport.close();
      }
    } catch (error) {
      const statusCode = error.message === 'Request body exceeds the 64KB limit.' ? 413 : 400;
      sendJson(res, statusCode, { error: error.message });
    }
  };
}

export async function startMcpTextServer(options = {}) {
  const {
    host = DEFAULT_HOST,
    port = DEFAULT_PORT,
    path = DEFAULT_PATH,
    sonosApiBaseUrl = DEFAULT_SONOS_API_BASE_URL,
    sonosApiTimeoutMs = DEFAULT_SONOS_API_TIMEOUT_MS
  } = options;

  const httpServer = http.createServer(createHttpHandler({ sonosApiBaseUrl, sonosApiTimeoutMs }, path));

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, resolve);
  });

  const address = httpServer.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;

  return {
    host,
    port: actualPort,
    path,
    url: `http://${host}:${actualPort}${path}`,
    httpServer,
    async close() {
      await new Promise((resolve, reject) => {
        httpServer.close((error) => {
          if (error) {
            reject(error);
            return;
          }

          resolve();
        });
      });
    }
  };
}

export { createTextProcessingServer };
