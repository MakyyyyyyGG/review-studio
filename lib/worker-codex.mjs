import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileExists, redactSecrets } from './worker-utils.mjs';

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const VALID_SANDBOXES = new Set(['read-only', 'workspace-write']);
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;

export const DEFAULT_ROLE_EFFORTS = Object.freeze({
  baseline: 'medium',
  analyze: 'medium',
  variants: 'high',
  implement: 'high',
  qa: 'high',
});

export function getRoleCodexConfig(role, ctx = {}) {
  const roleUpper = String(role || '').toUpperCase();
  const cfg = ctx?.codexConfig || {};
  const roleCfg = cfg.roles?.[role] || {};

  const configuredModel =
    roleCfg.model ||
    cfg.model ||
    process.env[`REVIEW_STUDIO_CODEX_MODEL_${roleUpper}`] ||
    process.env.REVIEW_STUDIO_CODEX_MODEL ||
    null;

  const rawEffort =
    roleCfg.effort ||
    cfg.effort ||
    process.env[`REVIEW_STUDIO_CODEX_EFFORT_${roleUpper}`] ||
    process.env.REVIEW_STUDIO_CODEX_EFFORT ||
    DEFAULT_ROLE_EFFORTS[role] ||
    'medium';

  const configuredEffort = VALID_EFFORTS.has(String(rawEffort).toLowerCase())
    ? String(rawEffort).toLowerCase()
    : 'medium';

  const timeoutMs =
    Number(roleCfg.timeoutMs || cfg.timeoutMs || process.env.REVIEW_STUDIO_CODEX_TIMEOUT_MS) ||
    (role === 'implement' || role === 'variants' ? 240_000 : 180_000);

  return { configuredModel, configuredEffort, timeoutMs };
}

async function resolveWindowsCmdShim(cmdPath) {
  const dir = path.dirname(cmdPath);
  const arch = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  const pkgArch = process.arch === 'arm64' ? 'codex-win32-arm64' : 'codex-win32-x64';

  const nativeCandidates = [
    path.join(dir, 'node_modules', '@openai', 'codex', 'vendor', arch, 'codex', 'codex.exe'),
    path.join(dir, 'node_modules', '@openai', pkgArch, 'vendor', arch, 'codex', 'codex.exe'),
    path.join(dir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', pkgArch, 'vendor', arch, 'codex', 'codex.exe'),
  ];

  for (const candidate of nativeCandidates) {
    if (await fileExists(candidate)) {
      return { command: candidate, prefixArgs: [], resolvedFrom: 'vendor-native-exe' };
    }
  }

  try {
    const content = await fs.readFile(cmdPath, 'utf8');
    const jsMatch = content.match(/"?(?:%dp0%|%~dp0)([^"\r\n]+?\.(?:m?js|cjs))"?/i);
    if (jsMatch && jsMatch[1]) {
      const rel = jsMatch[1].replace(/^[\\/]+/, '');
      const jsTarget = path.resolve(dir, rel);
      if (await fileExists(jsTarget)) {
        return { command: process.execPath, prefixArgs: [jsTarget], resolvedFrom: 'cmd-shim-node-js' };
      }
    }
  } catch {
    // Fall through to explicit error
  }

  throw new Error(
    `Found Windows wrapper ${cmdPath}, but could not locate native codex.exe or JS entrypoint for shell-free execution. Set REVIEW_STUDIO_CODEX_BIN to codex.exe.`
  );
}

export async function resolveCodexCommand(explicitBin = null) {
  const configured = explicitBin || process.env.REVIEW_STUDIO_CODEX_BIN || process.env.CODEX_BIN;
  if (configured) {
    const resolved = path.resolve(configured);
    if (await fileExists(resolved)) {
      const ext = path.extname(resolved).toLowerCase();
      if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
        return { command: process.execPath, prefixArgs: [resolved], resolvedFrom: 'explicit-js' };
      }
      if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
        return resolveWindowsCmdShim(resolved);
      }
      return { command: resolved, prefixArgs: [], resolvedFrom: 'explicit-bin' };
    }
    throw new Error(`Configured Codex binary does not exist: ${resolved}`);
  }

  const searchDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA;
    const localAppData = process.env.LOCALAPPDATA;
    const userProfile = process.env.USERPROFILE || os.homedir();
    if (appData) searchDirs.push(path.join(appData, 'npm'));
    if (localAppData) searchDirs.push(path.join(localAppData, 'Programs', 'codex'));
    if (userProfile) searchDirs.push(path.join(userProfile, '.cargo', 'bin'));
  }

  const seenDirs = new Set();
  const uniqueDirs = searchDirs.filter((d) => {
    const key = process.platform === 'win32' ? d.toLowerCase() : d;
    if (seenDirs.has(key)) return false;
    seenDirs.add(key);
    return true;
  });

  if (process.platform === 'win32') {
    for (const dir of uniqueDirs) {
      const exePath = path.join(dir, 'codex.exe');
      if (await fileExists(exePath)) {
        return { command: exePath, prefixArgs: [], resolvedFrom: 'path-native-exe' };
      }
    }
    for (const dir of uniqueDirs) {
      for (const ext of ['.cmd', '.bat']) {
        const shimPath = path.join(dir, `codex${ext}`);
        if (await fileExists(shimPath)) {
          return resolveWindowsCmdShim(shimPath);
        }
      }
    }
    throw new Error('Could not find native codex.exe on PATH or in npm global bin. Install Codex CLI or set REVIEW_STUDIO_CODEX_BIN.');
  }

  for (const dir of uniqueDirs) {
    const binPath = path.join(dir, 'codex');
    if (await fileExists(binPath)) {
      return { command: binPath, prefixArgs: [], resolvedFrom: 'path-bin' };
    }
  }
  throw new Error('Could not find codex CLI on PATH. Install Codex CLI or set REVIEW_STUDIO_CODEX_BIN.');
}

const BLOCKED_CODEX_ENV_PATTERN = /^(OPENAI|CODEX)_(?:.*_)?(?:API_KEY|BASE_URL|API_BASE)$/i;

export function buildCodexChildEnv(baseEnv = process.env) {
  const sanitized = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined) continue;
    if (BLOCKED_CODEX_ENV_PATTERN.test(key)) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

export function classifyCodexAuthFailure(output) {
  const text = typeof output === 'string' ? output : '';
  if (!text.trim()) return null;
  if (
    /forced_login_method/i.test(text) ||
    /logged\s+in\s+using\s+(?:an?\s+)?api[\s_-]*key/i.test(text) ||
    /api[\s_-]*key\s+(?:auth(?:entication)?|login)\s+(?:is\s+)?(?:not\s+allowed|disabled|forbidden|rejected)/i.test(text) ||
    /chatgpt\s+login\s+(?:is\s+)?required/i.test(text) ||
    /must\s+log\s*in\s+with\s+chatgpt/i.test(text)
  ) {
    return 'Codex CLI requires a local ChatGPT subscription login (API-key billing is disabled). Run "codex login" and sign in with ChatGPT.';
  }
  if (
    /not\s+logged\s+in/i.test(text) ||
    /please\s+(?:log\s*in|sign\s+in)|run\s+["'`]?codex\s+login["'`]?/i.test(text) ||
    /401\s+unauthorized|authentication\s+(?:required|failed)|missing\s+bearer/i.test(text)
  ) {
    return 'Codex CLI is not logged in with a local ChatGPT subscription. Run "codex login" and sign in with ChatGPT (API-key billing is disabled).';
  }
  return null;
}

export async function checkCodexLoginStatus({
  command,
  prefixArgs = [],
  cwd = process.cwd(),
  env = process.env,
  timeoutMs = 10_000,
  signal = null,
} = {}) {
  const target = command
    ? { command, prefixArgs }
    : await resolveCodexCommand();
  const childEnv = buildCodexChildEnv(env);
  const fullArgs = [...(target.prefixArgs || []), 'login', 'status'];

  const result = await new Promise((resolvePromise, rejectPromise) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const child = spawn(target.command, fullArgs, {
      cwd: path.resolve(cwd),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv,
    });

    let onAbort = null;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      if (err) rejectPromise(err);
      else resolvePromise(value);
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish(new Error('Codex login status preflight timed out.'));
    }, timeoutMs);

    if (signal) {
      onAbort = () => {
        try {
          child.kill();
        } catch {}
        finish(new Error('Codex login status preflight aborted.'));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 4096) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => finish(null, { code: code ?? 1, stdout, stderr }));
  });

  const combined = `${result.stdout}\n${result.stderr}`;
  if (/\bapi[\s_-]*key\b/i.test(combined)) {
    throw new Error(
      'Codex CLI is authenticated with an API key. Audit jobs require a local ChatGPT subscription login (run "codex login" with ChatGPT).',
    );
  }
  if (result.code !== 0 || !/\blogged\s+in\s+using\s+chatgpt\b/i.test(combined)) {
    throw new Error(
      'Codex CLI is not logged in with a local ChatGPT subscription. Run "codex login" and sign in with ChatGPT (API-key billing is disabled).',
    );
  }
  return { ok: true, method: 'chatgpt' };
}

export function buildCodexExecArgs({
  schemaPath,
  outputPath,
  cwd,
  sandbox = 'read-only',
  images = [],
  model = null,
  effort = null,
}) {
  if (!VALID_SANDBOXES.has(sandbox)) {
    throw new Error(`Invalid Codex sandbox mode: ${sandbox}`);
  }
  if (!schemaPath || !outputPath || !cwd) {
    throw new Error('schemaPath, outputPath, and cwd are required for codex exec');
  }

  const args = [
    'exec',
    '--skip-git-repo-check',
    '--output-schema',
    schemaPath,
    '--output-last-message',
    outputPath,
    '-C',
    cwd,
    '-s',
    sandbox,
    '-c',
    'forced_login_method="chatgpt"',
    '-c',
    'model_provider="openai"',
  ];

  for (const imagePath of images) {
    if (typeof imagePath === 'string' && imagePath.trim()) {
      args.push('-i', imagePath);
    }
  }

  if (model && typeof model === 'string' && model.trim()) {
    args.push('-m', model.trim());
  }

  if (effort && VALID_EFFORTS.has(String(effort).toLowerCase())) {
    args.push('-c', `model_reasoning_effort="${String(effort).toLowerCase()}"`);
  }

  args.push('--json', '-');
  return args;
}

function findNestedString(obj, keys, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const found = findNestedString(val, keys, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

export function parseCodexJsonl(stdoutText) {
  let verifiedModel = null;
  let verifiedEffort = null;
  let lastAssistantText = '';
  const errors = [];
  let eventCount = 0;

  const lines = String(stdoutText || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    eventCount += 1;

    if (!verifiedModel) {
      const m = findNestedString(event, ['model', 'model_name', 'modelId']);
      if (m) verifiedModel = m;
    }
    if (!verifiedEffort) {
      const e = findNestedString(event, ['model_reasoning_effort', 'reasoning_effort', 'effort']);
      if (e && VALID_EFFORTS.has(e.toLowerCase())) {
        verifiedEffort = e.toLowerCase();
      }
    }

    if (event.type === 'error' || event.type === 'turn.failed') {
      const msg =
        event.message ||
        event.error?.message ||
        (typeof event.error === 'string' ? event.error : '') ||
        'Codex execution error';
      errors.push(redactSecrets(msg));
    }

    if (event.type === 'item.completed' && event.item) {
      if (typeof event.item.text === 'string' && event.item.text.trim()) {
        lastAssistantText = event.item.text;
      } else if (Array.isArray(event.item.content)) {
        const texts = event.item.content
          .map((c) => (typeof c?.text === 'string' ? c.text : ''))
          .filter(Boolean);
        if (texts.length > 0) lastAssistantText = texts.join('\n');
      }
    }
  }

  return {
    eventCount,
    verifiedModel,
    verifiedEffort,
    lastAssistantText,
    errors,
  };
}

export function formatHonestRunRecord({
  role,
  configuredModel = null,
  configuredEffort = null,
  verifiedModel = null,
  verifiedEffort = null,
  status = 'complete',
}) {
  const modelLabel = verifiedModel
    ? configuredModel && configuredModel !== verifiedModel
      ? `${verifiedModel} (configured: ${configuredModel})`
      : verifiedModel
    : `${configuredModel || 'codex-default'} (unverified)`;

  const effortLabel = verifiedEffort
    ? configuredEffort && configuredEffort !== verifiedEffort
      ? `${verifiedEffort} (configured: ${configuredEffort})`
      : verifiedEffort
    : `${configuredEffort || 'codex-default'} (unverified)`;

  return {
    role,
    model: modelLabel,
    effort: effortLabel,
    status,
  };
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.unref();
    } catch {
      // Fallback below
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Process already exited
  }
}

function extractJsonObject(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    throw new Error('Codex returned empty structured output');
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error('Codex output was not valid JSON');
  }
}

export async function runCodexExec({
  role,
  prompt,
  schema,
  cwd,
  sandbox = 'read-only',
  images = [],
  model = null,
  effort = null,
  timeoutMs = 180_000,
  signal = null,
  codexBin = null,
  validate = null,
  codexRunner = null,
}) {
  // Explicitly labeled test double hook when provided by test harness
  if (typeof codexRunner === 'function') {
    const result = await codexRunner({
      role,
      prompt,
      schema,
      cwd,
      sandbox,
      images,
      model,
      effort,
      timeoutMs,
    });
    const parsed = result.data ?? result;
    if (typeof validate === 'function') validate(parsed);
    const verifiedModel = result.verifiedModel || null;
    const verifiedEffort = result.verifiedEffort || null;
    return {
      data: parsed,
      configuredModel: model,
      configuredEffort: effort,
      verifiedModel,
      verifiedEffort,
      runRecord: formatHonestRunRecord({
        role,
        configuredModel: model,
        configuredEffort: effort,
        verifiedModel,
        verifiedEffort,
        status: 'complete',
      }),
    };
  }

  const resolved = await resolveCodexCommand(codexBin);
  await checkCodexLoginStatus({
    command: resolved.command,
    prefixArgs: resolved.prefixArgs,
    cwd,
  });
  const existingImages = [];
  for (const img of images) {
    if (img && (await fileExists(img))) {
      existingImages.push(path.resolve(img));
    }
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `rs-codex-${crypto.randomBytes(4).toString('hex')}-`));
  const schemaPath = path.join(tempDir, 'schema.json');
  const outputPath = path.join(tempDir, 'last-message.json');

  try {
    await fs.writeFile(schemaPath, JSON.stringify(schema, null, 2), 'utf8');
    const execArgs = buildCodexExecArgs({
      schemaPath,
      outputPath,
      cwd: path.resolve(cwd),
      sandbox,
      images: existingImages,
      model,
      effort,
    });

    const fullArgs = [...resolved.prefixArgs, ...execArgs];

    const procResult = await new Promise((resolvePromise, rejectPromise) => {
      let stdout = '';
      let stderr = '';
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let timedOut = false;
      let aborted = false;
      let settled = false;

      const child = spawn(resolved.command, fullArgs, {
        cwd: path.resolve(cwd),
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildCodexChildEnv(process.env),
      });

      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
        if (err) {
          rejectPromise(err);
          return;
        }
        const exitCode = value?.exitCode ?? value?.code ?? 0;
        if (exitCode !== 0 && !timedOut && !aborted) {
          const authError = classifyCodexAuthFailure(`${stderr}\n${stdout}`);
          if (authError) {
            rejectPromise(new Error(authError));
            return;
          }
        }
        resolvePromise(value);
      };

      const onAbort = () => {
        aborted = true;
        killProcessTree(child);
        finish(new Error(`Codex ${role} cancelled by abort signal`));
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
        finish(new Error(`Codex ${role} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      child.stdout.on('data', (chunk) => {
        if (stdoutBytes < MAX_CAPTURE_BYTES) {
          stdout += chunk.toString('utf8');
          stdoutBytes += chunk.length;
        }
      });

      child.stderr.on('data', (chunk) => {
        if (stderrBytes < MAX_CAPTURE_BYTES) {
          stderr += chunk.toString('utf8');
          stderrBytes += chunk.length;
        }
      });

      child.on('error', (err) => {
        finish(new Error(`Failed to start Codex CLI (${role}): ${redactSecrets(err.message)}`));
      });

      child.on('close', (code) => {
        if (timedOut || aborted) return;
        finish(null, { code: code ?? 1, stdout, stderr });
      });

      child.stdin.on('error', () => {
        // Ignore EPIPE if process exits early
      });
      child.stdin.end(String(prompt || ''), 'utf8');
    });

    const parsedJsonl = parseCodexJsonl(procResult.stdout);

    if (procResult.code !== 0) {
      const detail = parsedJsonl.errors[0] || redactSecrets(procResult.stderr.trim().slice(0, 500)) || `exit code ${procResult.code}`;
      const err = new Error(`Codex ${role} failed: ${detail}`);
      err.runRecord = formatHonestRunRecord({
        role,
        configuredModel: model,
        configuredEffort: effort,
        verifiedModel: parsedJsonl.verifiedModel,
        verifiedEffort: parsedJsonl.verifiedEffort,
        status: 'error',
      });
      throw err;
    }

    let rawOutput = '';
    if (await fileExists(outputPath)) {
      rawOutput = await fs.readFile(outputPath, 'utf8');
    }
    if (!rawOutput.trim() && parsedJsonl.lastAssistantText) {
      rawOutput = parsedJsonl.lastAssistantText;
    }

    const data = extractJsonObject(rawOutput);
    if (typeof validate === 'function') {
      validate(data);
    }

    return {
      data,
      configuredModel: model,
      configuredEffort: effort,
      verifiedModel: parsedJsonl.verifiedModel,
      verifiedEffort: parsedJsonl.verifiedEffort,
      runRecord: formatHonestRunRecord({
        role,
        configuredModel: model,
        configuredEffort: effort,
        verifiedModel: parsedJsonl.verifiedModel,
        verifiedEffort: parsedJsonl.verifiedEffort,
        status: 'complete',
      }),
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
