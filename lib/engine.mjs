import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  ACTIVE_TASK_STATUSES,
  clearStaleActiveTasks,
  createAuditDesignCoordinator,
  isFindingDesignReady,
  normalizeOptionReferences,
  runWorkerTask,
  validateReferenceUrlsInput,
} from './engine-stream.mjs';
import {
  createStore,
  getMimeType,
  HttpError,
  isValidJobId,
  normalizeArtifactRelPath,
  normalizeRoutePath,
  sanitizeErrorMessage,
} from './store.mjs';

const execFileAsync = promisify(execFile);

const ALLOWED_ACTIONS = new Set(['resume', 'approve', 'keep', 'another']);
const RESOLVED_FINDING_STATUSES = new Set(['kept', 'passed']);
const NON_ANALYZABLE_ROUTE_STATUSES = new Set([
  'blocked',
  'skipped',
  'reference',
  'reference-only',
  'reference_only',
  'excluded',
  'ignored',
  'unavailable',
  'missing',
  'unmatched',
  'analyzed',
  'defects-analyzed',
  'done',
  'complete',
]);

function isAnalyzableRoute(route) {
  const st = String(route?.status || 'discovered').toLowerCase().trim();
  return !NON_ANALYZABLE_ROUTE_STATUSES.has(st);
}

function isHomepagePath(routePath) {
  const p = normalizeRoutePath(routePath).toLowerCase();
  return p === '/' || p === '/index.html';
}

function isDefectsOnlyRoute(route) {
  if (isHomepagePath(route?.path)) return true;
  const st = String(route?.status || '').toLowerCase();
  return st.includes('defect');
}
const SAFE_ENV_KEYS = new Set([
  'PATH',
  'Path',
  'PATHEXT',
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'ComSpec',
  'WINDIR',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'NUMBER_OF_PROCESSORS',
  'OS',
  'LANG',
  'LC_ALL',
  'TZ',
]);
const BLOCKED_LAUNCH_ENV_KEYS = /^(PATH|NODE_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_|COMSPEC|SYSTEMROOT|SHELL|IFS)$/i;

function isResolvedFinding(finding) {
  return Boolean(finding?.referenceOnly) || RESOLVED_FINDING_STATUSES.has(finding?.status);
}

function orderFindingRoutes(routes) {
  const unique = Array.from(new Set((routes || []).map(normalizeRoutePath)));
  const inner = unique.filter((p) => !isHomepagePath(p));
  const home = unique.filter((p) => isHomepagePath(p));
  return [...inner, ...home];
}

function findingDedupKey(finding, scope = 'redesign') {
  const norm = (value) =>
    String(value || '')
      .toLowerCase()
      .trim()
      .replace(/\s+/g, ' ')
      .replace(/[.!?:;]+$/, '');
  return `${scope}::${norm(finding.section)}::${norm(finding.issue)}`;
}

function validateRepoInput(repo) {
  if (typeof repo !== 'string') {
    throw new HttpError(400, 'repo must be a non-empty string');
  }
  const trimmed = repo.trim();
  if (!trimmed) {
    throw new HttpError(400, 'repo is required');
  }
  if (trimmed.startsWith('-')) {
    throw new HttpError(400, 'repo must not start with "-"');
  }
  if (/[\0\r\n]/.test(trimmed)) {
    throw new HttpError(400, 'repo contains illegal control characters');
  }
  if (/^[a-zA-Z0-9+.-]+::/.test(trimmed)) {
    throw new HttpError(400, 'git remote helper protocols (::) are not permitted');
  }
  if (/^(\\\\|\/\/)/.test(trimmed)) {
    throw new HttpError(400, 'UNC or network share paths are not permitted');
  }
  const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'https' && scheme !== 'http' && scheme !== 'ssh') {
      throw new HttpError(
        400,
        `Unsupported git remote protocol "${scheme}://"; use https://, ssh://, or a local Git repository path`
      );
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new HttpError(400, 'Invalid git remote URL');
    }
    if (!parsed.hostname) {
      throw new HttpError(400, 'Git remote URL must include a hostname');
    }
    return trimmed;
  }
  if (/^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:[^\s]+$/.test(trimmed)) {
    return trimmed;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(trimmed)) {
    throw new HttpError(
      400,
      'Unsupported repository scheme; use https://, ssh://, or a local Git repository path'
    );
  }
  return trimmed;
}

function validateUrlInput(url) {
  if (url === undefined || url === null || url === '') return '';
  if (typeof url !== 'string') {
    throw new HttpError(400, 'url must be a string');
  }
  const trimmed = url.trim();
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, 'url must be a valid http or https URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'url must use http or https protocol');
  }
  return trimmed;
}

function validateLaunchInput(launch) {
  if (launch === undefined || launch === null) return null;
  if (typeof launch !== 'object' || Array.isArray(launch)) {
    throw new HttpError(400, 'launch must be an object');
  }
  const out = {};
  if (launch.type !== undefined) {
    if (!['auto', 'npm', 'static', 'command'].includes(launch.type)) {
      throw new HttpError(400, 'launch.type must be auto, npm, static, or command');
    }
    out.type = launch.type;
  }
  if (launch.script !== undefined) {
    if (typeof launch.script !== 'string' || !/^[a-zA-Z0-9:._-]{1,64}$/.test(launch.script)) {
      throw new HttpError(400, 'launch.script must be a valid npm script name');
    }
    out.script = launch.script;
  }
  if (launch.cwd !== undefined) {
    if (typeof launch.cwd !== 'string' || launch.cwd.includes('\0')) {
      throw new HttpError(400, 'launch.cwd must be a relative path string');
    }
    out.cwd = launch.cwd;
  }
  if (launch.staticDir !== undefined) {
    if (typeof launch.staticDir !== 'string' || launch.staticDir.includes('\0')) {
      throw new HttpError(400, 'launch.staticDir must be a relative path string');
    }
    out.staticDir = launch.staticDir;
  }
  if (launch.port !== undefined) {
    const port = Number(launch.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new HttpError(400, 'launch.port must be an integer between 1 and 65535');
    }
    out.port = port;
  }
  if (launch.readyPath !== undefined) {
    if (typeof launch.readyPath !== 'string' || !launch.readyPath.startsWith('/')) {
      throw new HttpError(400, 'launch.readyPath must start with "/"');
    }
    out.readyPath = launch.readyPath;
  }
  if (launch.command !== undefined) {
    const argv = Array.isArray(launch.command)
      ? launch.command
      : typeof launch.command === 'string'
        ? splitSafeArgv(launch.command)
        : null;
    if (!argv || argv.length === 0 || argv.some((a) => typeof a !== 'string' || !a)) {
      throw new HttpError(400, 'launch.command must be a non-empty command string or argv array');
    }
    for (const token of argv) {
      if (/[;&|><`\r\n\0]/.test(token)) {
        throw new HttpError(400, 'launch.command contains disallowed shell metacharacters');
      }
    }
    const bin = argv[0].toLowerCase();
    if (bin !== 'node' && bin !== 'npm') {
      throw new HttpError(400, 'launch.command executable must be "node" or "npm"');
    }
    out.command = argv;
  }
  if (launch.env !== undefined) {
    if (typeof launch.env !== 'object' || launch.env === null || Array.isArray(launch.env)) {
      throw new HttpError(400, 'launch.env must be a key/value object');
    }
    const safeEnv = {};
    for (const [k, v] of Object.entries(launch.env)) {
      if (!/^[A-Z0-9_]{1,64}$/i.test(k) || BLOCKED_LAUNCH_ENV_KEYS.test(k)) {
        throw new HttpError(400, `launch.env key not permitted: ${k}`);
      }
      safeEnv[k] = String(v);
    }
    out.env = safeEnv;
  }
  return out;
}

function splitSafeArgv(commandStr) {
  const args = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < commandStr.length; i++) {
    const ch = commandStr[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (quote) return null;
  if (current) args.push(current);
  return args;
}

function isRemoteGitUrl(repo) {
  return /^(https?|ssh):\/\//i.test(repo) || /^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:/.test(repo);
}

function buildSanitizedEnv(extra = {}) {
  const env = {};
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  if (process.platform === 'win32' && !env.PATH && env.Path) {
    env.PATH = env.Path;
  }
  return { ...env, ...extra };
}

function resolveWindowsNpmCli() {
  const candidates = [];
  if (process.env.npm_execpath && /\.(c|m)?js$/i.test(process.env.npm_execpath)) {
    candidates.push(process.env.npm_execpath);
  }
  candidates.push(path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  }
  for (const candidate of candidates) {
    if (candidate && fsSync.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function getNpmInvocation(args) {
  if (process.platform === 'win32') {
    const npmCli = resolveWindowsNpmCli();
    if (!npmCli) {
      throw new Error('Unable to locate npm-cli.js for shell-free execution on Windows');
    }
    return { command: process.execPath, args: [npmCli, ...args] };
  }
  return { command: 'npm', args };
}

function spawnCollected(command, args, { cwd, env, timeoutMs = 120000, maxBytes = 24 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let settled = false;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (!settled) {
              settled = true;
              killProcessTree(child).catch(() => {});
              reject(new Error(`Command timed out after ${timeoutMs}ms: ${command} ${args.join(' ')}`));
            }
          }, timeoutMs)
        : null;
    if (timer?.unref) timer.unref();

    child.stdout?.on('data', (chunk) => {
      if (stdoutLen < maxBytes) {
        stdoutChunks.push(chunk);
        stdoutLen += chunk.length;
      }
    });
    child.stderr?.on('data', (chunk) => {
      if (stderrLen < maxBytes) {
        stderrChunks.push(chunk);
        stderrLen += chunk.length;
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code === 0) {
        resolve({ stdout, stderr, code });
      } else {
        const detail = sanitizeErrorMessage(stderr || stdout || `exit code ${code}`);
        reject(new Error(`${command} ${args[0] || ''} failed (${code}): ${detail}`));
      }
    });
  });
}

async function runGit(args, { cwd, env, timeoutMs = 120000 } = {}) {
  const mergedEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    ...(env || {}),
  };
  return spawnCollected('git', args, { cwd, env: mergedEnv, timeoutMs });
}

async function killProcessTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  const pid = child.pid;

  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        timeout: 10000,
      });
    } catch {
      try {
        child.kill();
      } catch {
        // already exited
      }
    }
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      return;
    }
  }

  await new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      resolve();
    }, 3000);
    if (timer.unref) timer.unref();
    child.once('close', done);
  });
}

async function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function resolveContainedDir(baseDir, relPath) {
  const absBase = path.resolve(baseDir);
  if (!relPath || relPath === '.') return absBase;
  const target = path.resolve(absBase, relPath);
  const rel = path.relative(absBase, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Configured path escapes checkout directory: ${relPath}`);
  }
  return target;
}

async function readJsonSafe(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function parseReadmeLaunchHints(checkoutDir) {
  const names = ['README.md', 'readme.md', 'README.txt', 'LAUNCH.md'];
  let content = '';
  for (const name of names) {
    try {
      content = await fs.readFile(path.join(checkoutDir, name), 'utf8');
      if (content) break;
    } catch {
      // try next
    }
  }
  if (!content) return {};

  const hints = {};
  const cdMatch = content.match(/\bcd\s+([a-zA-Z0-9._/-]+)\s*(?:&&|;|\r?\n)/);
  if (cdMatch) {
    const candidate = cdMatch[1].replace(/\/+$/, '');
    try {
      const resolved = resolveContainedDir(checkoutDir, candidate);
      const st = await fs.stat(resolved);
      if (st.isDirectory()) hints.cwd = candidate;
    } catch {
      // ignore invalid hint
    }
  }

  const npmRunMatch = content.match(/\bnpm\s+run\s+([a-zA-Z0-9:._-]+)/);
  if (npmRunMatch) {
    hints.script = npmRunMatch[1];
  } else if (/\bnpm\s+start\b/.test(content)) {
    hints.script = 'start';
  }

  const staticMatch = content.match(/\b(?:static|serve|open)\s+(?:dir(?:ectory)?\s+)?`?([a-zA-Z0-9._/-]+)`?/i);
  if (staticMatch) {
    try {
      const resolved = resolveContainedDir(checkoutDir, staticMatch[1]);
      const st = await fs.stat(resolved);
      if (st.isDirectory()) hints.staticDir = staticMatch[1];
    } catch {
      // ignore
    }
  }

  return hints;
}

export async function discoverLaunchPlan(checkoutDir, explicitLaunch = null) {
  const repoConfig =
    (await readJsonSafe(path.join(checkoutDir, '.review-studio.json'))) ||
    (await readJsonSafe(path.join(checkoutDir, 'review-studio.json'))) ||
    {};

  const validRepoConfig = repoConfig && typeof repoConfig === 'object' ? validateLaunchInput(repoConfig) || {} : {};
  const validExplicit = explicitLaunch ? validateLaunchInput(explicitLaunch) || {} : {};
  const readmeHints = await parseReadmeLaunchHints(checkoutDir);

  const merged = {
    ...validRepoConfig,
    ...validExplicit,
  };

  const targetCwd = resolveContainedDir(checkoutDir, merged.cwd || readmeHints.cwd || '.');
  const readyPath = merged.readyPath || '/';

  if (merged.type === 'static' || merged.staticDir) {
    const staticRoot = resolveContainedDir(
      checkoutDir,
      merged.staticDir || merged.cwd || readmeHints.staticDir || '.'
    );
    return {
      type: 'static',
      staticDir: staticRoot,
      port: merged.port || 0,
      readyPath,
    };
  }

  if (merged.command) {
    return {
      type: 'command',
      command: merged.command,
      cwd: targetCwd,
      port: merged.port || 0,
      readyPath,
      env: merged.env || {},
    };
  }

  const pkg = await readJsonSafe(path.join(targetCwd, 'package.json'));
  const scripts = pkg && typeof pkg.scripts === 'object' && pkg.scripts ? pkg.scripts : null;

  if (scripts) {
    let chosenScript = null;
    if (merged.script) {
      if (!scripts[merged.script]) {
        throw new Error(`Configured launch.script "${merged.script}" not found in package.json`);
      }
      chosenScript = merged.script;
    } else if (readmeHints.script && scripts[readmeHints.script]) {
      chosenScript = readmeHints.script;
    } else {
      for (const candidate of ['dev', 'start', 'preview', 'serve']) {
        if (typeof scripts[candidate] === 'string' && scripts[candidate].trim()) {
          chosenScript = candidate;
          break;
        }
      }
    }

    if (chosenScript) {
      return {
        type: 'npm',
        cwd: targetCwd,
        script: chosenScript,
        scriptCmd: String(scripts[chosenScript]),
        pkg,
        port: merged.port || 0,
        readyPath,
        env: merged.env || {},
      };
    }
  }

  const staticCandidates = [
    readmeHints.staticDir ? resolveContainedDir(checkoutDir, readmeHints.staticDir) : null,
    targetCwd,
    path.join(targetCwd, 'public'),
    path.join(targetCwd, 'dist'),
    path.join(targetCwd, 'build'),
    path.join(targetCwd, 'site'),
    path.join(targetCwd, 'docs'),
  ].filter(Boolean);

  for (const dir of staticCandidates) {
    try {
      const indexStat = await fs.stat(path.join(dir, 'index.html'));
      if (indexStat.isFile()) {
        return {
          type: 'static',
          staticDir: dir,
          port: merged.port || 0,
          readyPath,
        };
      }
    } catch {
      // continue searching
    }
  }

  for (const dir of staticCandidates) {
    try {
      const entries = await fs.readdir(dir);
      if (entries.some((name) => /\.html?$/i.test(name))) {
        return {
          type: 'static',
          staticDir: dir,
          port: merged.port || 0,
          readyPath,
        };
      }
    } catch {
      // continue
    }
  }

  throw new Error(
    'Unable to discover an npm dev script or static HTML site in checkout. Provide launch configuration (launch.script, launch.staticDir, or launch.command).'
  );
}

export async function startStaticServer(staticDir, preferredPort = 0) {
  const absRoot = await fs.realpath(path.resolve(staticDir));
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }

      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      let decodedPath;
      try {
        decodedPath = decodeURIComponent(reqUrl.pathname);
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }

      if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      const relPath = decodedPath.replace(/^\/+/, '');
      const candidates = [];
      if (!relPath) {
        candidates.push('index.html');
      } else {
        candidates.push(relPath);
        candidates.push(path.join(relPath, 'index.html'));
        if (!path.extname(relPath)) {
          candidates.push(`${relPath}.html`);
        }
      }

      let targetFile = null;
      for (const cand of candidates) {
        const resolved = path.resolve(absRoot, cand);
        const rel = path.relative(absRoot, resolved);
        if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
        try {
          const real = await fs.realpath(resolved);
          const realRel = path.relative(absRoot, real);
          if (realRel.startsWith('..') || path.isAbsolute(realRel)) continue;
          const st = await fs.stat(real);
          if (st.isFile()) {
            targetFile = { fullPath: real, size: st.size };
            break;
          }
        } catch {
          // try next candidate
        }
      }

      if (!targetFile) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Not Found');
        return;
      }

      res.writeHead(200, {
        'Content-Type': getMimeType(targetFile.fullPath),
        'Content-Length': String(targetFile.size),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });

      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fsSync.createReadStream(targetFile.fullPath);
      stream.on('error', () => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      stream.pipe(res);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(preferredPort || 0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : preferredPort;
  let stopped = false;

  return {
    type: 'static',
    port,
    url: `http://127.0.0.1:${port}`,
    async stop() {
      if (stopped) return;
      stopped = true;
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function buildFrameworkArgs(scriptCmd, port) {
  const lower = String(scriptCmd || '').toLowerCase();
  if (/\bvite\b/.test(lower)) {
    return ['--', '--host', '127.0.0.1', '--port', String(port), '--strictPort'];
  }
  if (/\bnext\s+(dev|start)\b/.test(lower)) {
    return ['--', '-H', '127.0.0.1', '-p', String(port)];
  }
  if (/\bastro\s+(dev|preview)\b/.test(lower)) {
    return ['--', '--host', '127.0.0.1', '--port', String(port)];
  }
  return [];
}

function probeHttp(urlStr, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get(urlStr, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode && res.statusCode < 500);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function startProcessServer(plan, { readyTimeoutMs = 45000, npmInstallTimeoutMs = 180000 } = {}) {
  const port = plan.port || (await allocateFreePort());

  if (plan.type === 'npm' && plan.pkg) {
    const hasDeps =
      Object.keys(plan.pkg.dependencies || {}).length > 0 ||
      Object.keys(plan.pkg.devDependencies || {}).length > 0;
    const nodeModulesPath = path.join(plan.cwd, 'node_modules');
    if (hasDeps && !fsSync.existsSync(nodeModulesPath)) {
      const lockExists = fsSync.existsSync(path.join(plan.cwd, 'package-lock.json'));
      const installInv = getNpmInvocation(lockExists ? ['ci'] : ['install']);
      await spawnCollected(installInv.command, installInv.args, {
        cwd: plan.cwd,
        env: buildSanitizedEnv({ CI: 'true' }),
        timeoutMs: npmInstallTimeoutMs,
      });
    }
  }

  let inv;
  if (plan.type === 'npm') {
    const extraArgs = buildFrameworkArgs(plan.scriptCmd, port);
    inv = getNpmInvocation(['run', plan.script, ...extraArgs]);
  } else {
    const [bin, ...rest] = plan.command;
    if (bin.toLowerCase() === 'npm') {
      inv = getNpmInvocation(rest);
    } else {
      inv = { command: process.execPath, args: rest };
    }
  }

  const env = buildSanitizedEnv({
    PORT: String(port),
    HOST: '127.0.0.1',
    HOSTNAME: '127.0.0.1',
    BROWSER: 'none',
    CI: 'true',
    NEXT_TELEMETRY_DISABLED: '1',
    ...(plan.env || {}),
  });

  const child = spawn(inv.command, inv.args, {
    cwd: plan.cwd,
    env,
    shell: false,
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const logLines = [];
  let detectedPort = port;
  let exited = false;
  let exitCode = null;
  let spawnError = null;

  const pushOutput = (chunk) => {
    const text = chunk.toString('utf8');
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      logLines.push(line);
      if (logLines.length > 40) logLines.shift();
      const match = line.match(/https?:\/\/(?:127\.0\.0\.1|localhost):(\d{2,5})/i);
      if (match) {
        const parsedPort = Number(match[1]);
        if (parsedPort >= 1 && parsedPort <= 65535) {
          detectedPort = parsedPort;
        }
      }
    }
  };

  child.stdout?.on('data', pushOutput);
  child.stderr?.on('data', pushOutput);
  child.on('error', (err) => {
    spawnError = err;
    exited = true;
  });
  child.on('close', (code) => {
    exitCode = code;
    exited = true;
  });

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await killProcessTree(child);
  };

  const deadline = Date.now() + readyTimeoutMs;
  const readyPath = plan.readyPath || '/';

  try {
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new Error(`Target dev server failed to start: ${sanitizeErrorMessage(spawnError)}`);
      }
      if (exited) {
        const tail = sanitizeErrorMessage(logLines.slice(-15).join(' | '));
        throw new Error(
          `Target dev server exited early (code ${exitCode}). Output: ${tail || '(no output)'}`
        );
      }

      const candidatePorts = detectedPort !== port ? [detectedPort, port] : [port];
      for (const p of candidatePorts) {
        const ok = await probeHttp(`http://127.0.0.1:${p}${readyPath}`);
        if (ok) {
          return {
            type: plan.type,
            port: p,
            pid: child.pid,
            url: `http://127.0.0.1:${p}`,
            stop,
          };
        }
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    const tail = sanitizeErrorMessage(logLines.slice(-15).join(' | '));
    throw new Error(
      `Target dev server did not become ready on http://127.0.0.1:${detectedPort}${readyPath} within ${readyTimeoutMs}ms. Output: ${tail || '(no output)'}`
    );
  } catch (err) {
    await stop();
    throw err;
  }
}

function normalizeBeforeMedia(rawBefore, artifactsDir) {
  if (!rawBefore || typeof rawBefore !== 'object') {
    return { desktop: '', mobile: '' };
  }
  const desktop = normalizeArtifactRelPath(artifactsDir, rawBefore.desktop) || '';
  const mobile = normalizeArtifactRelPath(artifactsDir, rawBefore.mobile) || '';
  const video = normalizeArtifactRelPath(artifactsDir, rawBefore.video);
  const result = { desktop, mobile };
  if (video) result.video = video;
  return result;
}

function normalizeRouteScreens(rawScreens, artifactsDir) {
  if (!rawScreens || typeof rawScreens !== 'object') return undefined;
  if (Array.isArray(rawScreens)) {
    const out = [];
    for (const entry of rawScreens) {
      if (!entry || typeof entry !== 'object') continue;
      const item = { ...normalizeBeforeMedia(entry, artifactsDir) };
      if (typeof entry.path === 'string' && entry.path.trim()) {
        item.path = normalizeRoutePath(entry.path);
      } else if (typeof entry.route === 'string' && entry.route.trim()) {
        item.path = normalizeRoutePath(entry.route);
      }
      out.push(item);
    }
    return out.length > 0 ? out : undefined;
  }
  const out = {};
  for (const [key, val] of Object.entries(rawScreens)) {
    if (!val || typeof val !== 'object') continue;
    out[normalizeRoutePath(key)] = normalizeBeforeMedia(val, artifactsDir);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function mergeRouteScreens(existing, incoming) {
  if (!incoming) return existing;
  if (!existing) return incoming;
  if (Array.isArray(existing) && Array.isArray(incoming)) {
    const byPath = new Map();
    const extras = [];
    for (const entry of [...existing, ...incoming]) {
      if (entry?.path) {
        const prev = byPath.get(entry.path) || {};
        byPath.set(entry.path, {
          path: entry.path,
          desktop: prev.desktop || entry.desktop || '',
          mobile: prev.mobile || entry.mobile || '',
          ...((prev.video || entry.video) ? { video: prev.video || entry.video } : {}),
        });
      } else if (entry) {
        extras.push(entry);
      }
    }
    return [...byPath.values(), ...extras];
  }
  if (!Array.isArray(existing) && !Array.isArray(incoming)) {
    const merged = { ...existing };
    for (const [routeKey, media] of Object.entries(incoming)) {
      const prev = merged[routeKey];
      merged[routeKey] = prev
        ? {
            desktop: prev.desktop || media.desktop || '',
            mobile: prev.mobile || media.mobile || '',
            ...((prev.video || media.video) ? { video: prev.video || media.video } : {}),
          }
        : media;
    }
    return merged;
  }
  return existing;
}

function normalizeOptions(rawOptions, artifactsDir, existingOptions = []) {
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) {
    throw new Error('Variants worker returned no option records');
  }
  const usedIds = new Set(existingOptions.map((o) => o.id));
  const normalized = [];

  for (let idx = 0; idx < rawOptions.length; idx++) {
    const item = rawOptions[idx];
    if (!item || typeof item !== 'object') continue;
    let baseId =
      typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `option-${idx + 1}`;
    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${baseId}-v${suffix++}`;
    }
    usedIds.add(id);

    const record = {
      id,
      title: String(item.title || `Option ${usedIds.size}`),
      rationale: String(item.rationale || ''),
      desktop: normalizeArtifactRelPath(artifactsDir, item.desktop) || '',
      mobile: normalizeArtifactRelPath(artifactsDir, item.mobile) || '',
    };
    const video = normalizeArtifactRelPath(artifactsDir, item.video);
    if (video) record.video = video;
    const specPath = normalizeArtifactRelPath(artifactsDir, item.specPath);
    if (specPath) record.specPath = specPath;
    const references = normalizeOptionReferences(item.references);
    if (references !== undefined) record.references = references;
    normalized.push(record);
  }

  if (normalized.length === 0) {
    throw new Error('Variants worker returned no valid option records');
  }
  return normalized;
}

function mergeAnalyzedFindings(
  existingFindings,
  incomingRaw,
  routePath,
  artifactsDir,
  { defectsOnly = false, defectsRoutePaths = new Set() } = {}
) {
  const byKey = new Map();
  const byId = new Map();
  const usedIds = new Set();
  const touchedIds = [];
  const touchedSet = new Set();
  const recordTouched = (id) => {
    if (!touchedSet.has(id)) {
      touchedSet.add(id);
      touchedIds.push(id);
    }
  };

  for (const existing of existingFindings) {
    byKey.set(findingDedupKey(existing), existing);
    byId.set(existing.id, existing);
    usedIds.add(existing.id);
  }

  for (const item of incomingRaw) {
    if (!item || typeof item !== 'object') continue;
    const section = String(item.section || 'General').trim();
    const issue = String(item.issue || '').trim();
    if (!issue) continue;

    const incomingRoutes = Array.isArray(item.routes) && item.routes.length > 0
      ? item.routes.map(normalizeRoutePath)
      : [normalizeRoutePath(routePath)];
    if (routePath) {
      const normalizedCurrent = normalizeRoutePath(routePath);
      if (!incomingRoutes.includes(normalizedCurrent)) {
        incomingRoutes.push(normalizedCurrent);
      }
    }

    const before = normalizeBeforeMedia(item.before, artifactsDir);
    const componentKey =
      typeof item.componentKey === 'string' && item.componentKey.trim()
        ? item.componentKey.trim()
        : undefined;
    const targetSelector =
      typeof item.targetSelector === 'string' && item.targetSelector.trim()
        ? item.targetSelector.trim()
        : undefined;
    const severity =
      typeof item.severity === 'string' && item.severity.trim()
        ? item.severity.trim()
        : undefined;
    const routeScreens = normalizeRouteScreens(item.routeScreens, artifactsDir);
    const isReferenceOnly = Boolean(item.referenceOnly || defectsOnly);

    const key = findingDedupKey({ section, issue });
    const incomingId =
      typeof item.id === 'string' && item.id.trim() ? item.id.trim() : '';
    const matched = (incomingId ? byId.get(incomingId) : null) || byKey.get(key);

    if (matched) {
      const hadOnlyHome = (matched.routes || []).every(isHomepagePath);
      const hasInnerIncoming = incomingRoutes.some((p) => !isHomepagePath(p));
      matched.routes = orderFindingRoutes([...(matched.routes || []), ...incomingRoutes]);
      if (!matched.before) matched.before = { desktop: '', mobile: '' };
      if (
        (hadOnlyHome || (matched.referenceOnly && !defectsOnly)) &&
        hasInnerIncoming &&
        !item.referenceOnly
      ) {
        delete matched.referenceOnly;
        if (before.desktop) matched.before.desktop = before.desktop;
        if (before.mobile) matched.before.mobile = before.mobile;
        if (before.video) matched.before.video = before.video;
      } else {
        if (!matched.before.desktop && before.desktop) matched.before.desktop = before.desktop;
        if (!matched.before.mobile && before.mobile) matched.before.mobile = before.mobile;
        if (!matched.before.video && before.video) matched.before.video = before.video;
      }
      if (!matched.impact && item.impact) matched.impact = String(item.impact);
      if (!matched.componentKey && componentKey) matched.componentKey = componentKey;
      if (!matched.targetSelector && targetSelector) matched.targetSelector = targetSelector;
      if (!matched.severity && severity) matched.severity = severity;
      if (routeScreens) {
        matched.routeScreens = mergeRouteScreens(matched.routeScreens, routeScreens);
      }
      if (!matched.referenceOnly) {
        recordTouched(matched.id);
      }
      continue;
    }

    let id =
      incomingId && !usedIds.has(incomingId)
        ? incomingId
        : `finding-${existingFindings.length + 1}`;
    let counter = existingFindings.length + 1;
    while (usedIds.has(id)) {
      id = `finding-${++counter}`;
    }
    usedIds.add(id);

    const orderedRoutes = orderFindingRoutes(incomingRoutes);
    const record = {
      id,
      section,
      issue,
      impact: String(item.impact || ''),
      routes: orderedRoutes,
      status: 'pending',
      before,
      options: [],
    };
    if (componentKey) record.componentKey = componentKey;
    if (targetSelector) record.targetSelector = targetSelector;
    if (severity) record.severity = severity;
    if (routeScreens) record.routeScreens = routeScreens;
    if (orderedRoutes.every(isHomepagePath) || isReferenceOnly) {
      record.referenceOnly = true;
    }
    existingFindings.push(record);
    byKey.set(key, record);
    byId.set(record.id, record);
    if (!record.referenceOnly) {
      recordTouched(record.id);
    }
  }

  return touchedIds;
}

export function createEngine(options = {}) {
  const store = options.store || createStore(options.rootDir);
  const maxAnalyzeConcurrency = Math.max(1, Number(options.maxAnalyzeConcurrency || 2));
  const maxDesignConcurrency = Math.max(1, Number(options.maxDesignConcurrency || 2));
  const maxRevisions = Math.max(0, Number(options.maxRevisions ?? 2));
  const serverReadyTimeoutMs = Number(options.serverReadyTimeoutMs || 45000);
  const npmInstallTimeoutMs = Number(options.npmInstallTimeoutMs || 180000);
  const injectedWorkers = options.workers || null;

  let workersCache = injectedWorkers;
  let recoveryPromise = null;
  let activeJobId = null;
  const queuedJobIds = [];
  const idleWaiters = new Map();
  const activeServers = new Map();
  const activeDesignRuntimes = new Map();
  const trackedWorktrees = new Set();
  let disposed = false;

  async function loadWorkers() {
    if (workersCache) return workersCache;
    let mod;
    try {
      mod = await import('./workers.mjs');
    } catch (err) {
      throw new Error(
        `Worker runtime lib/workers.mjs is unavailable: ${sanitizeErrorMessage(err)}`
      );
    }
    const required = ['baseline', 'analyze', 'variants', 'implement', 'qa'];
    for (const fnName of required) {
      if (typeof mod[fnName] !== 'function') {
        throw new Error(`Worker module lib/workers.mjs is missing required async export "${fnName}"`);
      }
    }
    workersCache = mod;
    return workersCache;
  }

  function resolveIdleWaiters(jobId) {
    const waiters = idleWaiters.get(jobId);
    if (!waiters) return;
    idleWaiters.delete(jobId);
    for (const resolve of waiters) resolve();
  }

  function isJobActiveOrQueued(jobId) {
    return activeJobId === jobId || queuedJobIds.includes(jobId);
  }

  async function ensureRecovered() {
    if (!recoveryPromise) {
      recoveryPromise = (async () => {
        const jobs = await store.listJobs();
        for (const job of jobs) {
          const hasStaleTasks =
            Array.isArray(job.tasks) &&
            job.tasks.some((t) => t && ACTIVE_TASK_STATUSES.has(t.status));
          if ((job.status === 'running' || hasStaleTasks) && !isJobActiveOrQueued(job.id)) {
            await store.updateJob(job.id, (draft) => {
              if (draft.status === 'running') {
                draft.status = 'paused';
                for (const r of draft.routes || []) {
                  if (r.status === 'analyzing') r.status = 'discovered';
                }
                for (const run of draft.runs || []) {
                  if (run.status === 'running') run.status = 'paused';
                }
              }
              clearStaleActiveTasks(draft);
            });
          }
        }
      })();
    }
    await recoveryPromise;
  }

  async function stopJobServer(jobId) {
    const handle = activeServers.get(jobId);
    if (!handle) return;
    activeServers.delete(jobId);
    await handle.stop().catch(() => {});
  }

  async function cleanupTrackedWorktrees() {
    for (const entry of Array.from(trackedWorktrees)) {
      trackedWorktrees.delete(entry);
      await runGit(['worktree', 'remove', '--force', entry.worktreePath], {
        cwd: entry.repoDir,
      }).catch(() => {});
      await runGit(['worktree', 'prune'], { cwd: entry.repoDir }).catch(() => {});
      await fs.rm(entry.worktreePath, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  }

  async function ensureCheckout(jobId) {
    const job = await store.getJob(jobId);
    const meta = await store.getMeta(jobId);
    const checkoutDir = store.getCheckoutDir(jobId);
    const branch = `review-studio/${jobId}`;

    if (meta.baseCommit && fsSync.existsSync(path.join(checkoutDir, '.git'))) {
      await runGit(['checkout', branch], { cwd: checkoutDir }).catch(async () => {
        await runGit(['checkout', '-B', branch], { cwd: checkoutDir });
      });
      return { checkoutDir, branch, baseCommit: meta.baseCommit };
    }

    await fs.rm(checkoutDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

    const repo = job.repo;
    if (isRemoteGitUrl(repo)) {
      await runGit([
        'clone',
        '-c',
        'protocol.ext.allow=never',
        '-c',
        'protocol.file.allow=never',
        '--',
        repo,
        checkoutDir,
      ]);
    } else {
      const absRepo = path.resolve(repo);
      let stat;
      try {
        stat = await fs.stat(absRepo);
      } catch {
        throw new Error(`Repository path does not exist: ${repo}`);
      }
      if (!stat.isDirectory()) {
        throw new Error(`Repository path is not a directory: ${repo}`);
      }

      const realAbsRepo = await fs.realpath(absRepo);
      let isTrustedGitRoot = false;
      try {
        const bareRes = await runGit(['rev-parse', '--is-bare-repository'], { cwd: realAbsRepo });
        if (bareRes.stdout.trim() === 'true') {
          isTrustedGitRoot = true;
        } else {
          const wtRes = await runGit(['rev-parse', '--is-inside-work-tree'], { cwd: realAbsRepo });
          const topRes = await runGit(['rev-parse', '--show-toplevel'], { cwd: realAbsRepo });
          const realTop = await fs.realpath(topRes.stdout.trim());
          if (wtRes.stdout.trim() === 'true' && realTop === realAbsRepo) {
            isTrustedGitRoot = true;
          }
        }
        if (isTrustedGitRoot) {
          await runGit(['rev-parse', '--verify', 'HEAD'], { cwd: realAbsRepo });
        }
      } catch {
        isTrustedGitRoot = false;
      }

      if (!isTrustedGitRoot) {
        throw new Error(
          `Repository must be a Git repository root with a committed baseline (HEAD): ${repo}`
        );
      }

      await runGit(['clone', '--no-hardlinks', '--', realAbsRepo, checkoutDir]);
    }

    await runGit(['config', 'user.name', 'Review Studio'], { cwd: checkoutDir }).catch(() => {});
    await runGit(['config', 'user.email', 'review-studio@localhost'], { cwd: checkoutDir }).catch(() => {});
    await runGit(['checkout', '-B', branch], { cwd: checkoutDir });

    const { stdout } = await runGit(['rev-parse', 'HEAD'], { cwd: checkoutDir });
    const baseCommit = stdout.trim();

    await store.updateJobAndMeta(jobId, (draftJob, draftMeta) => {
      draftJob.branch = branch;
      draftJob.checkout = checkoutDir;
      draftMeta.baseCommit = baseCommit;
    });

    return { checkoutDir, branch, baseCommit };
  }

  async function computeDiff(jobId) {
    const job = await store.getJob(jobId);
    const meta = await store.getMeta(jobId);
    const checkoutDir = job?.checkout || store.getCheckoutDir(jobId);
    if (!fsSync.existsSync(path.join(checkoutDir, '.git'))) {
      return '';
    }
    const baseCommit = meta.baseCommit || 'HEAD';
    const tempIndex = path.join(
      store.getJobDir(jobId),
      `tmp-index-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
    );

    try {
      const env = { GIT_INDEX_FILE: tempIndex };
      await runGit(['read-tree', baseCommit], { cwd: checkoutDir, env });
      await runGit(['add', '-A'], { cwd: checkoutDir, env });
      const { stdout } = await runGit(
        ['-c', 'core.quotepath=false', 'diff', '--cached', baseCommit],
        { cwd: checkoutDir, env }
      );
      return stdout;
    } finally {
      await fs.rm(tempIndex, { force: true }).catch(() => {});
    }
  }

  async function ensureTargetServer(jobId, checkoutDir) {
    const existing = activeServers.get(jobId);
    if (existing) return existing;

    const meta = await store.getMeta(jobId);
    const plan = await discoverLaunchPlan(checkoutDir, meta.launch);
    const handle =
      plan.type === 'static'
        ? await startStaticServer(plan.staticDir, plan.port)
        : await startProcessServer(plan, { serverReadyTimeoutMs, npmInstallTimeoutMs });

    activeServers.set(jobId, handle);
    return handle;
  }

  async function buildWorkerCtx(
    jobId,
    checkoutDir,
    localUrl,
    { taskId = null, role = null, onFindings = null } = {}
  ) {
    const job = await store.getJob(jobId);
    const artifactsDir = store.getArtifactsDir(jobId);
    await fs.mkdir(artifactsDir, { recursive: true });
    const runSlotByRole = new Map();

    const ctx = {
      job,
      checkout: checkoutDir,
      artifactsDir,
      localUrl,
      liveUrl: job.url || '',
      runLog: async (entry) => {
        if (!entry || typeof entry !== 'object') return;
        const entryRole = String(entry.role || role || 'worker');
        const model = String(entry.model || '');
        const effort = String(entry.effort || '');
        const status = String(entry.status || 'running');
        const record = {
          role: entryRole,
          model,
          effort,
          status,
        };
        await store.updateJob(jobId, (draft) => {
          const existingSlot = runSlotByRole.get(entryRole);
          if (
            existingSlot !== undefined &&
            draft.runs[existingSlot] &&
            draft.runs[existingSlot].role === entryRole
          ) {
            draft.runs[existingSlot] = record;
            if (status !== 'running') {
              runSlotByRole.delete(entryRole);
            }
          } else {
            if (status === 'running') {
              runSlotByRole.set(entryRole, draft.runs.length);
            }
            draft.runs.push(record);
          }

          if (taskId) {
            const task = (draft.tasks || []).find((t) => t.id === taskId);
            if (task && (!entry.role || entryRole === task.role)) {
              if (model) task.model = model;
              if (effort) task.effort = effort;
            }
          }
        });
      },
    };

    if (typeof onFindings === 'function') {
      ctx.onFindings = onFindings;
    }
    return ctx;
  }

  async function runImplementAndQa(jobId, findingId, workers, checkoutDir, localUrl) {
    while (true) {
      const job = await store.getJob(jobId);
      const meta = await store.getMeta(jobId);
      const finding = job.findings.find((f) => f.id === findingId);
      if (!finding || finding.status !== 'approved') return;

      const option = (finding.options || []).find((o) => o.id === finding.selectedOptionId);
      if (!option) {
        throw new Error(`Approved option "${finding.selectedOptionId}" not found for finding "${findingId}"`);
      }

      const currentRevisions = Number(finding.revisions || 0);
      const savedState = meta.implementState?.[findingId] || { phase: 'implement', revision: currentRevisions };

      if (savedState.phase !== 'qa') {
        await store.updateJobAndMeta(jobId, (draftJob, draftMeta) => {
          draftJob.stage = 'implement';
          draftMeta.implementState[findingId] = { phase: 'implement', revision: currentRevisions };
        });

        await runWorkerTask({
          store,
          jobId,
          role: 'implement',
          target: finding.section || finding.id,
          findingId,
          buildWorkerCtx,
          checkoutDir,
          localUrl,
          fn: (implCtx) => workers.implement(implCtx, structuredClone(finding), structuredClone(option)),
        });

        await store.updateMeta(jobId, (draftMeta) => {
          draftMeta.implementState[findingId] = { phase: 'qa', revision: currentRevisions };
        });
      }

      await store.updateJob(jobId, (draft) => {
        draft.stage = 'qa';
      });

      const qaJob = await store.getJob(jobId);
      const qaFinding = qaJob.findings.find((f) => f.id === findingId);
      const qaResult = await runWorkerTask({
        store,
        jobId,
        role: 'qa',
        target: qaFinding.section || qaFinding.id,
        findingId,
        buildWorkerCtx,
        checkoutDir,
        localUrl,
        fn: (qaCtx) => workers.qa(qaCtx, structuredClone(qaFinding), structuredClone(option)),
      });

      if (!qaResult || typeof qaResult.pass !== 'boolean') {
        throw new Error(`QA worker for finding "${findingId}" must return { pass: boolean, feedback: string }`);
      }

      const feedback = typeof qaResult.feedback === 'string' ? qaResult.feedback : '';
      const createdAt = new Date().toISOString();

      if (qaResult.pass) {
        await store.updateJobAndMeta(jobId, (draftJob, draftMeta) => {
          const target = draftJob.findings.find((f) => f.id === findingId);
          if (target) {
            target.status = 'passed';
            target.qa = feedback;
            target.revisions = currentRevisions;
            target.history = target.history || [];
            target.history.push({ revision: currentRevisions, feedback, status: 'passed', createdAt });
          }
          delete draftMeta.implementState[findingId];
        });
        return;
      }

      if (currentRevisions >= maxRevisions) {
        await store.updateJobAndMeta(jobId, (draftJob, draftMeta) => {
          const target = draftJob.findings.find((f) => f.id === findingId);
          if (target) {
            target.status = 'escalated';
            target.qa = feedback;
            target.revisions = currentRevisions;
            target.history = target.history || [];
            target.history.push({ revision: currentRevisions, feedback, status: 'escalated', createdAt });
          }
          draftMeta.escalatedFindings = draftMeta.escalatedFindings || [];
          if (!draftMeta.escalatedFindings.includes(findingId)) {
            draftMeta.escalatedFindings.push(findingId);
          }
          delete draftMeta.implementState[findingId];
        });
        return;
      }

      const nextRevision = currentRevisions + 1;
      await store.updateJobAndMeta(jobId, (draftJob, draftMeta) => {
        const target = draftJob.findings.find((f) => f.id === findingId);
        if (target) {
          target.qa = feedback;
          target.revisions = nextRevision;
          target.history = target.history || [];
          target.history.push({ revision: currentRevisions, feedback, status: 'failed', createdAt });
        }
        draftMeta.implementState[findingId] = { phase: 'implement', revision: nextRevision };
      });
    }
  }

  async function executeJob(jobId) {
    let currentStage = 'ingest';
    try {
      const workers = await loadWorkers();

      await store.updateJob(jobId, (draft) => {
        draft.status = 'running';
        draft.stage = 'ingest';
        delete draft.error;
      });

      const { checkoutDir } = await ensureCheckout(jobId);
      const serverHandle = await ensureTargetServer(jobId, checkoutDir);
      const localUrl = serverHandle.url;

      // Stage 1: Baseline
      const metaAfterIngest = await store.getMeta(jobId);
      if (!metaAfterIngest.baselineDone) {
        currentStage = 'baseline';
        await store.updateJob(jobId, (draft) => {
          draft.stage = 'baseline';
        });

        const baselineRes = await runWorkerTask({
          store,
          jobId,
          role: 'baseline',
          target: 'site',
          buildWorkerCtx,
          checkoutDir,
          localUrl,
          fn: (ctx) => workers.baseline(ctx),
        });
        if (!baselineRes || typeof baselineRes !== 'object') {
          throw new Error('Baseline worker returned invalid result (expected { brief, routes })');
        }

        const rawRoutes = Array.isArray(baselineRes.routes) && baselineRes.routes.length > 0
          ? baselineRes.routes
          : [{ path: '/', status: 'discovered' }];

        const seenPaths = new Set();
        const normalizedRoutes = [];
        for (const r of rawRoutes) {
          if (!r || typeof r !== 'object') continue;
          const routePath = normalizeRoutePath(r.path);
          if (seenPaths.has(routePath)) continue;
          seenPaths.add(routePath);
          const routeRecord = {
            path: routePath,
            status: typeof r.status === 'string' && r.status ? r.status : 'discovered',
          };
          if (r.note) routeRecord.note = String(r.note);
          normalizedRoutes.push(routeRecord);
        }
        if (normalizedRoutes.length === 0) {
          normalizedRoutes.push({ path: '/', status: 'discovered' });
        }

        await store.updateJobAndMeta(jobId, (draftJob, draftMeta) => {
          draftJob.brief = typeof baselineRes.brief === 'string' ? baselineRes.brief : '';
          draftJob.routes = normalizedRoutes;
          draftMeta.baselineDone = true;
        });
      }

      // Stages 2 & 3: Streaming Route Analysis -> Bounded Concurrent Variant Design
      const artifactsDir = store.getArtifactsDir(jobId);
      const jobBeforeAudit = await store.getJob(jobId);
      const metaBeforeAudit = await store.getMeta(jobId);
      const remainingRoutes = (jobBeforeAudit.routes || []).filter(
        (r) => isAnalyzableRoute(r) && !metaBeforeAudit.analyzedRoutes.includes(r.path)
      );
      const initialFindingIds = (jobBeforeAudit.findings || [])
        .filter(
          (f) =>
            !isResolvedFinding(f) &&
            f.status !== 'approved' &&
            f.status !== 'escalated' &&
            !metaBeforeAudit.variantsDone.includes(f.id)
        )
        .map((f) => f.id);

      if (remainingRoutes.length > 0 || initialFindingIds.length > 0) {
        currentStage = remainingRoutes.length > 0 ? 'analyze' : 'variants';
        const coordinator = createAuditDesignCoordinator({
          jobId,
          store,
          workers,
          checkoutDir,
          localUrl,
          artifactsDir,
          remainingRoutes,
          initialFindingIds,
          maxAnalyzeConcurrency,
          maxDesignConcurrency,
          buildWorkerCtx,
          mergeAnalyzedFindings,
          normalizeOptions,
          isDefectsOnlyRoute,
          isResolvedFinding,
          isDisposed: () => disposed,
        });
        activeDesignRuntimes.set(jobId, coordinator);
        try {
          const streamRes = await coordinator.run();
          if (streamRes?.disposed) return;
          if (streamRes?.nextStage) currentStage = streamRes.nextStage;
        } finally {
          activeDesignRuntimes.delete(jobId);
        }
      }

      // Stage 4: Implement & QA any approved findings
      const jobBeforeImpl = await store.getJob(jobId);
      const approvedFindings = (jobBeforeImpl.findings || []).filter(
        (f) => f.status === 'approved'
      );
      if (approvedFindings.length > 0) {
        for (const approved of approvedFindings) {
          currentStage = 'implement';
          await runImplementAndQa(jobId, approved.id, workers, checkoutDir, localUrl);
        }
      }

      if (disposed) return;

      // Stage 5: Diff & Review/Complete transition
      currentStage = 'diff';
      await store.updateJob(jobId, (draft) => {
        draft.stage = 'diff';
      });
      const diffText = await computeDiff(jobId);

      const finalJob = await store.getJob(jobId);
      const hasEscalated = (finalJob.findings || []).some((f) => f.status === 'escalated');
      const allResolved = (finalJob.findings || []).every(isResolvedFinding);

      await store.updateJob(jobId, (draft) => {
        draft.diff = diffText;
        clearStaleActiveTasks(draft);
        if (allResolved) {
          draft.status = 'complete';
          draft.stage = 'complete';
        } else if (hasEscalated) {
          draft.status = 'review';
          draft.stage = 'escalated';
        } else {
          draft.status = 'review';
          draft.stage = 'review';
        }
        delete draft.error;
      });
    } catch (err) {
      const message = sanitizeErrorMessage(err);
      await store
        .updateJob(jobId, (draft) => {
          draft.status = 'error';
          draft.stage = draft.stage || currentStage;
          draft.error = `[${draft.stage}] ${message}`;
          for (const run of draft.runs || []) {
            if (run.status === 'running') run.status = 'error';
          }
          clearStaleActiveTasks(draft);
        })
        .catch(() => {});
    } finally {
      await stopJobServer(jobId);
      await cleanupTrackedWorktrees();
    }
  }

  function pumpQueue() {
    if (disposed || activeJobId || queuedJobIds.length === 0) return;
    const nextId = queuedJobIds.shift();
    activeJobId = nextId;

    executeJob(nextId)
      .catch(() => {})
      .finally(() => {
        activeJobId = null;
        resolveIdleWaiters(nextId);
        pumpQueue();
      });
  }

  function enqueueJob(jobId) {
    if (isJobActiveOrQueued(jobId)) return false;
    queuedJobIds.push(jobId);
    pumpQueue();
    return true;
  }

  async function listJobs() {
    await ensureRecovered();
    return store.listJobs();
  }

  async function getJob(jobId) {
    await ensureRecovered();
    return store.getJob(jobId);
  }

  async function createJob(input) {
    await ensureRecovered();
    if (!input || typeof input !== 'object') {
      throw new HttpError(400, 'Request body must be an object');
    }
    const repo = validateRepoInput(input.repo);
    const url = validateUrlInput(input.url);
    const launch = validateLaunchInput(input.launch);
    const referenceUrls = validateReferenceUrlsInput(input.referenceUrls);

    const job = await store.createJob({ repo, url, launch, referenceUrls });
    enqueueJob(job.id);
    return (await store.getJob(job.id)) || job;
  }

  function canCompleteOnKeep(draftJob, draftMeta) {
    if ((draftMeta.appendVariantsFor || []).length > 0) return false;
    const hasUnanalyzed = (draftJob.routes || []).some(
      (r) => isAnalyzableRoute(r) && !(draftMeta.analyzedRoutes || []).includes(r.path)
    );
    if (hasUnanalyzed) return false;
    if (draftJob.status !== 'review' && !draftMeta.baselineDone) return false;
    return (draftJob.findings || []).every(isResolvedFinding);
  }

  async function applyAction(jobId, payload) {
    await ensureRecovered();
    if (!isValidJobId(jobId)) {
      throw new HttpError(400, 'Invalid job id');
    }
    if (!payload || typeof payload !== 'object') {
      throw new HttpError(400, 'Action payload must be an object');
    }

    const action = payload.action;
    if (!ALLOWED_ACTIONS.has(action)) {
      throw new HttpError(400, `Unsupported action: ${String(action || '')}`);
    }

    const existing = await store.getJob(jobId);
    if (!existing) {
      throw new HttpError(404, 'Job not found');
    }

    if (action === 'resume') {
      const feedback = typeof payload.feedback === 'string' ? payload.feedback.trim() : '';
      const updated = await store.updateJob(jobId, (draft) => {
        if (isJobActiveOrQueued(jobId) || draft.status === 'running' || draft.status === 'queued') {
          throw new HttpError(409, 'Job is already running or queued');
        }
        if (draft.status === 'complete') {
          throw new HttpError(409, 'Completed job cannot be resumed');
        }
        draft.status = 'queued';
        delete draft.error;
        clearStaleActiveTasks(draft);
        if (payload.findingId && feedback) {
          const target = draft.findings.find((f) => f.id === payload.findingId);
          if (target && !isResolvedFinding(target)) {
            target.qa = feedback;
          }
        }
      });
      enqueueJob(jobId);
      return (await store.getJob(jobId)) || updated;
    }

    const findingId = typeof payload.findingId === 'string' ? payload.findingId.trim() : '';
    if (!findingId) {
      throw new HttpError(400, `findingId is required for action "${action}"`);
    }

    const optionId =
      action === 'approve' && typeof payload.optionId === 'string' ? payload.optionId.trim() : '';
    if (action === 'approve' && !optionId) {
      throw new HttpError(400, 'optionId is required for action "approve"');
    }
    const feedback = typeof payload.feedback === 'string' ? payload.feedback.trim() : '';

    let shouldComplete = false;
    let shouldEnqueueJob = false;
    let enqueueLiveDesign = false;

    await store.updateJobAndMeta(jobId, (draftJob, draftMeta) => {
      if (draftJob.status === 'complete') {
        throw new HttpError(409, 'Job is already complete');
      }

      const isActive = isJobActiveOrQueued(jobId) || draftJob.status === 'running' || draftJob.status === 'queued';
      const isStreamingReviewable =
        draftJob.status === 'running' &&
        (draftJob.stage === 'analyze' || draftJob.stage === 'variants') &&
        activeDesignRuntimes.has(jobId);

      if (isActive && !isStreamingReviewable) {
        throw new HttpError(409, 'Cannot apply review decision while job is running');
      }

      const finding = (draftJob.findings || []).find((f) => f.id === findingId);
      if (!finding) {
        throw new HttpError(404, `Finding not found: ${findingId}`);
      }
      if (finding.referenceOnly) {
        throw new HttpError(409, 'Homepage reference-only finding cannot be redesigned');
      }

      if (action === 'keep') {
        if (finding.status === 'kept') {
          throw new HttpError(409, 'Finding is already kept');
        }
        if (finding.status === 'approved' || finding.status === 'passed') {
          throw new HttpError(409, 'Approved or passed finding cannot be changed to kept');
        }
        if (finding.status === 'escalated') {
          throw new HttpError(409, 'Escalated finding cannot be changed to kept');
        }
        if ((draftMeta.escalatedFindings || []).includes(findingId)) {
          throw new HttpError(
            409,
            'Finding has failed implementation output from escalation and cannot be marked as kept'
          );
        }
        if (!isFindingDesignReady(draftJob, draftMeta, finding)) {
          throw new HttpError(409, 'Finding designs are not ready yet');
        }
        finding.status = 'kept';
        delete finding.selectedOptionId;
        if (!isStreamingReviewable) {
          const hasEscalated = draftJob.findings.some((f) => f.status === 'escalated');
          shouldComplete = canCompleteOnKeep(draftJob, draftMeta);
          if (!shouldComplete && hasEscalated) {
            draftJob.status = 'review';
            draftJob.stage = 'escalated';
          }
        }
        return;
      }

      if (action === 'another') {
        if (finding.status === 'approved' || finding.status === 'passed') {
          throw new HttpError(409, `Cannot request another variant for ${finding.status} finding`);
        }
        if (finding.status === 'kept') {
          throw new HttpError(409, 'Kept finding cannot request another variant');
        }
        if (isStreamingReviewable && finding.status !== 'pending') {
          throw new HttpError(409, `Cannot request another variant for ${finding.status} finding`);
        }
        if (!isFindingDesignReady(draftJob, draftMeta, finding)) {
          throw new HttpError(409, 'Finding is already awaiting new designs or designs are not ready yet');
        }
        const wasEscalated = finding.status === 'escalated';
        finding.status = 'pending';
        if (feedback) {
          finding.reviewerFeedback = feedback;
        }
        if (wasEscalated) {
          delete finding.selectedOptionId;
          finding.revisions = 0;
          if (feedback) {
            finding.qa = finding.qa ? `${finding.qa}\nUser feedback: ${feedback}` : feedback;
          }
          delete draftMeta.implementState[findingId];
        } else if (feedback) {
          finding.qa = feedback;
        }
        draftMeta.variantsDone = (draftMeta.variantsDone || []).filter((id) => id !== findingId);
        draftMeta.appendVariantsFor = draftMeta.appendVariantsFor || [];
        if (!draftMeta.appendVariantsFor.includes(findingId)) {
          draftMeta.appendVariantsFor.push(findingId);
        }
        if (isStreamingReviewable) {
          enqueueLiveDesign = true;
        } else {
          draftJob.status = 'queued';
          delete draftJob.error;
          shouldEnqueueJob = true;
        }
        return;
      }

      // action === 'approve'
      if (finding.status === 'passed') {
        throw new HttpError(409, 'Finding is already passed');
      }
      if (finding.status === 'kept') {
        throw new HttpError(409, 'Kept finding cannot be approved');
      }
      if (finding.status === 'escalated') {
        throw new HttpError(
          409,
          'Escalated finding requires requesting a fresh option ("another") before approving'
        );
      }
      if (finding.status === 'approved') {
        if (finding.selectedOptionId && finding.selectedOptionId !== optionId) {
          throw new HttpError(409, 'Finding already has a different approved option');
        }
        throw new HttpError(409, 'Finding is already approved');
      }
      if (!isFindingDesignReady(draftJob, draftMeta, finding)) {
        throw new HttpError(409, 'Finding designs are not ready yet');
      }
      const validOption = (finding.options || []).find((o) => o.id === optionId);
      if (!validOption) {
        throw new HttpError(400, `Option "${optionId}" does not exist on finding "${findingId}"`);
      }

      finding.status = 'approved';
      finding.selectedOptionId = optionId;
      if (finding.revisions === undefined) finding.revisions = 0;
      if (feedback) finding.qa = feedback;
      draftMeta.implementState = draftMeta.implementState || {};
      if (!draftMeta.implementState[findingId]) {
        draftMeta.implementState[findingId] = { phase: 'implement', revision: finding.revisions };
      }
      if (!isStreamingReviewable) {
        draftJob.status = 'queued';
        delete draftJob.error;
        shouldEnqueueJob = true;
      }
    });

    if (shouldComplete) {
      const diffText = await computeDiff(jobId);
      return store.updateJob(jobId, (draft) => {
        if (draft.status !== 'running' && (draft.findings || []).every(isResolvedFinding)) {
          draft.diff = diffText;
          draft.status = 'complete';
          draft.stage = 'complete';
          delete draft.error;
        }
      });
    }
    if (enqueueLiveDesign) {
      const runtime = activeDesignRuntimes.get(jobId);
      if (runtime) {
        await runtime.enqueueFindingIds([findingId]);
      }
    }
    if (shouldEnqueueJob) {
      enqueueJob(jobId);
    }
    return store.getJob(jobId);
  }

  async function waitForIdle(jobId) {
    if (!isJobActiveOrQueued(jobId)) return store.getJob(jobId);
    await new Promise((resolve) => {
      if (!isJobActiveOrQueued(jobId)) {
        resolve();
        return;
      }
      const list = idleWaiters.get(jobId) || [];
      list.push(resolve);
      idleWaiters.set(jobId, list);
    });
    return store.getJob(jobId);
  }

  async function dispose() {
    disposed = true;
    queuedJobIds.length = 0;
    const stopPromises = [];
    for (const id of Array.from(activeServers.keys())) {
      stopPromises.push(stopJobServer(id));
    }
    await Promise.all(stopPromises);
    await cleanupTrackedWorktrees();
  }

  return {
    store,
    listJobs,
    getJob,
    createJob,
    applyAction,
    waitForIdle,
    computeDiff,
    dispose,
    registerWorktree(repoDir, worktreePath) {
      trackedWorktrees.add({ repoDir, worktreePath });
    },
  };
}

const GLOBAL_ENGINE_KEY = '__reviewStudioEngineState__';

function getGlobalState() {
  if (!globalThis[GLOBAL_ENGINE_KEY]) {
    globalThis[GLOBAL_ENGINE_KEY] = {
      override: null,
      instances: new Map(),
      signalRegistered: false,
    };
  }
  return globalThis[GLOBAL_ENGINE_KEY];
}

function registerExitCleanup() {
  const state = getGlobalState();
  if (state.signalRegistered) return;
  state.signalRegistered = true;

  const cleanup = () => {
    const engines = [];
    if (state.override) engines.push(state.override);
    for (const eng of state.instances.values()) engines.push(eng);
    for (const eng of engines) {
      eng.dispose().catch(() => {});
    }
  };

  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);
  process.once('beforeExit', cleanup);
}

export function setEngineInstance(engine) {
  const state = getGlobalState();
  state.override = engine || null;
}

export function getEngine() {
  const state = getGlobalState();
  if (state.override) return state.override;

  const rootDir = path.resolve(
    process.env.REVIEW_STUDIO_DIR || path.join(process.cwd(), '.review-studio')
  );
  let instance = state.instances.get(rootDir);
  if (!instance) {
    instance = createEngine({ rootDir });
    state.instances.set(rootDir, instance);
    registerExitCleanup();
  }
  return instance;
}
