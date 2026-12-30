import * as z from 'zod/v4';

const DEFAULT_SONOS_API_BASE_URL = 'http://127.0.0.1:5005';
const DEFAULT_SONOS_API_TIMEOUT_MS = 45_000;

export function readSonosApiTimeoutMs(env = process.env) {
  return Number(env.SONOS_API_TIMEOUT_MS || DEFAULT_SONOS_API_TIMEOUT_MS);
}

const providerName = z.enum(['openai', 'polly', 'elevenlabs', 'macSay', 'microsoft', 'voicerss', 'google']);
const selection = z.object({
  voice: z.string().nullable(),
  engine: z.string().nullable(),
  language: z.string().optional()
});
export const speechSchema = selection.extend({ provider: providerName });
const providerSchema = selection.extend({
  enabled: z.boolean(),
  voices: z.array(z.string()),
  selectors: z.array(z.string()).optional(),
  deliveryInstructions: z.boolean().optional(),
  maxDeliveryLength: z.number().int().positive().optional()
});
const targets = z.array(z.enum(['room', 'all', 'preset']));
export const capabilitiesSchema = z.object({
  defaultProvider: providerName,
  providers: z.partialRecord(providerName, providerSchema),
  audio: z.object({
    speech: z.boolean(), clips: z.boolean(), soundEffects: z.boolean(), music: z.boolean(),
    targets, volume: targets
  })
});
export const deliverySchema = z.string().min(1).max(500).regex(/^[^\x00-\x1f\x7f]+$/).regex(/\S/);

export class SonosApiError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'SonosApiError';
    this.statusCode = options.statusCode;
    this.body = options.body;
  }
}

function ensureAbsoluteBaseUrl(baseUrl) {
  try {
    return new URL(baseUrl);
  } catch {
    throw new SonosApiError('SONOS_API_BASE_URL must be an absolute http or https URL.');
  }
}

function ensureTimeout(timeoutMs) {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new SonosApiError('SONOS_API_TIMEOUT_MS must be a positive integer.');
  }

  return timeoutMs;
}

function encodeSegment(value) {
  return encodeURIComponent(value);
}

function appendOptionalValue(pathname, value) {
  if (value === undefined || value === null) {
    return pathname;
  }

  return `${pathname}/${encodeSegment(String(value))}`;
}

function toJoinedPath(baseUrl, requestPath) {
  const url = new URL(baseUrl);
  const basePath = url.pathname.replace(/\/$/, '');

  url.pathname = `${basePath}${requestPath}`;
  url.search = '';
  return url;
}

function formatUpstreamError(statusCode, body) {
  if (body && typeof body === 'object' && 'error' in body && typeof body.error === 'string') {
    return `Sonos API returned ${statusCode}: ${body.error}`;
  }

  if (typeof body === 'string' && body.trim()) {
    return `Sonos API returned ${statusCode}: ${body.trim()}`;
  }

  return `Sonos API returned ${statusCode}.`;
}

async function parseResponseBody(response) {
  const raw = await response.text();

  if (!raw) {
    return null;
  }

  const contentType = response.headers.get('content-type') || '';

  if (contentType.includes('application/json')) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }

  return raw;
}

export function validateClipName(clipName) {
  const normalizedName = String(clipName).trim();

  if (!normalizedName) {
    throw new SonosApiError('Clip name must not be empty.');
  }

  if (
    normalizedName.includes('/')
    || normalizedName.includes('\\')
    || normalizedName.includes('\0')
    || normalizedName === '.'
    || normalizedName === '..'
    || normalizedName.includes('..')
  ) {
    throw new SonosApiError('Clip name must be a simple filename without path traversal segments.');
  }

  return normalizedName;
}

export function buildSpeechRequestPath({ targetType, target, text, language, volume }) {
  if (targetType === 'preset' && volume !== undefined) {
    throw new SonosApiError('Preset speech does not support a custom volume.');
  }

  switch (targetType) {
    case 'room': {
      let pathname = `/${encodeSegment(target)}/say/${encodeSegment(text)}`;
      pathname = appendOptionalValue(pathname, language);
      pathname = appendOptionalValue(pathname, volume);
      return pathname;
    }
    case 'all': {
      let pathname = `/sayall/${encodeSegment(text)}`;
      pathname = appendOptionalValue(pathname, language);
      pathname = appendOptionalValue(pathname, volume);
      return pathname;
    }
    case 'preset': {
      let pathname = `/saypreset/${encodeSegment(target)}/${encodeSegment(text)}`;
      pathname = appendOptionalValue(pathname, language);
      return pathname;
    }
    default:
      throw new SonosApiError(`Unsupported speech target type: ${targetType}`);
  }
}

export function buildClipRequestPath({ targetType, target, clipName, volume }) {
  const safeClipName = validateClipName(clipName);

  if (targetType === 'preset' && volume !== undefined) {
    throw new SonosApiError('Preset clip playback does not support a custom volume.');
  }

  switch (targetType) {
    case 'room': {
      let pathname = `/${encodeSegment(target)}/clip/${encodeSegment(safeClipName)}`;
      pathname = appendOptionalValue(pathname, volume);
      return pathname;
    }
    case 'all': {
      let pathname = `/clipall/${encodeSegment(safeClipName)}`;
      pathname = appendOptionalValue(pathname, volume);
      return pathname;
    }
    case 'preset':
      return `/clippreset/${encodeSegment(target)}/${encodeSegment(safeClipName)}`;
    default:
      throw new SonosApiError(`Unsupported clip target type: ${targetType}`);
  }
}

export function createSonosApiClient(options = {}) {
  const baseUrl = ensureAbsoluteBaseUrl(options.baseUrl || DEFAULT_SONOS_API_BASE_URL);
  const timeoutMs = ensureTimeout(options.timeoutMs || DEFAULT_SONOS_API_TIMEOUT_MS);

  async function sendRequest(requestPath, deliveryInstructions) {
    const requestUrl = toJoinedPath(baseUrl, requestPath);
    if (deliveryInstructions !== undefined) requestUrl.searchParams.set('deliveryInstructions', deliveryInstructions);

    let response;

    try {
      response = await fetch(requestUrl, {
        method: 'GET',
        headers: {
          accept: 'application/json'
        },
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        throw new SonosApiError(`Sonos API request timed out after ${timeoutMs}ms.`);
      }

      throw new SonosApiError(`Unable to reach Sonos API at ${baseUrl.origin}.`);
    }

    const body = await parseResponseBody(response);

    if (!response.ok) {
      throw new SonosApiError(formatUpstreamError(response.status, body), {
        statusCode: response.status,
        body
      });
    }

    return {
      requestPath,
      statusCode: response.status,
      body
    };
  }

  async function getCapabilities() {
    let result;
    try {
      result = await sendRequest('/sonos-capabilities');
    } catch (error) {
      if (!error.statusCode) throw error;
      throw new SonosApiError('Sonos capabilities unavailable. Check the backend version and configuration.');
    }
    const parsed = capabilitiesSchema.safeParse(result.body);
    if (!parsed.success || !parsed.data.providers[parsed.data.defaultProvider]?.enabled) {
      throw new SonosApiError('Sonos backend returned invalid capabilities.');
    }
    return parsed.data;
  }

  return {
    getCapabilities,
    async stopAnnouncement({ targetType, target }) {
      const path = targetType === 'all' ? '/stopannouncement/all' :
        `/stopannouncement/${targetType}/${encodeSegment(target)}`;
      const { body } = await sendRequest(path);
      if (body?.status !== 'success' || !Number.isSafeInteger(body.cancelled) || body.cancelled < 0) {
        throw new SonosApiError('Invalid announcement cancellation response.');
      }
      return body.cancelled;
    },
    async listRooms() {
      return sendRequest('/zones');
    },
    async speak(options) {
      const requestPath = buildSpeechRequestPath(options);
      const { deliveryInstructions, language } = options;
      if (deliveryInstructions !== undefined) {
        const match = /^openai(?::([a-z]+))?$/i.exec(language);
        if (!match || !deliverySchema.safeParse(deliveryInstructions).success) {
          throw new SonosApiError('Valid deliveryInstructions require explicit OpenAI speech.');
        }
        const { openai } = (await getCapabilities()).providers;
        const voice = match?.[1]?.toLowerCase() || openai?.voice;
        if (!openai?.enabled || !openai.deliveryInstructions || !openai.voices.includes(voice)
            || deliveryInstructions.length > (openai.maxDeliveryLength ?? 0)) {
          throw new SonosApiError('Backend does not support this OpenAI voice or delivery instructions.');
        }
      }
      return sendRequest(requestPath, deliveryInstructions);
    },
    async playClip(options) {
      const requestPath = buildClipRequestPath(options);
      return sendRequest(requestPath);
    }
  };
}

export { DEFAULT_SONOS_API_BASE_URL, DEFAULT_SONOS_API_TIMEOUT_MS };
