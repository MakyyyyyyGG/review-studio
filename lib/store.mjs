import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const JOB_STATUSES = new Set([
  'queued',
  'running',
  'review',
  'paused',
  'complete',
  'error',
]);

export const FINDING_STATUSES = new Set([
  'pending',
  'approved',
  'kept',
  'passed',
  'escalated',
]);

export const TASK_STATUSES = new Set([
  'queued',
  'running',
  'complete',
  'error',
  'interrupted',
]);

export const MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.diff': 'text/plain; charset=utf-8',
  '.patch': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.pdf': 'application/pdf',
};

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

export function isValidJobId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id);
}

export function generateJobId() {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString('hex');
  return `job-${ts}-${rand}`;
}

export function getMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

export function sanitizeErrorMessage(value, maxLen = 1200) {
  const raw = value instanceof Error ? value.message : String(value ?? 'Unknown error');
  const redacted = raw
    .replace(/(https?:\/\/|ssh:\/\/)([^@\s/:]+):([^@\s/]+)@/gi, '$1***:***@')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, 'sk-***')
    .trim();
  if (redacted.length <= maxLen) return redacted || 'Unknown error';
  return `${redacted.slice(0, maxLen - 3)}...`;
}

export function normalizeRoutePath(raw) {
  if (typeof raw !== 'string') return '/';
  const trimmed = raw.trim();
  if (!trimmed) return '/';
  let pathname = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      pathname = new URL(trimmed).pathname || '/';
    } catch {
      pathname = '/';
    }
  }
  pathname = pathname.split('#')[0].split('?')[0].trim() || '/';
  if (!pathname.startsWith('/')) pathname = `/${pathname}`;
  if (pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.replace(/\/+$/, '') || '/';
  }
  return pathname;
}

export function normalizeArtifactRelPath(artifactsDir, rawPath) {
  if (rawPath == null || rawPath === '') return undefined;
  if (typeof rawPath !== 'string') {
    throw new Error('Artifact path must be a string');
  }
  const trimmed = rawPath.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes('\0')) {
    throw new Error('Artifact path contains null byte');
  }

  let rel;
  if (path.isAbsolute(trimmed)) {
    const absRoot = path.resolve(artifactsDir);
    const absTarget = path.resolve(trimmed);
    const computed = path.relative(absRoot, absTarget);
    if (!computed || computed.startsWith('..') || path.isAbsolute(computed)) {
      throw new Error(`Artifact path escapes job artifacts directory: ${trimmed}`);
    }
    rel = computed.split(path.sep).join('/');
  } else {
    rel = trimmed.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  }

  const segments = rel.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes(':') || seg.includes('\0')) {
      throw new Error(`Invalid artifact relative path: ${trimmed}`);
    }
  }
  return segments.join('/');
}

function parseHostHeader(hostValue) {
  if (typeof hostValue !== 'string') return null;
  const trimmed = hostValue.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || /\s/.test(trimmed)) {
    return null;
  }

  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return null;
    const hostname = trimmed.slice(1, closeIdx).toLowerCase();
    const rest = trimmed.slice(closeIdx + 1);
    let port = '';
    if (rest) {
      if (!/^:\d{1,5}$/.test(rest)) return null;
      const num = Number(rest.slice(1));
      if (num < 1 || num > 65535) return null;
      port = String(num);
    }
    return { hostname, port, bracketed: `[${hostname}]` };
  }

  if (trimmed === '::1') {
    return { hostname: '::1', port: '', bracketed: '[::1]' };
  }

  const parts = trimmed.split(':');
  if (parts.length > 2) return null;
  const hostname = parts[0].toLowerCase();
  if (!hostname) return null;
  let port = '';
  if (parts.length === 2) {
    if (!/^\d{1,5}$/.test(parts[1])) return null;
    const num = Number(parts[1]);
    if (num < 1 || num > 65535) return null;
    port = String(num);
  }
  return { hostname, port, bracketed: hostname };
}

export function isLoopbackHost(hostValue) {
  const parsed = parseHostHeader(hostValue);
  if (!parsed) return false;
  return (
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '::1'
  );
}

function normalizeHostPort(hostValue, protocol = 'http:') {
  const parsed = parseHostHeader(hostValue);
  if (!parsed) return null;
  const defaultPort = protocol === 'https:' ? '443' : '80';
  const port = parsed.port || defaultPort;
  return `${parsed.bracketed}:${port}`;
}

function safeParseUrl(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

export function assertLoopbackRequest(request) {
  const forwardedHost = request.headers?.get('x-forwarded-host');
  if (forwardedHost && !isLoopbackHost(forwardedHost)) {
    throw new HttpError(403, 'Non-loopback forwarded host is forbidden');
  }

  const hostHeader = request.headers?.get('host');
  const reqUrl = safeParseUrl(request.url);
  const urlHost = reqUrl?.host || '';

  if (hostHeader && !isLoopbackHost(hostHeader)) {
    throw new HttpError(403, 'Review Studio only accepts loopback Host requests');
  }
  if (urlHost && !isLoopbackHost(urlHost)) {
    throw new HttpError(403, 'Review Studio only serves loopback requests');
  }
  if (!hostHeader && !urlHost) {
    throw new HttpError(403, 'Missing loopback Host header');
  }

  const protocol = reqUrl?.protocol || 'http:';
  return {
    host: hostHeader || urlHost,
    normalizedHost: normalizeHostPort(hostHeader || urlHost, protocol),
    protocol,
  };
}

export function assertSafeLocalPost(request) {
  const { normalizedHost, protocol } = assertLoopbackRequest(request);

  const fetchSite = request.headers?.get('sec-fetch-site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    throw new HttpError(403, `Forbidden cross-site POST request (${fetchSite})`);
  }

  const origin = request.headers?.get('origin');
  if (origin !== null && origin !== undefined && origin !== '') {
    if (origin === 'null') {
      throw new HttpError(403, 'Null Origin header is forbidden');
    }
    const originUrl = safeParseUrl(origin);
    if (!originUrl || (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:')) {
      throw new HttpError(403, 'Invalid Origin header');
    }
    if (!isLoopbackHost(originUrl.host)) {
      throw new HttpError(403, 'Foreign Origin is forbidden');
    }
    const normalizedOrigin = normalizeHostPort(originUrl.host, originUrl.protocol);
    if (normalizedOrigin !== normalizedHost) {
      throw new HttpError(403, 'Origin header must match local Host');
    }
  }

  const referer = request.headers?.get('referer');
  if (referer) {
    const refUrl = safeParseUrl(referer);
    if (!refUrl || (refUrl.protocol !== 'http:' && refUrl.protocol !== 'https:')) {
      throw new HttpError(403, 'Invalid Referer header');
    }
    if (!isLoopbackHost(refUrl.host)) {
      throw new HttpError(403, 'Foreign Referer is forbidden');
    }
    const normalizedReferer = normalizeHostPort(refUrl.host, refUrl.protocol);
    if (normalizedReferer !== normalizedHost && protocol === refUrl.protocol) {
      throw new HttpError(403, 'Referer host must match local Host');
    }
  }
}

export async function parseJsonBody(request) {
  try {
    const text = await request.text();
    if (!text.trim()) return {};
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'Request body must be a JSON object');
    }
    return parsed;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'Invalid JSON body');
  }
}

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  return Response.json(data, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

export function errorResponse(err) {
  if (err instanceof HttpError) {
    return jsonResponse({ error: err.message }, err.status);
  }
  const message = sanitizeErrorMessage(err);
  return jsonResponse({ error: message }, 500);
}

function deepClone(obj) {
  return structuredClone(obj);
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function atomicWriteJson(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  await fs.writeFile(tmpPath, serialized, 'utf8');

  let lastErr;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      await fs.rename(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        await sleep(15 * attempt);
        continue;
      }
      break;
    }
  }
  await fs.rm(tmpPath, { force: true }).catch(() => {});
  throw lastErr;
}

async function readJsonFile(filePath) {
  const raw = await fs.readFile(filePath, 'utf8');
  return JSON.parse(raw);
}

function normalizeLoadedJob(job) {
  if (!job || typeof job !== 'object') return job;
  if (!Array.isArray(job.routes)) job.routes = [];
  if (!Array.isArray(job.findings)) job.findings = [];
  if (!Array.isArray(job.runs)) job.runs = [];
  if (!Array.isArray(job.tasks)) job.tasks = [];
  if (!Array.isArray(job.referenceUrls)) job.referenceUrls = [];
  return job;
}

function validateJobDraft(job) {
  if (!JOB_STATUSES.has(job.status)) {
    throw new Error(`Invalid job status: ${job.status}`);
  }
  for (const finding of job.findings || []) {
    if (!FINDING_STATUSES.has(finding.status)) {
      throw new Error(`Invalid finding status: ${finding.status}`);
    }
  }
  if (job.tasks !== undefined) {
    if (!Array.isArray(job.tasks)) {
      throw new Error('job.tasks must be an array');
    }
    for (const task of job.tasks) {
      if (!task || typeof task !== 'object' || !TASK_STATUSES.has(task.status)) {
        throw new Error(`Invalid task status: ${task?.status}`);
      }
    }
  }
}

export function defaultMeta() {
  return {
    baseCommit: null,
    baselineDone: false,
    analyzedRoutes: [],
    variantsDone: [],
    appendVariantsFor: [],
    implementState: {},
    launch: null,
  };
}

export function createStore(rootDir = process.env.REVIEW_STUDIO_DIR || path.resolve(process.cwd(), '.review-studio')) {
  const resolvedRoot = path.resolve(rootDir);
  const jobsRoot = path.join(resolvedRoot, 'jobs');
  const locks = new Map();

  async function withLock(key, fn) {
    const prev = locks.get(key) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    locks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(key) === tail) {
        locks.delete(key);
      }
    }
  }

  function assertJobId(jobId) {
    if (!isValidJobId(jobId)) {
      throw new HttpError(400, 'Invalid job id');
    }
  }

  function getJobDir(jobId) {
    assertJobId(jobId);
    const dir = path.resolve(jobsRoot, jobId);
    const rel = path.relative(jobsRoot, dir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new HttpError(400, 'Invalid job id');
    }
    return dir;
  }

  function getJobFile(jobId) {
    return path.join(getJobDir(jobId), 'job.json');
  }

  function getMetaFile(jobId) {
    return path.join(getJobDir(jobId), 'meta.json');
  }

  function getArtifactsDir(jobId) {
    return path.join(getJobDir(jobId), 'artifacts');
  }

  function getCheckoutDir(jobId) {
    return path.join(getJobDir(jobId), 'checkout');
  }

  async function ensureDirs() {
    await fs.mkdir(jobsRoot, { recursive: true });
  }

  async function createJob({
    id = generateJobId(),
    repo,
    url = '',
    launch = null,
    referenceUrls = [],
  }) {
    assertJobId(id);
    return withLock(id, async () => {
      await ensureDirs();
      const jobDir = getJobDir(id);
      const artifactsDir = getArtifactsDir(id);
      await fs.mkdir(artifactsDir, { recursive: true });

      const job = {
        id,
        repo,
        url,
        referenceUrls: Array.isArray(referenceUrls) ? [...referenceUrls] : [],
        status: 'queued',
        stage: 'queued',
        createdAt: new Date().toISOString(),
        routes: [],
        brief: '',
        findings: [],
        runs: [],
        tasks: [],
      };
      const meta = {
        ...defaultMeta(),
        launch: launch || null,
      };

      await atomicWriteJson(getJobFile(id), job);
      await atomicWriteJson(getMetaFile(id), meta);
      return deepClone(job);
    });
  }

  async function getJob(jobId) {
    assertJobId(jobId);
    return withLock(jobId, async () => {
      try {
        const job = await readJsonFile(getJobFile(jobId));
        return normalizeLoadedJob(deepClone(job));
      } catch (err) {
        if (err && err.code === 'ENOENT') return null;
        throw err;
      }
    });
  }

  async function listJobs() {
    await ensureDirs();
    let entries;
    try {
      entries = await fs.readdir(jobsRoot, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw err;
    }

    const jobs = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidJobId(entry.name)) continue;
      const job = await getJob(entry.name);
      if (job) jobs.push(job);
    }
    jobs.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return jobs;
  }

  async function updateJob(jobId, updater) {
    assertJobId(jobId);
    return withLock(jobId, async () => {
      let current;
      try {
        current = await readJsonFile(getJobFile(jobId));
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          throw new HttpError(404, 'Job not found');
        }
        throw err;
      }
      const draft = normalizeLoadedJob(deepClone(current));
      const updated = (await updater(draft)) || draft;
      validateJobDraft(updated);
      await atomicWriteJson(getJobFile(jobId), updated);
      return normalizeLoadedJob(deepClone(updated));
    });
  }

  async function getMeta(jobId) {
    assertJobId(jobId);
    return withLock(jobId, async () => {
      try {
        const meta = await readJsonFile(getMetaFile(jobId));
        return { ...defaultMeta(), ...deepClone(meta) };
      } catch (err) {
        if (err && err.code === 'ENOENT') return defaultMeta();
        throw err;
      }
    });
  }

  async function updateMeta(jobId, updater) {
    assertJobId(jobId);
    return withLock(jobId, async () => {
      let current;
      try {
        current = { ...defaultMeta(), ...(await readJsonFile(getMetaFile(jobId))) };
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          current = defaultMeta();
        } else {
          throw err;
        }
      }
      const draft = deepClone(current);
      const updated = (await updater(draft)) || draft;
      await atomicWriteJson(getMetaFile(jobId), updated);
      return deepClone(updated);
    });
  }

  async function updateJobAndMeta(jobId, updater) {
    assertJobId(jobId);
    return withLock(jobId, async () => {
      let job;
      try {
        job = await readJsonFile(getJobFile(jobId));
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          throw new HttpError(404, 'Job not found');
        }
        throw err;
      }
      let meta;
      try {
        meta = { ...defaultMeta(), ...(await readJsonFile(getMetaFile(jobId))) };
      } catch (err) {
        if (err && err.code === 'ENOENT') meta = defaultMeta();
        else throw err;
      }
      const jobDraft = normalizeLoadedJob(deepClone(job));
      const metaDraft = deepClone(meta);
      await updater(jobDraft, metaDraft);
      validateJobDraft(jobDraft);
      await atomicWriteJson(getJobFile(jobId), jobDraft);
      await atomicWriteJson(getMetaFile(jobId), metaDraft);
      return { job: normalizeLoadedJob(deepClone(jobDraft)), meta: deepClone(metaDraft) };
    });
  }

  async function resolveArtifactPath(jobId, rawSegments) {
    assertJobId(jobId);
    const segments = Array.isArray(rawSegments)
      ? rawSegments
      : typeof rawSegments === 'string'
        ? rawSegments.split('/')
        : [];

    if (segments.length === 0) {
      throw new HttpError(400, 'Artifact path is required');
    }

    const cleanSegments = [];
    for (const raw of segments) {
      if (typeof raw !== 'string') {
        throw new HttpError(403, 'Forbidden artifact path');
      }
      let decoded;
      try {
        decoded = decodeURIComponent(raw);
      } catch {
        throw new HttpError(400, 'Invalid artifact path encoding');
      }
      if (
        !decoded ||
        decoded === '.' ||
        decoded === '..' ||
        decoded.includes('/') ||
        decoded.includes('\\') ||
        decoded.includes('\0') ||
        decoded.includes(':')
      ) {
        throw new HttpError(403, 'Forbidden artifact path');
      }
      cleanSegments.push(decoded);
    }

    const artifactsRoot = path.resolve(getArtifactsDir(jobId));
    const candidate = path.resolve(artifactsRoot, ...cleanSegments);
    const rel = path.relative(artifactsRoot, candidate);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new HttpError(403, 'Forbidden artifact path');
    }

    let realRoot;
    try {
      realRoot = await fs.realpath(artifactsRoot);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw new HttpError(404, 'Artifact not found');
      }
      throw err;
    }

    let realCandidate;
    try {
      realCandidate = await fs.realpath(candidate);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw new HttpError(404, 'Artifact not found');
      }
      throw err;
    }

    const realRel = path.relative(realRoot, realCandidate);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new HttpError(403, 'Forbidden artifact path');
    }

    const stat = await fs.stat(realCandidate);
    if (!stat.isFile()) {
      throw new HttpError(404, 'Artifact not found');
    }

    return {
      fullPath: realCandidate,
      stat,
      contentType: getMimeType(realCandidate),
    };
  }

  return {
    rootDir: resolvedRoot,
    jobsRoot,
    getJobDir,
    getArtifactsDir,
    getCheckoutDir,
    withLock,
    createJob,
    getJob,
    listJobs,
    updateJob,
    getMeta,
    updateMeta,
    updateJobAndMeta,
    resolveArtifactPath,
  };
}
