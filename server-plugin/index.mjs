import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

export const info = {
  id: 'st-bg-keeper',
  name: 'ST Background Keeper',
  description:
    'Background generation proxy & lossless SSE seq buffer for SillyTavern (Android Chrome + Termux).',
};

const DEFAULT_JOB_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_JOBS = 50;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 20 * 60 * 1000;
const KEEPALIVE_PING_MS = 15 * 1000;

const ALLOWED_GENERATION_EXACT = new Set([
  '/api/backends/chat-completions/generate',
  '/api/backends/text-completions/generate',
  '/api/backends/kobold/generate',
  '/api/backends/novelai/generate',
  '/api/backends/google/generate',
  '/api/horde/generate-text',
]);

const ALLOWED_GENERATION_REGEX = /^\/api\/backends\/[a-z0-9_-]+\/generate$/i;

const BLOCKED_PREFIXES = [
  '/api/plugins/',
  '/api/extensions/',
  '/api/characters/',
  '/api/chats/',
  '/api/settings/',
  '/api/backgrounds/',
];

const HOP_BY_HOP_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
  'accept-encoding',
]);

/**
 * Validates that targetUrl is a safe internal SillyTavern generation endpoint.
 * Prevents SSRF and ensures non-generation routes are never proxied.
 */
export function isAllowedGenerationPath(targetUrl) {
  if (typeof targetUrl !== 'string') return false;
  const trimmed = targetUrl.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return false;
  }

  let pathname;
  try {
    const parsed = new URL(trimmed, 'http://127.0.0.1');
    if (parsed.origin !== 'http://127.0.0.1') return false;
    pathname = parsed.pathname;
  } catch {
    return false;
  }

  if (pathname.includes('..')) return false;

  for (const prefix of BLOCKED_PREFIXES) {
    if (pathname.startsWith(prefix)) return false;
  }

  if (ALLOWED_GENERATION_EXACT.has(pathname)) return true;
  if (ALLOWED_GENERATION_REGEX.test(pathname)) return true;
  return false;
}

/**
 * Extracts complete raw SSE frames (delimited by \r\n\r\n or \n\n) without
 * parsing, mutating, or re-serializing JSON payloads. Preserves exact bytes/chars
 * including OpenAI delta.tool_calls, Gemini functionCall/thoughtSignature, and
 * Claude tool_use/input_json_delta.
 */
export function extractCompleteSseFrames(buffer) {
  const frames = [];
  let cursor = 0;

  while (cursor < buffer.length) {
    const lfIndex = buffer.indexOf('\n\n', cursor);
    const crlfIndex = buffer.indexOf('\r\n\r\n', cursor);

    let splitAt = -1;
    let delimLen = 0;

    if (lfIndex !== -1 && (crlfIndex === -1 || lfIndex < crlfIndex)) {
      splitAt = lfIndex;
      delimLen = 2;
    } else if (crlfIndex !== -1) {
      splitAt = crlfIndex;
      delimLen = 4;
    }

    if (splitAt === -1) break;

    const end = splitAt + delimLen;
    frames.push(buffer.slice(cursor, end));
    cursor = end;
  }

  return {
    frames,
    remaining: buffer.slice(cursor),
  };
}

/**
 * Resolves the loopback internal URL for SillyTavern's own Express server.
 */
export function buildInternalBaseUrl(req) {
  const override = process.env.ST_BG_KEEPER_UPSTREAM_URL;
  if (override) {
    return override.replace(/\/+$/, '');
  }

  const localPort = req?.socket?.localPort || process.env.PORT;
  if (localPort) {
    const proto = req?.socket?.encrypted ? 'https' : 'http';
    return `${proto}://127.0.0.1:${localPort}`;
  }

  const host = req?.headers?.host;
  if (host) {
    const proto = req?.socket?.encrypted ? 'https' : 'http';
    return `${proto}://${host}`;
  }

  return 'http://127.0.0.1:8000';
}

/**
 * Builds clean upstream headers, forwarding session/CSRF headers while dropping
 * hop-by-hop headers.
 */
export function filterForwardHeaders(reqHeaders = {}, extraHeaders = {}) {
  const result = {};

  const apply = (source) => {
    if (!source || typeof source !== 'object') return;
    for (const [rawKey, rawVal] of Object.entries(source)) {
      if (rawVal === undefined || rawVal === null) continue;
      const key = rawKey.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(key)) continue;
      if (Array.isArray(rawVal)) {
        result[key] = rawVal.join('; ');
      } else {
        result[key] = String(rawVal);
      }
    }
  };

  apply(reqHeaders);
  apply(extraHeaders);

  if (!result['content-type']) {
    result['content-type'] = 'application/json';
  }
  result['accept-encoding'] = 'identity';

  return result;
}

/**
 * Creates an in-memory job buffer store with TTL eviction and bounded capacity.
 */
export function createJobStore({
  ttlMs = DEFAULT_JOB_TTL_MS,
  maxJobs = DEFAULT_MAX_JOBS,
} = {}) {
  const jobs = new Map();

  function cleanup(now = Date.now()) {
    for (const [id, job] of jobs.entries()) {
      if (job.status !== 'running' && job.finishedAt && now - job.finishedAt > ttlMs) {
        jobs.delete(id);
      }
    }

    if (jobs.size > maxJobs) {
      const finished = Array.from(jobs.values())
        .filter((j) => j.status !== 'running')
        .sort((a, b) => (a.finishedAt || a.createdAt) - (b.finishedAt || b.createdAt));

      for (const job of finished) {
        if (jobs.size <= maxJobs) break;
        jobs.delete(job.id);
      }
    }
  }

  function createJob({ targetUrl, chatKey = '', meta = null }) {
    cleanup();
    const id = crypto.randomUUID();
    const now = Date.now();
    const job = {
      id,
      status: 'running',
      targetUrl,
      chatKey: typeof chatKey === 'string' ? chatKey : '',
      meta: meta && typeof meta === 'object' ? meta : null,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
      upstreamStatus: null,
      upstreamHeaders: {},
      isSSE: false,
      frames: [],
      lastSeq: 0,
      error: null,
      abortController: new AbortController(),
      emitter: new EventEmitter(),
    };
    job.emitter.setMaxListeners(50);
    jobs.set(id, job);
    return job;
  }

  function appendFrame(job, raw) {
    if (!raw) return null;
    const seq = job.lastSeq + 1;
    const frame = { seq, raw };
    job.frames.push(frame);
    job.lastSeq = seq;
    job.updatedAt = Date.now();
    job.emitter.emit('frame', frame);
    return frame;
  }

  function finishJob(job, status, error = null) {
    if (job.status !== 'running') return;
    job.status = status;
    job.error = error;
    job.finishedAt = Date.now();
    job.updatedAt = job.finishedAt;
    job.emitter.emit('done', {
      status: job.status,
      lastSeq: job.lastSeq,
      error: job.error,
    });
  }

  function getJob(id) {
    return jobs.get(id) || null;
  }

  function listJobs(chatKey = null) {
    cleanup();
    const list = [];
    for (const job of jobs.values()) {
      if (chatKey && job.chatKey !== chatKey) continue;
      list.push(serializeJobSummary(job));
    }
    list.sort((a, b) => b.createdAt - a.createdAt);
    return list;
  }

  function abortAll() {
    for (const job of jobs.values()) {
      if (job.status === 'running') {
        try {
          job.abortController.abort(new Error('Plugin shutdown'));
        } catch {
          // ignore
        }
        finishJob(job, 'aborted', 'Plugin shutdown');
      }
    }
  }

  return {
    jobs,
    cleanup,
    createJob,
    appendFrame,
    finishJob,
    getJob,
    listJobs,
    abortAll,
  };
}

export function serializeJobSummary(job) {
  return {
    id: job.id,
    status: job.status,
    targetUrl: job.targetUrl,
    chatKey: job.chatKey,
    meta: job.meta,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    finishedAt: job.finishedAt,
    upstreamStatus: job.upstreamStatus,
    upstreamHeaders: job.upstreamHeaders,
    isSSE: job.isSSE,
    lastSeq: job.lastSeq,
    error: job.error,
  };
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    if (Object.keys(req.body).length > 0) {
      return req.body;
    }
  }
  if (typeof req.body === 'string' && req.body.length > 0) {
    return JSON.parse(req.body);
  }

  const chunks = [];
  let totalBytes = 0;
  const MAX_BYTES = 64 * 1024 * 1024;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BYTES) {
      throw new Error('Request payload too large');
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function pickSafeResponseHeaders(headers) {
  const out = {};
  if (!headers) return out;
  const allow = ['content-type', 'cache-control', 'x-ratelimit-remaining', 'retry-after'];
  for (const name of allow) {
    const val = headers.get(name);
    if (val) out[name] = val;
  }
  return out;
}

async function runUpstreamJob({ store, job, internalUrl, forwardHeaders, bodyString, fetchImpl }) {
  const timeoutId = setTimeout(() => {
    if (job.status === 'running') {
      job.abortController.abort(new Error('Upstream generation timeout'));
    }
  }, DEFAULT_UPSTREAM_TIMEOUT_MS);
  if (typeof timeoutId.unref === 'function') timeoutId.unref();

  try {
    const upstreamRes = await fetchImpl(internalUrl, {
      method: 'POST',
      headers: forwardHeaders,
      body: bodyString,
      signal: job.abortController.signal,
    });

    job.upstreamStatus = upstreamRes.status;
    job.upstreamHeaders = pickSafeResponseHeaders(upstreamRes.headers);
    const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
    job.isSSE = contentType.includes('text/event-stream');
    job.updatedAt = Date.now();
    job.emitter.emit('headers');

    if (!upstreamRes.body) {
      const text = await upstreamRes.text();
      if (text) {
        store.appendFrame(job, text);
      }
      store.finishJob(job, 'completed', null);
      return;
    }

    const reader = upstreamRes.body.getReader();
    const decoder = new TextDecoder('utf-8');

    if (job.isSSE) {
      let pendingBuffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          const tail = decoder.decode();
          pendingBuffer += tail;
          const { frames, remaining } = extractCompleteSseFrames(pendingBuffer);
          for (const frame of frames) {
            store.appendFrame(job, frame);
          }
          if (remaining.length > 0) {
            store.appendFrame(job, remaining);
          }
          break;
        }

        if (value && value.length > 0) {
          pendingBuffer += decoder.decode(value, { stream: true });
          const { frames, remaining } = extractCompleteSseFrames(pendingBuffer);
          pendingBuffer = remaining;
          for (const frame of frames) {
            store.appendFrame(job, frame);
          }
        }
      }
    } else {
      let fullText = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          fullText += decoder.decode();
          break;
        }
        if (value && value.length > 0) {
          fullText += decoder.decode(value, { stream: true });
        }
      }
      if (fullText.length > 0) {
        store.appendFrame(job, fullText);
      }
    }

    if (job.status === 'running') {
      store.finishJob(job, 'completed', null);
    }
  } catch (err) {
    if (job.abortController.signal.aborted && job.status === 'aborted') {
      return;
    }
    const isAbort = err?.name === 'AbortError' || job.abortController.signal.aborted;
    const message = err instanceof Error ? err.message : String(err);

    if (job.upstreamStatus === null) {
      job.upstreamStatus = isAbort ? 499 : 502;
      job.upstreamHeaders = { 'content-type': 'application/json; charset=utf-8' };
      job.emitter.emit('headers');
    }

    if (isAbort) {
      store.finishJob(job, 'aborted', message || 'Aborted');
    } else {
      if (job.lastSeq === 0 && !job.isSSE) {
        store.appendFrame(
          job,
          JSON.stringify({ error: { message: `st-bg-keeper upstream error: ${message}` } }),
        );
      }
      store.finishJob(job, 'error', message);
    }
  } finally {
    clearTimeout(timeoutId);
  }
}

let activeStore = null;
let cleanupTimer = null;

export async function init(router, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const store = createJobStore();
  activeStore = store;

  const startedAt = Date.now();

  if (cleanupTimer) clearInterval(cleanupTimer);
  cleanupTimer = setInterval(() => store.cleanup(), 2 * 60 * 1000);
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

  router.get('/health', (_req, res) => {
    let activeCount = 0;
    for (const job of store.jobs.values()) {
      if (job.status === 'running') activeCount += 1;
    }
    res.json({
      ok: true,
      plugin: info.id,
      version: '1.0.0',
      activeJobs: activeCount,
      totalBufferedJobs: store.jobs.size,
      uptimeMs: Date.now() - startedAt,
    });
  });

  router.post('/generate', async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const targetUrl = body?.targetUrl;
      if (!isAllowedGenerationPath(targetUrl)) {
        res.status(400).json({
          ok: false,
          error: 'Invalid or disallowed targetUrl for st-bg-keeper',
        });
        return;
      }

      const payload = body.payload;
      const bodyString =
        typeof payload === 'string'
          ? payload
          : payload !== undefined
            ? JSON.stringify(payload)
            : '{}';

      const baseUrl = buildInternalBaseUrl(req);
      const internalUrl = `${baseUrl}${targetUrl}`;
      const forwardHeaders = filterForwardHeaders(req.headers, body.headers || {});

      const job = store.createJob({
        targetUrl,
        chatKey: body.chatKey || '',
        meta: body.meta || null,
      });

      // Detach upstream execution from this HTTP request lifecycle:
      // even if the mobile browser drops this connection, upstream continues to completion.
      void runUpstreamJob({
        store,
        job,
        internalUrl,
        forwardHeaders,
        bodyString,
        fetchImpl,
      });

      res.status(201).json({
        ok: true,
        jobId: job.id,
        status: job.status,
        streamUrl: `/api/plugins/${info.id}/jobs/${job.id}/stream`,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/jobs', (req, res) => {
    const chatKey = typeof req.query?.chatKey === 'string' ? req.query.chatKey : null;
    res.json({
      ok: true,
      jobs: store.listJobs(chatKey),
    });
  });

  router.get('/jobs/:id/status', (req, res) => {
    const job = store.getJob(req.params.id);
    if (!job) {
      res.status(404).json({ ok: false, error: 'Job not found or expired' });
      return;
    }
    res.json({
      ok: true,
      job: serializeJobSummary(job),
    });
  });

  router.get('/jobs/:id/stream', (req, res) => {
    const job = store.getJob(req.params.id);
    if (!job) {
      res.status(404).json({ ok: false, error: 'Job not found or expired' });
      return;
    }

    const rawLastSeq = Number.parseInt(String(req.query?.lastSeq ?? '0'), 10);
    const initialLastSeq = Number.isFinite(rawLastSeq) && rawLastSeq >= 0 ? rawLastSeq : 0;

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    let closed = false;
    let sentSeq = initialLastSeq;
    let metaSent = false;

    const writeSse = (eventName, dataObj, id = null) => {
      if (closed || res.writableEnded) return;
      let chunk = '';
      if (eventName) chunk += `event: ${eventName}\n`;
      if (id !== null && id !== undefined) chunk += `id: ${id}\n`;
      chunk += `data: ${JSON.stringify(dataObj)}\n\n`;
      res.write(chunk);
    };

    const sendMetaAndReplay = () => {
      if (closed || metaSent) return;
      metaSent = true;
      writeSse('keeper_meta', {
        jobId: job.id,
        status: job.status,
        upstreamStatus: job.upstreamStatus ?? 200,
        upstreamHeaders: job.upstreamHeaders,
        isSSE: job.isSSE,
        totalSeq: job.lastSeq,
      });

      for (const frame of job.frames) {
        if (frame.seq > sentSeq) {
          writeSse('keeper_chunk', { seq: frame.seq, raw: frame.raw }, frame.seq);
          sentSeq = frame.seq;
        }
      }

      if (job.status !== 'running') {
        writeSse('keeper_done', {
          status: job.status,
          lastSeq: job.lastSeq,
          error: job.error,
        });
        cleanupListeners();
        if (!res.writableEnded) res.end();
      }
    };

    const onHeaders = () => {
      sendMetaAndReplay();
    };

    const onFrame = (frame) => {
      if (closed) return;
      if (!metaSent) {
        sendMetaAndReplay();
      }
      if (frame.seq > sentSeq) {
        writeSse('keeper_chunk', { seq: frame.seq, raw: frame.raw }, frame.seq);
        sentSeq = frame.seq;
      }
    };

    const onDone = (doneInfo) => {
      if (closed) return;
      if (!metaSent) {
        sendMetaAndReplay();
        return;
      }
      writeSse('keeper_done', doneInfo);
      cleanupListeners();
      if (!res.writableEnded) res.end();
    };

    const pingInterval = setInterval(() => {
      if (closed || res.writableEnded) return;
      res.write(': keeper-ping\n\n');
    }, KEEPALIVE_PING_MS);
    if (typeof pingInterval.unref === 'function') pingInterval.unref();

    const cleanupListeners = () => {
      if (closed) return;
      closed = true;
      clearInterval(pingInterval);
      job.emitter.off('headers', onHeaders);
      job.emitter.off('frame', onFrame);
      job.emitter.off('done', onDone);
    };

    // Passive client disconnect (e.g. Android Chrome tab freeze / app switch):
    // ONLY unsubscribe this SSE reader; NEVER abort the upstream job!
    req.on('close', cleanupListeners);
    res.on('close', cleanupListeners);

    if (job.upstreamStatus !== null || job.status !== 'running') {
      sendMetaAndReplay();
    } else {
      res.write(': keeper-waiting\n\n');
      job.emitter.on('headers', onHeaders);
      job.emitter.on('frame', onFrame);
      job.emitter.on('done', onDone);
      return;
    }

    if (!closed && job.status === 'running') {
      job.emitter.on('frame', onFrame);
      job.emitter.on('done', onDone);
    }
  });

  router.post('/jobs/:id/abort', (req, res) => {
    const job = store.getJob(req.params.id);
    if (!job) {
      res.status(404).json({ ok: false, error: 'Job not found or expired' });
      return;
    }

    if (job.status === 'running') {
      store.finishJob(job, 'aborted', 'Aborted by user');
      try {
        job.abortController.abort(new Error('Aborted by user'));
      } catch {
        // ignore
      }
    }

    res.json({
      ok: true,
      jobId: job.id,
      status: job.status,
      lastSeq: job.lastSeq,
    });
  });

  return { store };
}

export async function exit() {
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
  if (activeStore) {
    activeStore.abortAll();
    activeStore = null;
  }
}
