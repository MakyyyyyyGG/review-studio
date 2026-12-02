import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'dist',
  'build',
  'coverage',
]);

export function assertHttpUrl(urlStr, label = 'URL') {
  if (typeof urlStr !== 'string' || !urlStr.trim()) {
    throw new Error(`${label} is required`);
  }
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error(`Invalid ${label}: ${redactSecrets(urlStr)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http or https protocol`);
  }
  return parsed;
}

export function assertLoopbackUrl(urlStr, label = 'localUrl') {
  const parsed = assertHttpUrl(urlStr, label);
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`${label} must point to a loopback address (got ${host})`);
  }
  return parsed;
}

export function normalizeRoutePath(input) {
  if (!input || typeof input !== 'string') return '/';
  let pathname = input.trim();
  let search = '';
  if (/^https?:\/\//i.test(pathname)) {
    try {
      const parsed = new URL(pathname);
      pathname = parsed.pathname || '/';
      search = parsed.search || '';
    } catch {
      return '/';
    }
  } else {
    const hashIdx = pathname.indexOf('#');
    if (hashIdx >= 0) pathname = pathname.slice(0, hashIdx);
    const qIdx = pathname.indexOf('?');
    if (qIdx >= 0) {
      search = pathname.slice(qIdx);
      pathname = pathname.slice(0, qIdx);
    }
  }
  if (!pathname.startsWith('/')) pathname = `/${pathname}`;
  pathname = pathname.replace(/\/{2,}/g, '/');
  if (pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.slice(0, -1);
  }
  return `${pathname}${search}`;
}

export function routeToSlug(routePath) {
  const norm = normalizeRoutePath(routePath);
  if (norm === '/') return 'home';
  const cleaned = norm
    .replace(/^\/+/, '')
    .replace(/\?/g, '__q_')
    .replace(/[^a-zA-Z0-9._-]+/g, '__')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .toLowerCase();
  const base = cleaned || 'route';
  if (base.length <= 48 && cleaned === norm.replace(/^\/+/, '').replace(/\//g, '__').toLowerCase()) {
    return base;
  }
  const hash = shortHash(norm, 8);
  return `${base.slice(0, 40)}-${hash}`;
}

export function slugify(input, fallback = 'item', maxLen = 40) {
  const base = String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
  return base || fallback;
}

export function shortHash(value, length = 10) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, length);
}

export function resolveWithinDir(baseDir, relPath) {
  if (!baseDir || typeof baseDir !== 'string') {
    throw new Error('Base directory is required');
  }
  if (!relPath || typeof relPath !== 'string') {
    throw new Error('Relative path is required');
  }
  const normalizedBase = path.resolve(baseDir);
  if (path.isAbsolute(relPath)) {
    throw new Error(`Path must be relative to root: ${relPath}`);
  }
  const resolved = path.resolve(normalizedBase, relPath);
  const rel = path.relative(normalizedBase, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path escapes allowed root directory: ${relPath}`);
  }
  return resolved;
}

export function toPosixRel(baseDir, absPath) {
  const normalizedBase = path.resolve(baseDir);
  const normalizedTarget = path.resolve(absPath);
  const rel = path.relative(normalizedBase, normalizedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Artifact path escapes artifactsDir: ${absPath}`);
  }
  return rel.split(path.sep).join('/');
}

export async function fileExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function readJsonSafe(targetPath, fallback = null) {
  try {
    const raw = await fs.readFile(targetPath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export async function writeJsonAtomic(targetPath, data) {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const nonce = crypto.randomBytes(6).toString('hex');
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${nonce}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmpPath, targetPath);
}

const fileLockQueues = new Map();

export async function withFileLock(lockKey, fn) {
  const key = path.resolve(String(lockKey || 'default'));
  const prev = fileLockQueues.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const tail = prev.catch(() => {}).then(() => gate);
  fileLockQueues.set(key, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (fileLockQueues.get(key) === tail) {
      fileLockQueues.delete(key);
    }
  }
}

export function redactSecrets(input) {
  if (input === null || input === undefined) return '';
  let text = String(input);
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
  text = text.replace(/Basic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [REDACTED]');
  text = text.replace(/eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED_JWT]');
  text = text.replace(/\b(sk-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,})\b/g, '[REDACTED_TOKEN]');
  text = text.replace(
    /((?:OPENAI_API_KEY|ANTHROPIC_API_KEY|API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|SESSION_TOKEN|COOKIE|SET-COOKIE|AUTHORIZATION|PASSWORD|SECRET)\s*[:=]\s*)([^\s"',;]+)/gi,
    '$1[REDACTED]'
  );
  return text;
}

export async function snapshotCheckout(checkoutDir, maxFiles = 5000) {
  if (!checkoutDir || !(await fileExists(checkoutDir))) {
    return null;
  }
  const root = path.resolve(checkoutDir);
  const snapshot = new Map();
  const stack = [root];

  while (stack.length > 0 && snapshot.size < maxFiles) {
    const current = stack.pop();
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        try {
          const st = await fs.stat(fullPath);
          const rel = path.relative(root, fullPath).split(path.sep).join('/');
          snapshot.set(rel, `${st.size}:${Math.trunc(st.mtimeMs)}`);
        } catch {
          // Skip transient files
        }
      }
    }
  }
  return snapshot;
}

export function diffCheckoutSnapshots(beforeSnap, afterSnap) {
  const added = [];
  const modified = [];
  const removed = [];
  if (!beforeSnap || !afterSnap) {
    return { added, modified, removed, changedFiles: [] };
  }
  for (const [file, sig] of afterSnap.entries()) {
    if (!beforeSnap.has(file)) {
      added.push(file);
    } else if (beforeSnap.get(file) !== sig) {
      modified.push(file);
    }
  }
  for (const file of beforeSnap.keys()) {
    if (!afterSnap.has(file)) {
      removed.push(file);
    }
  }
  added.sort();
  modified.sort();
  removed.sort();
  return {
    added,
    modified,
    removed,
    changedFiles: [...added, ...modified, ...removed],
  };
}

export async function assertCheckoutUnchanged(checkoutDir, beforeSnap, stageName) {
  if (!beforeSnap || !checkoutDir) return;
  const afterSnap = await snapshotCheckout(checkoutDir);
  const diff = diffCheckoutSnapshots(beforeSnap, afterSnap);
  if (diff.changedFiles.length > 0) {
    const sample = diff.changedFiles.slice(0, 5).join(', ');
    throw new Error(
      `Read-only stage "${stageName}" unexpectedly modified client source (${diff.changedFiles.length} file(s): ${sample})`
    );
  }
}

export async function loadInstalledSkillGuidance() {
  const home = os.homedir();
  const skillNames = [
    'design-taste-frontend',
    'taste-skill',
    'impeccable',
    'frontend-best-practices',
    'web-design-guidelines',
    'frontend-best-practices/web-design-guidelines',
    'creative-direction-frontend',
    'visual-polish-and-cwv-qa',
    'modern-css-layout',
  ];
  const baseDirs = [
    path.join(home, '.codex', 'skills'),
    path.join(home, '.agents', 'skills'),
    path.join(home, '.gemini', 'config', 'skills'),
  ];

  const loadedSkills = [];
  const excerpts = [];

  for (const name of skillNames) {
    if (loadedSkills.length >= 4) break;
    for (const base of baseDirs) {
      const skillPath = path.join(base, name, 'SKILL.md');
      if (await fileExists(skillPath)) {
        try {
          const raw = await fs.readFile(skillPath, 'utf8');
          const withoutFrontmatter = raw.replace(/^---[\s\S]*?---\s*/, '');
          const clean = redactSecrets(withoutFrontmatter).trim().slice(0, 750);
          if (clean) {
            loadedSkills.push(name);
            excerpts.push(`[Installed skill: ${name}]\n${clean}`);
            break;
          }
        } catch {
          // Ignore unreadable skill files
        }
      }
    }
  }

  if (excerpts.length === 0) {
    excerpts.push(
      '[Built-in frontend review fallback]\n' +
        'Evaluate visual hierarchy, typography, spacing rhythm, color contrast (WCAG AA), responsive layout integrity, accessible interactive controls, and clear conversion focus without generic template bloat.'
    );
  }

  return {
    loadedSkills,
    excerpt: excerpts.join('\n\n'),
  };
}

export async function emitRunLog(ctx, runRecord) {
  if (typeof ctx?.runLog !== 'function') return;
  const safeRecord = {
    role: String(runRecord.role || 'worker'),
    model: redactSecrets(runRecord.model || 'codex-default (unverified)'),
    effort: redactSecrets(runRecord.effort || 'codex-default (unverified)'),
    status: String(runRecord.status || 'complete'),
  };
  await ctx.runLog(safeRecord);
}
