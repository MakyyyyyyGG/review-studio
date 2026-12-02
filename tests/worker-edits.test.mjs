import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assertSafeCheckoutFile,
  isAllowedSourcePath,
  listCheckoutSourceFiles,
  stageAndApplyEdits,
} from '../lib/worker-edits.mjs';
import { implement, qa } from '../lib/workers.mjs';

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

async function createScratchRepo() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-edits-repo-'));
  const checkoutDir = path.join(root, 'checkout');
  const artifactsDir = path.join(root, 'artifacts');
  await fs.mkdir(checkoutDir, { recursive: true });
  await fs.mkdir(artifactsDir, { recursive: true });

  await fs.writeFile(
    path.join(checkoutDir, 'index.html'),
    `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Demo</title><link rel="stylesheet" href="/styles.css"></head>
<body>
<header id="site-header"><a href="/">Demo</a><nav><a href="/pricing">Pricing</a></nav></header>
<main><section id="hero"><h1>Hello World</h1><p>Original real copy.</p><a href="/pricing" class="cta">Start</a></section></main>
</body>
</html>\n`,
    'utf8'
  );
  await fs.writeFile(
    path.join(checkoutDir, 'styles.css'),
    `body { margin: 0; font-family: system-ui; color: #111; background: #fff; }
#site-header { display: flex; gap: 16px; padding: 12px 24px; background: #eee; }
#hero { padding: 40px 24px; }
`,
    'utf8'
  );
  await fs.writeFile(path.join(checkoutDir, '.env'), 'SECRET_KEY=topsecret\n', 'utf8');
  await fs.writeFile(path.join(checkoutDir, 'deploy.ps1'), 'Write-Host "nope"\n', 'utf8');
  await fs.mkdir(path.join(checkoutDir, 'node_modules', 'pkg'), { recursive: true });
  await fs.writeFile(path.join(checkoutDir, 'node_modules', 'pkg', 'index.js'), 'export default 1;\n', 'utf8');

  return { root, checkoutDir, artifactsDir };
}

test('source allowlist and safe checkout containment block secrets, scripts, traversal, and symlinks', async (t) => {
  const { root, checkoutDir } = await createScratchRepo();
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  assert.equal(isAllowedSourcePath('index.html'), true);
  assert.equal(isAllowedSourcePath('styles.css'), true);
  assert.equal(isAllowedSourcePath('.env'), false);
  assert.equal(isAllowedSourcePath('.env.local'), false);
  assert.equal(isAllowedSourcePath('.git/config'), false);
  assert.equal(isAllowedSourcePath('node_modules/pkg/index.js'), false);
  assert.equal(isAllowedSourcePath('deploy.ps1'), false);
  assert.equal(isAllowedSourcePath('scripts/run.cmd'), false);
  assert.equal(isAllowedSourcePath('../outside.html'), false);

  const listed = await listCheckoutSourceFiles(checkoutDir);
  assert.deepEqual(listed, ['index.html', 'styles.css']);

  await assert.rejects(() => assertSafeCheckoutFile(checkoutDir, '../outside.html'), /Disallowed|unsafe/i);
  await assert.rejects(() => assertSafeCheckoutFile(checkoutDir, '.env'), /Disallowed|unsafe/i);

  const outsideFile = path.join(root, 'secret-outside.html');
  await fs.writeFile(outsideFile, '<p>outside</p>', 'utf8');
  const linkPath = path.join(checkoutDir, 'escape.html');
  let symlinkCreated = false;
  try {
    await fs.symlink(outsideFile, linkPath);
    symlinkCreated = true;
  } catch {
    // Symlink creation may require Developer Mode on some Windows hosts
  }
  if (symlinkCreated) {
    await assert.rejects(() => assertSafeCheckoutFile(checkoutDir, 'escape.html'), /symlink/i);
  }
});

test('stageAndApplyEdits validates unique match, stale hashes, no-op, styleOnly guard, and rolls back on partial write failure', async (t) => {
  const { root, checkoutDir } = await createScratchRepo();
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const origHtml = await fs.readFile(path.join(checkoutDir, 'index.html'), 'utf8');
  const origCss = await fs.readFile(path.join(checkoutDir, 'styles.css'), 'utf8');

  // Wrong location fails without changing disk
  await assert.rejects(
    () =>
      stageAndApplyEdits({
        checkoutDir,
        edits: [{ file: 'styles.css', sourceHash: sha256(origCss), op: 'replace', old: '#missing {}', new: '#x {}' }],
      }),
    /not found/i
  );

  // Stale hash rejected
  await assert.rejects(
    () =>
      stageAndApplyEdits({
        checkoutDir,
        edits: [{ file: 'styles.css', sourceHash: 'deadbeef0000', op: 'replace', old: '#hero { padding: 40px 24px; }', new: '#hero { padding: 48px 24px; }' }],
      }),
    /Stale sourceHash/i
  );

  // No-op rejected
  await assert.rejects(
    () =>
      stageAndApplyEdits({
        checkoutDir,
        edits: [{ file: 'styles.css', sourceHash: sha256(origCss), op: 'replace', old: '#hero { padding: 40px 24px; }', new: '#hero { padding: 40px 24px; }' }],
      }),
    /no-op|zero file changes/i
  );

  // styleOnly guard rejects HTML copy rewrites
  await assert.rejects(
    () =>
      stageAndApplyEdits({
        checkoutDir,
        optionSpec: { replaceMode: 'styleOnly', css: '#hero { background: #fafafa; }' },
        edits: [{ file: 'index.html', sourceHash: sha256(origHtml), op: 'replace', old: 'Original real copy.', new: 'Rewritten copy.' }],
      }),
    /styleOnly/i
  );

  // Partial failure rolls back first file atomically
  let writeCount = 0;
  await assert.rejects(
    () =>
      stageAndApplyEdits({
        checkoutDir,
        edits: [
          {
            file: 'styles.css',
            sourceHash: sha256(origCss),
            op: 'insert_after',
            old: '#hero { padding: 40px 24px; }',
            new: '\n#hero h1 { font-size: 2.5rem; }',
          },
          {
            file: 'index.html',
            sourceHash: sha256(origHtml),
            op: 'replace',
            old: 'class="cta"',
            new: 'class="cta primary"',
          },
        ],
        writeFileFn: async (absPath, buf) => {
          writeCount += 1;
          if (writeCount === 2) throw new Error('Simulated disk full');
          await fs.writeFile(absPath, buf);
        },
      }),
    /Rolled back 1 file/i
  );
  assert.equal(await fs.readFile(path.join(checkoutDir, 'styles.css'), 'utf8'), origCss);
  assert.equal(await fs.readFile(path.join(checkoutDir, 'index.html'), 'utf8'), origHtml);
});

test('implement uses read-only Codex edit authoring on real git scratch repo, handles idempotent retries, fails no-op, and passes Playwright QA', async (t) => {
  const { root, checkoutDir, artifactsDir } = await createScratchRepo();
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  try {
    execFileSync('git', ['-C', checkoutDir, 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', checkoutDir, 'config', 'user.email', 'qa@example.test'], { stdio: 'ignore' });
    execFileSync('git', ['-C', checkoutDir, 'config', 'user.name', 'QA'], { stdio: 'ignore' });
    execFileSync('git', ['-C', checkoutDir, 'add', 'index.html', 'styles.css'], { stdio: 'ignore' });
    execFileSync('git', ['-C', checkoutDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  } catch {
    // Allow test to run even if git commit is unavailable
  }

  const server = http.createServer(async (req, res) => {
    const p = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (p === '/styles.css') {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' });
      res.end(await fs.readFile(path.join(checkoutDir, 'styles.css'), 'utf8'));
      return;
    }
    if (p === '/' || p === '/pricing') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(await fs.readFile(path.join(checkoutDir, 'index.html'), 'utf8'));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const localUrl = `http://127.0.0.1:${port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const finding = {
    id: 'f-hero-style',
    section: 'Hero',
    issue: 'Hero lacks visual prominence.',
    impact: 'Weak first impression.',
    routes: ['/'],
    targetSelector: '#hero',
    before: { desktop: '', mobile: '' },
  };
  const specRel = 'variants/f-hero-style/opt-style-spec.json';
  await fs.mkdir(path.join(artifactsDir, 'variants', 'f-hero-style'), { recursive: true });
  await fs.writeFile(
    path.join(artifactsDir, specRel),
    JSON.stringify({
      option: {
        id: 'opt-style',
        title: 'High Contrast Hero Surface',
        rationale: 'Adds crisp contrast and CTA emphasis.',
        targetSelector: '#hero',
        replaceMode: 'styleOnly',
        html: '',
        css: '#hero { background: #0f172a; color: #f8fafc; padding: 56px 32px; }\n#hero .cta { background: #38bdf8; color: #0f172a; padding: 10px 18px; border-radius: 999px; }',
        js: '',
        implementationNotes: 'Append scoped hero styles to styles.css.',
      },
    }),
    'utf8'
  );
  const option = {
    id: 'opt-style',
    title: 'High Contrast Hero Surface',
    rationale: 'Adds crisp contrast and CTA emphasis.',
    desktop: '',
    mobile: '',
    specPath: specRel,
  };

  // No-op Codex proposal fails with actionable error instead of succeeding
  await assert.rejects(
    () =>
      implement(
        {
          job: { id: 'j-noop', brief: 'Demo' },
          checkout: checkoutDir,
          artifactsDir,
          localUrl,
          codexRunner: async ({ sandbox }) => {
            assert.equal(sandbox, 'read-only');
            return {
              data: {
                summary: 'Workspace rejected write',
                alreadyApplied: false,
                statusReason: 'sandbox read-only',
                edits: [],
                verificationNotes: '',
              },
            };
          },
          runLog: async () => {},
        },
        finding,
        option
      ),
    /No executable source edits|Implement failed/i
  );

  // Real staged apply via read-only Codex proposal
  let codexCalls = 0;
  const origCss = await fs.readFile(path.join(checkoutDir, 'styles.css'), 'utf8');
  const ctx = {
    job: { id: 'j-ok', brief: 'Demo' },
    checkout: checkoutDir,
    artifactsDir,
    localUrl,
    codexRunner: async ({ role, sandbox, prompt }) => {
      codexCalls += 1;
      assert.equal(sandbox, 'read-only');
      if (role === 'implement') {
        assert.doesNotMatch(prompt, /SECRET_KEY=topsecret/);
        assert.match(prompt, /STYLE-ONLY OPTION REQUIREMENT/);
        return {
          data: {
            summary: 'Transferred approved hero CSS into styles.css.',
            alreadyApplied: false,
            statusReason: '',
            edits: [
              {
                file: 'styles.css',
                sourceHash: sha256(origCss),
                op: 'insert_after',
                old: '#hero { padding: 40px 24px; }',
                new: '\n#hero { background: #0f172a; color: #f8fafc; padding: 56px 32px; }\n#hero .cta { background: #38bdf8; color: #0f172a; padding: 10px 18px; border-radius: 999px; }',
              },
            ],
            verificationNotes: 'Scoped to #hero in styles.css without altering HTML copy.',
          },
        };
      }
      if (role === 'qa') {
        return {
          data: {
            pass: true,
            feedback: 'Hero dark surface and CTA pill verified live.',
            visualMatchScore: 0.97,
            failedChecks: [],
          },
        };
      }
      throw new Error(`Unexpected role ${role}`);
    },
    runLog: async () => {},
  };

  const applied = await implement(ctx, finding, option);
  assert.deepEqual(applied.changedFiles, ['styles.css']);
  const updatedCss = await fs.readFile(path.join(checkoutDir, 'styles.css'), 'utf8');
  assert.match(updatedCss, /#0f172a/);

  // Idempotent retry for same option does not re-call Codex or duplicate CSS
  const retry = await implement(ctx, finding, option);
  assert.equal(retry.alreadyApplied, true);
  assert.equal(codexCalls, 1);

  // QA passes against live updated server
  const qaRes = await qa(ctx, finding, option);
  assert.equal(qaRes.pass, true);
});

test('styleOnly CSS scope validator blocks :has() sibling smuggling and global rules while permitting approved target variations and 2-proposal retry recovery', async (t) => {
  const { root, checkoutDir, artifactsDir } = await createScratchRepo();
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const baseCss = `body { margin: 0; font-family: system-ui; }
.flicker-badge { opacity: 0.7; }
main > .project-strip { display: flex; gap: 12px; padding: 16px; }
`;
  await fs.writeFile(path.join(checkoutDir, 'styles.css'), baseCss, 'utf8');

  const finding = {
    id: 'f-strip',
    section: 'Project Strip',
    issue: 'Project strip needs clearer visual framing.',
    impact: 'Improves scannability.',
    routes: ['/'],
    targetSelector: 'main > div.project-strip',
    before: { desktop: '', mobile: '' },
  };
  const keptBadge = {
    id: 'f-badge',
    section: 'Case Study Archive',
    targetSelector: '.flicker-badge',
    status: 'kept',
  };
  const optionSpec = {
    id: 'opt-strip',
    title: 'Structured Project Strip',
    rationale: 'Refines strip grid and hover craft.',
    targetSelector: 'main > div.project-strip',
    replaceMode: 'styleOnly',
    html: '',
    css: `main > .project-strip { display: grid; gap: 16px; }
main > .project-strip a:hover { opacity: 0.9; }
@media (max-width: 768px) { main > .project-strip { grid-template-columns: 1fr; } }`,
    js: '',
  };

  // Exact pilot regression: :has() sibling smuggling to kept .flicker-badge MUST be rejected
  await assert.rejects(
    () =>
      stageAndApplyEdits({
        checkoutDir,
        finding,
        optionSpec,
        keptFindings: [keptBadge],
        edits: [
          {
            file: 'styles.css',
            sourceHash: sha256(baseCss),
            op: 'insert_after',
            old: 'main > .project-strip { display: flex; gap: 12px; padding: 16px; }',
            new: '\nmain:has(> .project-strip) > .flicker-badge { opacity: 1; }',
          },
        ],
      }),
    /styleOnly CSS scope violation.*flicker-badge.*clean isolated baseline/i
  );

  // Sibling combinator, comma-smuggling, and global :root custom properties MUST be rejected
  for (const badRule of [
    '\nmain > .project-strip + .flicker-badge { opacity: 1; }',
    '\nmain > .project-strip, .flicker-badge { opacity: 1; }',
    '\n:root { --accent: #ff0000; }',
  ]) {
    await assert.rejects(
      () =>
        stageAndApplyEdits({
          checkoutDir,
          finding,
          optionSpec,
          keptFindings: [keptBadge],
          edits: [
            {
              file: 'styles.css',
              sourceHash: sha256(baseCss),
              op: 'insert_after',
              old: 'main > .project-strip { display: flex; gap: 12px; padding: 16px; }',
              new: badRule,
            },
          ],
        }),
      /styleOnly CSS scope violation/i
    );
  }
  assert.equal(await fs.readFile(path.join(checkoutDir, 'styles.css'), 'utf8'), baseCss);

  // Permitted target-only variations: approved selector, equivalent main>div.project-strip, media/hover/pseudo, descendant, background correction
  const specRel = 'variants/f-strip/opt-strip-spec.json';
  await fs.mkdir(path.join(artifactsDir, 'variants', 'f-strip'), { recursive: true });
  await fs.writeFile(path.join(artifactsDir, specRel), JSON.stringify({ option: optionSpec }), 'utf8');

  let attempts = 0;
  const res = await implement(
    {
      job: { id: 'j-strip', brief: 'Demo', findings: [keptBadge, finding] },
      checkout: checkoutDir,
      artifactsDir,
      maxEditAttempts: 2,
      codexRunner: async ({ prompt }) => {
        attempts += 1;
        if (attempts === 1) {
          return {
            data: {
              summary: 'Smuggled badge fix',
              alreadyApplied: false,
              statusReason: '',
              edits: [
                {
                  file: 'styles.css',
                  sourceHash: sha256(baseCss),
                  op: 'insert_after',
                  old: 'main > .project-strip { display: flex; gap: 12px; padding: 16px; }',
                  new: '\nmain:has(> .project-strip) > .flicker-badge { opacity: 1; }',
                },
              ],
              verificationNotes: '',
            },
          };
        }
        assert.match(prompt, /styleOnly CSS scope violation/i);
        return {
          data: {
            summary: 'Scoped project-strip styling only',
            alreadyApplied: false,
            statusReason: '',
            edits: [
              {
                file: 'styles.css',
                sourceHash: sha256(baseCss),
                op: 'insert_after',
                old: 'main > .project-strip { display: flex; gap: 12px; padding: 16px; }',
                new:
                  '\nmain>div.project-strip { display: grid; gap: 16px; background: #18181b; }\n' +
                  'main > .project-strip a:hover { opacity: 0.9; }\n' +
                  '@media (max-width: 768px) { main > .project-strip { grid-template-columns: 1fr; } }',
              },
            ],
            verificationNotes: 'Strictly scoped to approved project-strip target.',
          },
        };
      },
      runLog: async () => {},
    },
    finding,
    { id: 'opt-strip', title: optionSpec.title, rationale: optionSpec.rationale, desktop: '', mobile: '', specPath: specRel }
  );

  assert.equal(attempts, 2);
  assert.deepEqual(res.changedFiles, ['styles.css']);
  const finalCss = await fs.readFile(path.join(checkoutDir, 'styles.css'), 'utf8');
  assert.doesNotMatch(finalCss, /flicker-badge\s*\{\s*opacity:\s*1/); 
  assert.match(finalCss, /main>div\.project-strip/); 
});
