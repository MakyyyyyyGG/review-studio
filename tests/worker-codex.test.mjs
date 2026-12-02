import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildCodexChildEnv,
  buildCodexExecArgs,
  checkCodexLoginStatus,
  classifyCodexAuthFailure,
  formatHonestRunRecord,
  parseCodexJsonl,
  resolveCodexCommand,
  runCodexExec,
} from '../lib/worker-codex.mjs';
import { redactSecrets } from '../lib/worker-utils.mjs';

test('buildCodexExecArgs builds shell-free codex exec argv with images and schema', () => {
  const args = buildCodexExecArgs({
    schemaPath: 'C:\\tmp\\schema.json',
    outputPath: 'C:\\tmp\\out.json',
    cwd: 'C:\\repo',
    sandbox: 'read-only',
    images: ['C:\\art\\desktop.png', 'C:\\art\\mobile.png'],
    model: 'gpt-5.4',
    effort: 'high',
  });

  assert.deepEqual(args, [
    'exec',
    '--skip-git-repo-check',
    '--output-schema',
    'C:\\tmp\\schema.json',
    '--output-last-message',
    'C:\\tmp\\out.json',
    '-C',
    'C:\\repo',
    '-s',
    'read-only',
    '-c',
    'forced_login_method="chatgpt"',
    '-c',
    'model_provider="openai"',
    '-i',
    'C:\\art\\desktop.png',
    '-i',
    'C:\\art\\mobile.png',
    '-m',
    'gpt-5.4',
    '-c',
    'model_reasoning_effort="high"',
    '--json',
    '-',
  ]);
});

test('buildCodexChildEnv strips API keys and base URL overrides while preserving local auth env', () => {
  const env = buildCodexChildEnv({
    PATH: '/usr/bin',
    CODEX_HOME: 'C:\\Users\\Mark\\.codex',
    USERPROFILE: 'C:\\Users\\Mark',
    CODEX_API_KEY: 'sk-codex-secret',
    OPENAI_API_KEY: 'sk-openai-secret',
    openai_api_key: 'sk-lower-secret',
    OPENAI_BASE_URL: 'https://proxy.example.com/v1',
    OPENAI_API_BASE: 'https://proxy.example.com/v1',
    CODEX_BASE_URL: 'https://proxy.example.com/v1',
    CODEX_API_BASE_URL: 'https://proxy.example.com/v1',
  });

  assert.deepEqual(env, {
    PATH: '/usr/bin',
    CODEX_HOME: 'C:\\Users\\Mark\\.codex',
    USERPROFILE: 'C:\\Users\\Mark',
  });
});

test('checkCodexLoginStatus validates ChatGPT subscription login and rejects API-key or logged-out CLI without leaking raw status', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-auth-preflight-'));
  const fakeCliPath = path.join(tmpDir, 'fake-codex.mjs');
  await fs.writeFile(
    fakeCliPath,
    [
      'const args = process.argv.slice(2);',
      'if (args[0] !== "login" || args[1] !== "status") { process.stderr.write("unexpected args"); process.exit(2); }',
      'if (process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY || process.env.OPENAI_BASE_URL) { process.stderr.write("leaked env"); process.exit(3); }',
      'const mode = process.env.FAKE_CODEX_AUTH_MODE;',
      'if (mode === "chatgpt") { console.log("Logged in using ChatGPT"); process.exit(0); }',
      'if (mode === "apikey") { console.log("Logged in using an API key (sk-raw-secret-123)"); process.exit(0); }',
      'console.error("Not logged in (raw-status-token-456)");',
      'process.exit(1);',
    ].join('\n'),
    'utf8',
  );

  try {
    const baseEnv = {
      ...process.env,
      OPENAI_API_KEY: 'sk-should-be-stripped',
      CODEX_API_KEY: 'sk-should-be-stripped',
      OPENAI_BASE_URL: 'https://evil.example/v1',
    };

    const ok = await checkCodexLoginStatus({
      command: process.execPath,
      prefixArgs: [fakeCliPath],
      cwd: tmpDir,
      env: { ...baseEnv, FAKE_CODEX_AUTH_MODE: 'chatgpt' },
    });
    assert.deepEqual(ok, { ok: true, method: 'chatgpt' });

    await assert.rejects(
      () =>
        checkCodexLoginStatus({
          command: process.execPath,
          prefixArgs: [fakeCliPath],
          cwd: tmpDir,
          env: { ...baseEnv, FAKE_CODEX_AUTH_MODE: 'apikey' },
        }),
      (err) => {
        assert.match(err.message, /ChatGPT subscription/i);
        assert.doesNotMatch(err.message, /sk-raw-secret-123/);
        return true;
      },
    );

    await assert.rejects(
      () =>
        checkCodexLoginStatus({
          command: process.execPath,
          prefixArgs: [fakeCliPath],
          cwd: tmpDir,
          env: { ...baseEnv, FAKE_CODEX_AUTH_MODE: 'loggedout' },
        }),
      (err) => {
        assert.match(err.message, /not logged in/i);
        assert.doesNotMatch(err.message, /raw-status-token-456/);
        return true;
      },
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('classifyCodexAuthFailure detects forced_login_method and logged-out errors without leaking raw output', () => {
  const keyMsg = classifyCodexAuthFailure('Error: forced_login_method requires ChatGPT (token-xyz)');
  assert.match(keyMsg, /ChatGPT subscription/i);
  assert.doesNotMatch(keyMsg, /token-xyz/);

  const loggedOutMsg = classifyCodexAuthFailure('401 Unauthorized: run `codex login` (secret-abc)');
  assert.match(loggedOutMsg, /not logged in/i);
  assert.doesNotMatch(loggedOutMsg, /secret-abc/);

  assert.equal(classifyCodexAuthFailure('SyntaxError: Unexpected token in JSON'), null);
});

test('parseCodexJsonl and formatHonestRunRecord report verified vs unverified model/effort honestly', () => {
  const jsonlWithMeta = [
    JSON.stringify({ type: 'session_meta', payload: { model: 'gpt-5.4-codex', reasoning_effort: 'high' } }),
    JSON.stringify({ type: 'item.completed', item: { text: '{"ok":true}' } }),
  ].join('\n');

  const parsed = parseCodexJsonl(jsonlWithMeta);
  assert.equal(parsed.verifiedModel, 'gpt-5.4-codex');
  assert.equal(parsed.verifiedEffort, 'high');

  const verifiedRecord = formatHonestRunRecord({
    role: 'analyze',
    configuredModel: 'gpt-5.4-codex',
    configuredEffort: 'high',
    verifiedModel: parsed.verifiedModel,
    verifiedEffort: parsed.verifiedEffort,
    status: 'complete',
  });
  assert.equal(verifiedRecord.model, 'gpt-5.4-codex');
  assert.equal(verifiedRecord.effort, 'high');

  const unverifiedRecord = formatHonestRunRecord({
    role: 'analyze',
    configuredModel: 'gpt-5.4',
    configuredEffort: 'medium',
    verifiedModel: null,
    verifiedEffort: null,
    status: 'complete',
  });
  assert.match(unverifiedRecord.model, /unverified/i);
  assert.match(unverifiedRecord.effort, /unverified/i);
});

test('redactSecrets scrubs bearer tokens, API keys, and JWTs', () => {
  const dirty =
    'Authorization: Bearer abcdef1234567890 OPENAI_API_KEY=sk-proj-1234567890abcdef jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdef1234567890';
  const clean = redactSecrets(dirty);
  assert.doesNotMatch(clean, /abcdef1234567890/);
  assert.doesNotMatch(clean, /sk-proj-/);
  assert.doesNotMatch(clean, /eyJhbGci/);
  assert.match(clean, /REDACTED/);
});

test('resolveCodexCommand resolves Windows .cmd shim to native JS entrypoint without shell', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-shim-test-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  const jsEntry = path.join(tmpDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  await fs.mkdir(path.dirname(jsEntry), { recursive: true });
  await fs.writeFile(jsEntry, 'console.log("stub");\n', 'utf8');

  const cmdShim = path.join(tmpDir, 'codex.cmd');
  await fs.writeFile(
    cmdShim,
    '@ECHO off\r\nnode "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
    'utf8'
  );

  if (process.platform === 'win32') {
    const resolved = await resolveCodexCommand(cmdShim);
    assert.equal(resolved.command, process.execPath);
    assert.deepEqual(resolved.prefixArgs, [jsEntry]);
  } else {
    const resolved = await resolveCodexCommand(jsEntry);
    assert.equal(resolved.command, process.execPath);
    assert.deepEqual(resolved.prefixArgs, [jsEntry]);
  }
});

test('runCodexExec spawns shell-free process, pipes stdin, passes images, reads structured output, and enforces timeout', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-codex-proc-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  const imgFile = path.join(tmpDir, 'sample.png');
  await fs.writeFile(imgFile, Buffer.from([137, 80, 78, 71]));

  // TEST DOUBLE: fake Codex CLI Node script implementing `codex exec` flags & stdin/stdout contract
  const fakeCodexScript = path.join(tmpDir, 'fake-codex-cli.mjs');
  await fs.writeFile(
    fakeCodexScript,
    `
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'login' && args[1] === 'status') {
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
let outFile = null;
let images = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--output-last-message') outFile = args[i + 1];
  if (args[i] === '-i') images.push(args[i + 1]);
}
let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;
if (stdin.includes('TRIGGER_TIMEOUT')) {
  await new Promise((r) => setTimeout(r, 5000));
}
console.log(JSON.stringify({ type: 'session_meta', payload: { model: 'gpt-5.4-codex', reasoning_effort: 'medium' } }));
fs.writeFileSync(outFile, JSON.stringify({ echoedPrompt: stdin.trim(), imageCount: images.length }), 'utf8');
`,
    'utf8'
  );

  const res = await runCodexExec({
    role: 'analyze',
    prompt: 'Analyze homepage layout',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['echoedPrompt', 'imageCount'],
      properties: {
        echoedPrompt: { type: 'string' },
        imageCount: { type: 'number' },
      },
    },
    cwd: tmpDir,
    sandbox: 'read-only',
    images: [imgFile],
    effort: 'medium',
    codexBin: fakeCodexScript,
  });

  assert.equal(res.data.echoedPrompt, 'Analyze homepage layout');
  assert.equal(res.data.imageCount, 1);
  assert.equal(res.verifiedModel, 'gpt-5.4-codex');
  assert.equal(res.verifiedEffort, 'medium');
  assert.equal(res.runRecord.status, 'complete');

  await assert.rejects(
    () =>
      runCodexExec({
        role: 'analyze',
        prompt: 'TRIGGER_TIMEOUT',
        schema: { type: 'object', additionalProperties: false, required: [], properties: {} },
        cwd: tmpDir,
        sandbox: 'read-only',
        timeoutMs: 250,
        codexBin: fakeCodexScript,
      }),
    /timed out/i
  );
});
