/**
 * st-bg-keeper frontend extension for SillyTavern 1.19.1
 * Strictly scoped: intercepts ONLY AI generation POST requests, keeps tab alive
 * ONLY during active generation, and never registers Service Workers or mutates
 * SillyTavern core chat/character/extension DOM structures.
 */

const EXTENSION_KEY = 'st-bg-keeper';
const PLUGIN_API_BASE = '/api/plugins/st-bg-keeper';
const ACTIVE_JOB_STORAGE_KEY = 'st_bg_keeper_active_job_v1';
const TOOL_HANDOFF_GRACE_MS = 2200;
const HOOK_WATCHDOG_MS = 15000;
const STORAGE_SAVE_THROTTLE_MS = 3000;
const STALE_STREAM_ON_VISIBLE_MS = 3500;
const STALE_STREAM_WATCHDOG_MS = 22000;
const MAX_RECONNECT_WINDOW_MS = 20 * 60 * 1000;

const DEFAULT_SETTINGS = {
  enabled: true,
  useWebLock: true,
  useAudioKeepalive: true,
  autoRecoverOnReload: true,
};

const GENERATION_EXACT_PATHS = new Set([
  '/api/backends/chat-completions/generate',
  '/api/backends/text-completions/generate',
  '/api/backends/kobold/generate',
  '/api/backends/novelai/generate',
  '/api/backends/google/generate',
  '/api/horde/generate-text',
]);

const GENERATION_PATH_REGEX = /^\/api\/backends\/[a-z0-9_-]+\/generate$/i;

const EXCLUDED_PREFIXES = [
  '/api/plugins/',
  '/api/extensions/',
  '/api/characters/',
  '/api/chats/',
  '/api/settings/',
  '/api/backgrounds/',
];

export function shouldInterceptGenerationRequest(input, init, origin = window.location.origin) {
  let rawUrl = '';
  let method = 'GET';

  if (typeof Request !== 'undefined' && input instanceof Request) {
    rawUrl = input.url;
    method = (init?.method || input.method || 'GET').toUpperCase();
  } else {
    rawUrl = String(input ?? '');
    method = (init?.method || 'GET').toUpperCase();
  }

  if (method !== 'POST') return null;

  let parsed;
  try {
    parsed = new URL(rawUrl, origin);
  } catch {
    return null;
  }

  if (parsed.origin !== origin) return null;

  const pathname = parsed.pathname;
  for (const prefix of EXCLUDED_PREFIXES) {
    if (pathname.startsWith(prefix)) return null;
  }

  if (GENERATION_EXACT_PATHS.has(pathname) || GENERATION_PATH_REGEX.test(pathname)) {
    return `${pathname}${parsed.search}`;
  }

  return null;
}

/**
 * Generates a valid 1-second silent PCM WAV Blob URL for HTMLAudioElement + MediaSession.
 */
function createSilentWavBlobUrl() {
  const sampleRate = 8000;
  const numSamples = sampleRate; // 1 second
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeAscii = (offset, str) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, numSamples * 2, true);
  // PCM samples remain 0 (silent)

  const blob = new Blob([buffer], { type: 'audio/wav' });
  return URL.createObjectURL(blob);
}

function createKeepaliveManager(getSettings) {
  const activeTokens = new Set();
  let generationHookActive = false;
  let releaseTimer = null;
  let hookWatchdogTimer = null;

  let webLockRelease = null;
  let audioEl = null;
  let audioBlobUrl = null;
  let audioYielded = false;

  const clearTimers = () => {
    if (releaseTimer) {
      clearTimeout(releaseTimer);
      releaseTimer = null;
    }
    if (hookWatchdogTimer) {
      clearTimeout(hookWatchdogTimer);
      hookWatchdogTimer = null;
    }
  };

  const acquireWebLock = () => {
    if (webLockRelease || !navigator.locks?.request) return;
    let released = false;
    let resolver = null;
    const holdPromise = new Promise((resolve) => {
      resolver = resolve;
    });
    webLockRelease = () => {
      if (released) return;
      released = true;
      webLockRelease = null;
      resolver?.();
    };

    try {
      navigator.locks
        .request('st-bg-keeper-generation-lock', { mode: 'exclusive' }, () => holdPromise)
        .catch(() => {
          webLockRelease = null;
        });
    } catch {
      webLockRelease = null;
    }
  };

  const releaseWebLock = () => {
    if (webLockRelease) {
      webLockRelease();
      webLockRelease = null;
    }
  };

  const acquireMediaKeepalive = () => {
    if (typeof Audio === 'undefined') return;
    audioYielded = false;

    if (!audioEl) {
      if (!audioBlobUrl) {
        audioBlobUrl = createSilentWavBlobUrl();
      }
      audioEl = new Audio();
      audioEl.loop = true;
      audioEl.volume = 0.01;
      audioEl.preload = 'auto';
      audioEl.addEventListener('pause', () => {
        // Passive focus loss (e.g. phone call / music app): yield gracefully to backend buffer
        if (activeTokens.size > 0 || generationHookActive) {
          audioYielded = true;
        }
      });
    }

    if (!audioEl.getAttribute('src')) {
      audioEl.src = audioBlobUrl;
    }

    if (audioEl.paused) {
      const playPromise = audioEl.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          audioYielded = true;
        });
      }
    }

    if ('mediaSession' in navigator) {
      try {
        if (typeof MediaMetadata !== 'undefined') {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: '正在后台生成回复...',
            artist: 'SillyTavern · st-bg-keeper',
            album: 'Background Keepalive',
          });
        }
        navigator.mediaSession.playbackState = 'playing';
        navigator.mediaSession.setActionHandler('pause', () => {
          audioYielded = true;
          audioEl?.pause();
        });
      } catch {
        // ignore unsupported MediaSession handlers
      }
    }
  };

  const releaseMediaKeepalive = () => {
    if (audioEl) {
      try {
        audioEl.pause();
        audioEl.removeAttribute('src');
        audioEl.load();
      } catch {
        // ignore
      }
    }
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.playbackState = 'none';
        navigator.mediaSession.metadata = null;
      } catch {
        // ignore
      }
    }
    audioYielded = false;
  };

  const sync = () => {
    const settings = getSettings();
    const shouldHold = settings.enabled && (activeTokens.size > 0 || generationHookActive);

    if (shouldHold) {
      if (releaseTimer) {
        clearTimeout(releaseTimer);
        releaseTimer = null;
      }
      if (settings.useWebLock) acquireWebLock();
      else releaseWebLock();

      if (settings.useAudioKeepalive && !audioYielded) acquireMediaKeepalive();
      else if (!settings.useAudioKeepalive) releaseMediaKeepalive();
    } else {
      releaseWebLock();
      releaseMediaKeepalive();
    }
  };

  const scheduleHookWatchdog = () => {
    if (hookWatchdogTimer) {
      clearTimeout(hookWatchdogTimer);
      hookWatchdogTimer = null;
    }
    if (generationHookActive && activeTokens.size === 0) {
      hookWatchdogTimer = setTimeout(() => {
        hookWatchdogTimer = null;
        if (activeTokens.size === 0 && generationHookActive) {
          generationHookActive = false;
          sync();
        }
      }, HOOK_WATCHDOG_MS);
    }
  };

  return {
    begin(token) {
      clearTimers();
      activeTokens.add(token);
      sync();
    },
    end(token, immediate = false) {
      activeTokens.delete(token);
      if (activeTokens.size > 0) return;

      if (immediate) {
        generationHookActive = false;
        clearTimers();
        sync();
        return;
      }

      // Brief grace window bridges multi-round functionCall / JS-Slash-Runner tool gaps
      if (releaseTimer) clearTimeout(releaseTimer);
      releaseTimer = setTimeout(() => {
        releaseTimer = null;
        if (activeTokens.size === 0 && !generationHookActive) {
          sync();
        } else {
          scheduleHookWatchdog();
        }
      }, TOOL_HANDOFF_GRACE_MS);
    },
    setGenerationEventActive(active) {
      generationHookActive = Boolean(active);
      if (active) {
        if (releaseTimer) {
          clearTimeout(releaseTimer);
          releaseTimer = null;
        }
        sync();
        scheduleHookWatchdog();
      } else {
        if (hookWatchdogTimer) {
          clearTimeout(hookWatchdogTimer);
          hookWatchdogTimer = null;
        }
        if (activeTokens.size === 0) {
          clearTimers();
          sync();
        }
      }
    },
    releaseIfIdle() {
      if (activeTokens.size === 0 && !generationHookActive) {
        clearTimers();
        sync();
      }
    },
    refreshSettings() {
      sync();
    },
    isAudioYielded() {
      return audioYielded;
    },
  };
}

function saveActiveJobRecord(record) {
  try {
    if (!record) {
      localStorage.removeItem(ACTIVE_JOB_STORAGE_KEY);
    } else {
      localStorage.setItem(ACTIVE_JOB_STORAGE_KEY, JSON.stringify(record));
    }
  } catch {
    // ignore storage quota errors
  }
}

function loadActiveJobRecord() {
  try {
    const raw = localStorage.getItem(ACTIVE_JOB_STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function getCurrentChatKey(ctx) {
  if (!ctx) return '';
  const charPart = ctx.characterId ?? ctx.groupId ?? 'unknown';
  const chatPart = ctx.chatId ?? '';
  return `${charPart}::${chatPart}`;
}

function parseSseBlock(block) {
  const lines = block.split(/\r?\n/);
  let event = 'message';
  let id = null;
  const dataLines = [];

  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    const val = colonIdx === -1 ? '' : line.slice(colonIdx + 1).replace(/^ /, '');
    if (field === 'event') event = val;
    else if (field === 'id') id = val;
    else if (field === 'data') dataLines.push(val);
  }

  return {
    event,
    id,
    data: dataLines.join('\n'),
  };
}

/**
 * Consumes a /jobs/:id/stream SSE response in O(N) time and emits parsed event
 * batches per network read so burst replays can be coalesced without DOM thrashing.
 */
async function readKeeperSseStream(response, onBatch, onBytesReceived) {
  if (!response.body) {
    throw new Error('Keeper stream response has no body');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const flushComplete = () => {
    const events = [];
    let cursor = 0;

    while (cursor < buffer.length) {
      const lfIdx = buffer.indexOf('\n\n', cursor);
      const crlfIdx = buffer.indexOf('\r\n\r\n', cursor);
      let splitAt = -1;
      let delimLen = 0;

      if (lfIdx !== -1 && (crlfIdx === -1 || lfIdx < crlfIdx)) {
        splitAt = lfIdx;
        delimLen = 2;
      } else if (crlfIdx !== -1) {
        splitAt = crlfIdx;
        delimLen = 4;
      }

      if (splitAt === -1) break;
      const block = buffer.slice(cursor, splitAt);
      cursor = splitAt + delimLen;

      const parsed = parseSseBlock(block);
      if (parsed.data) {
        events.push(parsed);
      }
    }

    if (cursor > 0) {
      buffer = buffer.slice(cursor);
    }

    if (events.length > 0) {
      onBatch(events);
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      buffer += decoder.decode();
      flushComplete();
      if (buffer.trim()) {
        const parsed = parseSseBlock(buffer);
        if (parsed.data) onBatch([parsed]);
      }
      break;
    }
    if (value && value.length > 0) {
      onBytesReceived?.();
      buffer += decoder.decode(value, { stream: true });
      flushComplete();
    }
  }
}

function waitForVisibilityOrTimeout(ms) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('online', onOnline);
      resolve();
    };
    const onVis = () => {
      if (document.visibilityState === 'visible') finish();
    };
    const onOnline = () => finish();
    const timer = setTimeout(finish, ms);

    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('online', onOnline);
  });
}

async function extractRequestDetails(input, init) {
  const headers = {};
  const addHeaders = (h) => {
    if (!h) return;
    if (typeof Headers !== 'undefined' && h instanceof Headers) {
      h.forEach((v, k) => {
        headers[k] = v;
      });
    } else if (Array.isArray(h)) {
      for (const [k, v] of h) headers[k] = v;
    } else if (typeof h === 'object') {
      for (const [k, v] of Object.entries(h)) {
        if (v !== undefined && v !== null) headers[k] = String(v);
      }
    }
  };

  let bodyText = '';
  if (typeof Request !== 'undefined' && input instanceof Request) {
    addHeaders(input.headers);
    addHeaders(init?.headers);
    if (init?.body !== undefined && init?.body !== null) {
      bodyText = typeof init.body === 'string' ? init.body : String(init.body);
    } else if (input.body) {
      bodyText = await input.clone().text();
    }
  } else {
    addHeaders(init?.headers);
    if (init?.body !== undefined && init?.body !== null) {
      bodyText = typeof init.body === 'string' ? init.body : String(init.body);
    }
  }

  return { headers, bodyText };
}

/**
 * Extracts readable assistant text + tool-call summary from raw buffered SSE/JSON frames
 * for page-reload recovery preview or direct chat insertion.
 */
export function reconstructTextFromRawPayload(rawStream, isSSE) {
  if (!rawStream) return { text: '', toolCalls: [] };

  const textParts = [];
  const toolCalls = [];

  const collectFromJson = (obj) => {
    if (!obj || typeof obj !== 'object') return;

    // OpenAI streaming & non-streaming
    if (Array.isArray(obj.choices)) {
      for (const choice of obj.choices) {
        const delta = choice?.delta;
        const msg = choice?.message;
        if (typeof delta?.content === 'string') textParts.push(delta.content);
        if (typeof msg?.content === 'string') textParts.push(msg.content);
        if (typeof choice?.text === 'string') textParts.push(choice.text);
        if (Array.isArray(delta?.tool_calls)) {
          for (const tc of delta.tool_calls) {
            if (tc?.function?.name) toolCalls.push(tc.function.name);
          }
        }
        if (Array.isArray(msg?.tool_calls)) {
          for (const tc of msg.tool_calls) {
            if (tc?.function?.name) toolCalls.push(tc.function.name);
          }
        }
      }
    }

    // Gemini streaming & non-streaming
    if (Array.isArray(obj.candidates)) {
      for (const cand of obj.candidates) {
        const parts = cand?.content?.parts;
        if (Array.isArray(parts)) {
          for (const part of parts) {
            if (typeof part?.text === 'string' && !part.thought) {
              textParts.push(part.text);
            }
            if (part?.functionCall?.name) {
              toolCalls.push(part.functionCall.name);
            }
          }
        }
      }
    }

    // Claude Messages API streaming & non-streaming
    if (obj.type === 'content_block_delta' && obj.delta?.type === 'text_delta') {
      if (typeof obj.delta.text === 'string') textParts.push(obj.delta.text);
    }
    if (obj.type === 'content_block_start' && obj.content_block?.type === 'tool_use') {
      if (obj.content_block?.name) toolCalls.push(obj.content_block.name);
    }
    if (Array.isArray(obj.content)) {
      for (const block of obj.content) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text);
        } else if (block?.type === 'tool_use' && block.name) {
          toolCalls.push(block.name);
        }
      }
    }

    // Kobold / Text completion
    if (Array.isArray(obj.results) && typeof obj.results[0]?.text === 'string') {
      textParts.push(obj.results[0].text);
    }
  };

  if (!isSSE) {
    try {
      collectFromJson(JSON.parse(rawStream));
    } catch {
      return { text: rawStream, toolCalls: [] };
    }
    return {
      text: textParts.join(''),
      toolCalls: Array.from(new Set(toolCalls)),
    };
  }

  const lines = rawStream.split(/\r?\n/);
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      collectFromJson(JSON.parse(payload));
    } catch {
      // ignore non-JSON SSE keepalive lines
    }
  }

  return {
    text: textParts.join(''),
    toolCalls: Array.from(new Set(toolCalls)),
  };
}

function initExtension() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.__stBgKeeperInitialized) return;
  window.__stBgKeeperInitialized = true;

  const extensionBaseUrl = new URL('.', import.meta.url).href;
  const originalFetch = window.fetch.bind(window);
  let isPageUnloading = false;

  window.addEventListener('pagehide', () => {
    isPageUnloading = true;
  });
  window.addEventListener('beforeunload', () => {
    isPageUnloading = true;
  });

  const getContext = () => window.SillyTavern?.getContext?.() || null;

  const getSettings = () => {
    const ctx = getContext();
    if (!ctx) return { ...DEFAULT_SETTINGS };
    if (!ctx.extensionSettings[EXTENSION_KEY]) {
      ctx.extensionSettings[EXTENSION_KEY] = { ...DEFAULT_SETTINGS };
    }
    const target = ctx.extensionSettings[EXTENSION_KEY];
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
      if (target[k] === undefined) target[k] = v;
    }
    return target;
  };

  const keepalive = createKeepaliveManager(getSettings);

  const buildKeeperHeaders = (extra = {}) => {
    const ctx = getContext();
    const base = typeof ctx?.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {};
    return {
      'Content-Type': 'application/json',
      ...base,
      ...extra,
    };
  };

  async function handleInterceptedGeneration(targetUrl, input, init) {
    const settings = getSettings();
    const token = Symbol('bg-keeper-job');
    // Activate keepalive synchronously inside the user-gesture window before any await
    keepalive.begin(token);

    let jobId = null;
    let clientAborted = false;
    let streamController = null;
    let activeAbortSignal = init?.signal || (typeof Request !== 'undefined' && input instanceof Request ? input.signal : null);

    const requestAbortToBackend = () => {
      if (!jobId) return;
      void originalFetch(`${PLUGIN_API_BASE}/jobs/${jobId}/abort`, {
        method: 'POST',
        headers: buildKeeperHeaders(),
      }).catch(() => {});
    };

    const onCallerAbort = () => {
      if (isPageUnloading) return; // Passive unload/reload must NOT kill backend job
      clientAborted = true;
      requestAbortToBackend();
      keepalive.end(token, true);
      if (streamController) {
        try {
          streamController.error(new DOMException('The operation was aborted.', 'AbortError'));
        } catch {
          // ignore
        }
      }
    };

    if (activeAbortSignal) {
      if (activeAbortSignal.aborted) {
        keepalive.end(token, true);
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
      activeAbortSignal.addEventListener('abort', onCallerAbort, { once: true });
    }

    try {
      const ctx = getContext();
      const chatKey = getCurrentChatKey(ctx);
      const { headers, bodyText } = await extractRequestDetails(input, init);

      const createRes = await originalFetch(`${PLUGIN_API_BASE}/generate`, {
        method: 'POST',
        headers: buildKeeperHeaders(),
        body: JSON.stringify({
          targetUrl,
          headers,
          payload: bodyText,
          chatKey,
          meta: {
            characterName: ctx?.name2 || '',
            startedAt: Date.now(),
          },
        }),
      });

      if (!createRes.ok) {
        // Backend server-plugin not installed or unavailable: seamless fallback to direct fetch
        try {
          return await originalFetch(input, init);
        } finally {
          if (activeAbortSignal) activeAbortSignal.removeEventListener('abort', onCallerAbort);
          keepalive.end(token, false);
        }
      }

      const created = await createRes.json();
      jobId = created.jobId;

      saveActiveJobRecord({
        jobId,
        chatKey,
        targetUrl,
        startedAt: Date.now(),
        lastSeq: 0,
        status: 'running',
      });

      if (clientAborted) {
        requestAbortToBackend();
        throw new DOMException('The operation was aborted.', 'AbortError');
      }

      const encoder = new TextEncoder();
      let lastSeq = 0;
      let lastSavedAt = Date.now();
      let resolvedMeta = false;
      let resolveInitialResponse;
      let rejectInitialResponse;

      const persistProgress = (force = false) => {
        const now = Date.now();
        if (!force && now - lastSavedAt < STORAGE_SAVE_THROTTLE_MS) return;
        lastSavedAt = now;
        saveActiveJobRecord({
          jobId,
          chatKey,
          targetUrl,
          startedAt: now,
          lastSeq,
          status: 'running',
        });
      };

      const initialResponsePromise = new Promise((resolve, reject) => {
        resolveInitialResponse = resolve;
        rejectInitialResponse = reject;
      });

      const readable = new ReadableStream({
        start(controller) {
          streamController = controller;

          const pump = async () => {
            const deadline = Date.now() + MAX_RECONNECT_WINDOW_MS;
            let backoffMs = 600;
            let doneReceived = false;

            while (!doneReceived && !clientAborted && Date.now() < deadline) {
              const streamFetchAbort = new AbortController();
              let lastBytesAt = Date.now();
              let staleReason = null;

              const onVisibility = () => {
                if (document.visibilityState === 'hidden') {
                  persistProgress(true);
                } else if (document.visibilityState === 'visible') {
                  if (Date.now() - lastBytesAt > STALE_STREAM_ON_VISIBLE_MS) {
                    staleReason = 'visibility-stale';
                    streamFetchAbort.abort();
                  }
                }
              };

              const onCallerAbortAbortStream = () => {
                if (!isPageUnloading) streamFetchAbort.abort();
              };

              const watchdogTimer = setInterval(() => {
                if (
                  document.visibilityState === 'visible' &&
                  Date.now() - lastBytesAt > STALE_STREAM_WATCHDOG_MS
                ) {
                  staleReason = 'watchdog-stale';
                  streamFetchAbort.abort();
                }
              }, 5000);

              document.addEventListener('visibilitychange', onVisibility);
              activeAbortSignal?.addEventListener('abort', onCallerAbortAbortStream, {
                once: true,
              });

              try {
                const streamRes = await originalFetch(
                  `${PLUGIN_API_BASE}/jobs/${jobId}/stream?lastSeq=${lastSeq}`,
                  {
                    method: 'GET',
                    headers: buildKeeperHeaders(),
                    signal: streamFetchAbort.signal,
                  },
                );

                if (!streamRes.ok) {
                  if (streamRes.status === 404) {
                    throw new Error(`st-bg-keeper job ${jobId} expired or not found`);
                  }
                  throw new Error(`st-bg-keeper stream HTTP ${streamRes.status}`);
                }

                backoffMs = 600;

                await readKeeperSseStream(
                  streamRes,
                  (events) => {
                    if (clientAborted) return;

                    let coalescedRaw = '';

                    const flushCoalesced = () => {
                      if (!coalescedRaw) return;
                      controller.enqueue(encoder.encode(coalescedRaw));
                      coalescedRaw = '';
                    };

                    for (const evt of events) {
                      if (evt.event === 'keeper_meta') {
                        const meta = JSON.parse(evt.data);
                        if (!resolvedMeta) {
                          resolvedMeta = true;
                          const responseHeaders = new Headers(meta.upstreamHeaders || {});
                          resolveInitialResponse(
                            new Response(readable, {
                              status: meta.upstreamStatus || 200,
                              headers: responseHeaders,
                            }),
                          );
                        }
                      } else if (evt.event === 'keeper_chunk') {
                        const chunk = JSON.parse(evt.data);
                        if (typeof chunk.seq === 'number' && chunk.seq > lastSeq) {
                          lastSeq = chunk.seq;
                          if (typeof chunk.raw === 'string' && chunk.raw.length > 0) {
                            coalescedRaw += chunk.raw;
                          }
                        }
                      } else if (evt.event === 'keeper_done') {
                        flushCoalesced();
                        doneReceived = true;
                      }
                    }

                    flushCoalesced();
                    persistProgress(false);
                  },
                  () => {
                    lastBytesAt = Date.now();
                  },
                );
              } catch (err) {
                if (clientAborted) return;
                const msg = err instanceof Error ? err.message : String(err);
                if (msg.includes('expired or not found')) {
                  if (!resolvedMeta) rejectInitialResponse(err);
                  else controller.error(err);
                  return;
                }
                if (staleReason) {
                  // Immediately reconnect without delay when recovering a stale background socket
                  backoffMs = 600;
                  continue;
                }
                // Transient disconnect / Android Chrome background freeze: wait for foreground or backoff, never fail the stream!
                await waitForVisibilityOrTimeout(backoffMs);
                backoffMs = Math.min(backoffMs * 1.6, 5000);
              } finally {
                clearInterval(watchdogTimer);
                document.removeEventListener('visibilitychange', onVisibility);
                activeAbortSignal?.removeEventListener('abort', onCallerAbortAbortStream);
              }
            }

            if (activeAbortSignal) {
              activeAbortSignal.removeEventListener('abort', onCallerAbort);
            }

            if (clientAborted) {
              keepalive.end(token, true);
              return;
            }

            saveActiveJobRecord(null);
            keepalive.end(token, false);

            if (doneReceived) {
              try {
                controller.close();
              } catch {
                // ignore if already closed
              }
            } else {
              const timeoutErr = new Error('st-bg-keeper stream reconnect timeout');
              if (!resolvedMeta) rejectInitialResponse(timeoutErr);
              else controller.error(timeoutErr);
            }
          };

          void pump();
        },
        cancel() {
          // If SillyTavern cancels reading the Response stream manually
          if (!isPageUnloading && activeAbortSignal?.aborted) {
            clientAborted = true;
            requestAbortToBackend();
          }
          if (activeAbortSignal) {
            activeAbortSignal.removeEventListener('abort', onCallerAbort);
          }
          keepalive.end(token, false);
        },
      });

      return await initialResponsePromise;
    } catch (err) {
      if (activeAbortSignal) {
        activeAbortSignal.removeEventListener('abort', onCallerAbort);
      }
      keepalive.end(token, clientAborted);
      throw err;
    }
  }

  // Lightweight window.fetch wrapper: POST fast-path ensures GET/static assets incur near-zero overhead
  window.fetch = function stBgKeeperFetch(input, init) {
    const quickMethod = init?.method || (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET');
    if (typeof quickMethod !== 'string' || quickMethod.toUpperCase() !== 'POST') {
      return originalFetch(input, init);
    }

    const settings = getSettings();
    if (!settings.enabled) {
      return originalFetch(input, init);
    }

    const matchedPath = shouldInterceptGenerationRequest(input, init);
    if (!matchedPath) {
      return originalFetch(input, init);
    }

    return handleInterceptedGeneration(matchedPath, input, init);
  };

  async function mountSettingsPanel() {
    const container =
      document.getElementById('extensions_settings') ||
      document.getElementById('extensions_settings2');
    if (!container || document.getElementById('st_bg_keeper_settings')) return;

    try {
      const res = await originalFetch(`${extensionBaseUrl}settings.html`);
      if (!res.ok) return;
      const html = await res.text();
      container.insertAdjacentHTML('beforeend', html);
    } catch {
      return;
    }

    const root = document.getElementById('st_bg_keeper_settings');
    if (!root) return;

    const bindCheckbox = (id, key) => {
      const el = document.getElementById(id);
      if (!el) return;
      const settings = getSettings();
      el.checked = Boolean(settings[key]);
      el.addEventListener('change', () => {
        const current = getSettings();
        current[key] = el.checked;
        getContext()?.saveSettingsDebounced?.();
        keepalive.refreshSettings();
      });
    };

    bindCheckbox('st_bg_keeper_enabled', 'enabled');
    bindCheckbox('st_bg_keeper_weblock', 'useWebLock');
    bindCheckbox('st_bg_keeper_audio', 'useAudioKeepalive');
    bindCheckbox('st_bg_keeper_recovery', 'autoRecoverOnReload');

    const statusBox = document.getElementById('st_bg_keeper_status_box');
    const checkBtn = document.getElementById('st_bg_keeper_check_btn');
    const clearBtn = document.getElementById('st_bg_keeper_clear_btn');

    const checkBackendHealth = async () => {
      if (!statusBox) return;
      statusBox.textContent = '正在检测 Termux 后端插件...';
      statusBox.removeAttribute('data-state');
      try {
        const res = await originalFetch(`${PLUGIN_API_BASE}/health`, {
          headers: buildKeeperHeaders(),
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = await res.json();
        statusBox.dataset.state = 'ok';
        statusBox.textContent = `后端插件已就绪 (v${data.version}) · 运行中任务: ${data.activeJobs} · 缓冲任务: ${data.totalBufferedJobs}`;
      } catch (err) {
        statusBox.dataset.state = 'error';
        statusBox.textContent = `未检测到后端插件 (${err instanceof Error ? err.message : String(err)})，当前将自动退化为直连模式。请确认已将 server-plugin 软链接至 plugins/st-bg-keeper。`;
      }
    };

    checkBtn?.addEventListener('click', checkBackendHealth);
    clearBtn?.addEventListener('click', () => {
      saveActiveJobRecord(null);
      if (statusBox) {
        statusBox.dataset.state = 'ok';
        statusBox.textContent = '已清除本地未完成任务缓存记录。';
      }
    });
  }

  async function fetchFullJobPayload(jobId) {
    let rawChunks = '';
    let isSSE = true;
    const deadline = Date.now() + 3 * 60 * 1000;
    let lastSeq = 0;

    while (Date.now() < deadline) {
      let done = false;
      const res = await originalFetch(`${PLUGIN_API_BASE}/jobs/${jobId}/stream?lastSeq=${lastSeq}`, {
        headers: buildKeeperHeaders(),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      await readKeeperSseStream(res, (events) => {
        for (const evt of events) {
          if (evt.event === 'keeper_meta') {
            const meta = JSON.parse(evt.data);
            isSSE = Boolean(meta.isSSE);
          } else if (evt.event === 'keeper_chunk') {
            const chunk = JSON.parse(evt.data);
            if (chunk.seq > lastSeq) {
              lastSeq = chunk.seq;
              rawChunks += chunk.raw || '';
            }
          } else if (evt.event === 'keeper_done') {
            done = true;
          }
        }
      });

      if (done) break;
      await waitForVisibilityOrTimeout(1000);
    }

    return { rawChunks, isSSE };
  }

  async function checkPendingRecovery() {
    const settings = getSettings();
    if (!settings.enabled || !settings.autoRecoverOnReload) return;

    const saved = loadActiveJobRecord();
    if (!saved?.jobId) return;

    try {
      const statusRes = await originalFetch(`${PLUGIN_API_BASE}/jobs/${saved.jobId}/status`, {
        headers: buildKeeperHeaders(),
      });
      if (!statusRes.ok) {
        saveActiveJobRecord(null);
        return;
      }
      const { job } = await statusRes.json();
      if (!job || (job.status === 'aborted' && job.lastSeq === 0)) {
        saveActiveJobRecord(null);
        return;
      }

      const ctx = getContext();
      const statusText =
        job.status === 'running'
          ? '后端仍在继续生成中，点击恢复可等待并取回完整内容。'
          : `后端已完成缓冲（共 ${job.lastSeq} 帧），可立即恢复以免重算 Token。`;

      if (typeof ctx?.callGenericPopup === 'function' && ctx?.POPUP_TYPE) {
        const container = document.createElement('div');
        container.innerHTML = `
          <div style="text-align:left;line-height:1.5;">
            <p><strong>检测到上次页面中断前的 AI 生成任务</strong></p>
            <p style="opacity:0.85;font-size:0.9em;">${statusText}</p>
            <div id="st_bgk_recover_preview" style="max-height:220px;overflow:auto;padding:8px;border:1px solid rgba(127,127,127,0.35);border-radius:6px;margin-top:8px;white-space:pre-wrap;font-size:0.9em;">正在从后端读取已缓冲数据...</div>
          </div>
        `;

        let recoveredText = '';
        void (async () => {
          try {
            const { rawChunks, isSSE } = await fetchFullJobPayload(saved.jobId);
            const extracted = reconstructTextFromRawPayload(rawChunks, isSSE);
            recoveredText = extracted.text;
            const previewEl = container.querySelector('#st_bgk_recover_preview');
            if (previewEl) {
              const toolNote =
                extracted.toolCalls.length > 0
                  ? `\n\n[包含工具调用: ${extracted.toolCalls.join(', ')}]`
                  : '';
              previewEl.textContent = (recoveredText || '(无文本输出，可能仅包含工具调用或错误)') + toolNote;
            }
          } catch (err) {
            const previewEl = container.querySelector('#st_bgk_recover_preview');
            if (previewEl) {
              previewEl.textContent = `读取失败: ${err instanceof Error ? err.message : String(err)}`;
            }
          }
        })();

        const confirmed = await ctx.callGenericPopup(container, ctx.POPUP_TYPE.CONFIRM, '', {
          okButton: '插入当前对话',
          cancelButton: '忽略并清除',
        });

        saveActiveJobRecord(null);

        if (confirmed && recoveredText && Array.isArray(ctx.chat)) {
          const message = {
            name: ctx.name2 || 'Assistant',
            is_user: false,
            is_system: false,
            send_date: new Date().toISOString(),
            mes: recoveredText,
            extra: { st_bg_keeper_recovered: true },
          };
          ctx.chat.push(message);
          if (typeof ctx.addOneMessage === 'function') {
            ctx.addOneMessage(message);
          }
          if (typeof ctx.saveChat === 'function') {
            await ctx.saveChat();
          }
        }
      } else {
        window.toastr?.info?.(
          `st-bg-keeper: 检测到可恢复生成任务 (${saved.jobId.slice(0, 8)})，${statusText}`,
        );
      }
    } catch {
      // ignore network error on startup check
    }
  }

  function bindLifecycleEvents() {
    const ctx = getContext();
    if (!ctx?.eventSource || !ctx?.event_types) return;

    const { eventSource, event_types } = ctx;

    eventSource.on(event_types.GENERATION_STARTED, () => {
      keepalive.setGenerationEventActive(true);
    });
    eventSource.on(event_types.GENERATION_ENDED, () => {
      keepalive.setGenerationEventActive(false);
    });
    eventSource.on(event_types.GENERATION_STOPPED, () => {
      keepalive.setGenerationEventActive(false);
    });
    eventSource.on(event_types.APP_READY, () => {
      void mountSettingsPanel();
      void checkPendingRecovery();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        keepalive.releaseIfIdle();
      }
    });
  }

  const boot = () => {
    void mountSettingsPanel();
    bindLifecycleEvents();
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}

initExtension();
