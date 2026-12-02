import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  GET as getArtifactRoute,
  HEAD as headArtifactRoute,
} from '../app/api/jobs/[id]/artifacts/[...path]/route.js';
import {
  GET as getJobRoute,
  POST as postJobActionRoute,
} from '../app/api/jobs/[id]/route.js';
import {
  GET as listJobsRoute,
  POST as createJobRoute,
} from '../app/api/jobs/route.js';
import { createEngine, setEngineInstance } from '../lib/engine.mjs';
import { createStore } from '../lib/store.mjs';

const execFileAsync = promisify(execFile);

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), `review-studio-${prefix}-`));
}

async function runGit(args, cwd) {
  return execFileAsync('git', args, { cwd, shell: false, windowsHide: true });
}

async function createStaticGitRepo(dir) {
  await fs.mkdir(path.join(dir, 'pricing'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'index.html'),
    '<!doctype html><html><body><h1>Home Hero</h1><a href="/pricing">Pricing</a></body></html>\n',
    'utf8'
  );
  await fs.writeFile(
    path.join(dir, 'pricing', 'index.html'),
    '<!doctype html><html><body><h1>Pricing</h1><button>Buy</button></body></html>\n',
    'utf8'
  );
  await runGit(['init'], dir);
  await runGit(['config', 'user.name', 'Test Author'], dir);
  await runGit(['config', 'user.email', 'test@localhost'], dir);
  await runGit(['add', '-A'], dir);
  await runGit(['commit', '-m', 'Initial static marketing site'], dir);
}

async function createNpmGitRepo(dir) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'README.md'),
    '# Demo Marketing Site\n\nLaunch locally:\n\n```bash\nnpm run preview-site\n```\n',
    'utf8'
  );
  await fs.writeFile(
    path.join(dir, 'server.mjs'),
    `import http from 'node:http';
const port = Number(process.env.PORT || 4123);
const host = process.env.HOST || '127.0.0.1';
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<html><body><h1>NPM Marketing Site</h1></body></html>');
});
server.listen(port, host, () => {
  console.log('Listening on http://' + host + ':' + port);
});
`,
    'utf8'
  );
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'demo-marketing-site',
        private: true,
        scripts: {
          'preview-site': 'node server.mjs',
        },
      },
      null,
      2
    ),
    'utf8'
  );
  await runGit(['init'], dir);
  await runGit(['config', 'user.name', 'Test Author'], dir);
  await runGit(['config', 'user.email', 'test@localhost'], dir);
  await runGit(['add', '-A'], dir);
  await runGit(['commit', '-m', 'Initial npm marketing site'], dir);
}

function fetchText(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') })
        );
      })
      .on('error', reject);
  });
}

// Explicitly labeled TEST DOUBLE for lib/workers.mjs
function createTestDoubleWorkers(overrides = {}) {
  const stats = {
    baselineCalls: 0,
    analyzeCalls: [],
    variantsCalls: [],
    implementCalls: [],
    qaCalls: [],
    activeAnalyzers: 0,
    maxConcurrentAnalyzers: 0,
    seenLocalUrls: [],
  };

  const workers = {
    stats,
    async baseline(ctx) {
      stats.baselineCalls++;
      stats.seenLocalUrls.push(ctx.localUrl);
      await ctx.runLog({ role: 'baseline', model: 'test-double', effort: 'low', status: 'running' });
      const res = await fetchText(`${ctx.localUrl}/`);
      assert.equal(res.status, 200);
      await ctx.runLog({ role: 'baseline', model: 'test-double', effort: 'low', status: 'complete' });
      if (overrides.baseline) return overrides.baseline(ctx, stats);
      return {
        brief: 'Marketing site conversion audit',
        routes: [
          { path: '/', status: 'discovered' },
          { path: '/pricing', status: 'discovered' },
        ],
      };
    },
    async analyze(ctx, route) {
      stats.activeAnalyzers++;
      stats.maxConcurrentAnalyzers = Math.max(stats.maxConcurrentAnalyzers, stats.activeAnalyzers);
      stats.analyzeCalls.push(route.path);
      await ctx.runLog({ role: 'analyze', model: 'test-double', effort: 'medium', status: 'running' });
      try {
        if (overrides.analyze) return await overrides.analyze(ctx, route, stats);
        await new Promise((r) => setTimeout(r, 40));
        await fs.mkdir(path.join(ctx.artifactsDir, 'before'), { recursive: true });
        const slug = route.path === '/' ? 'home' : route.path.slice(1);
        await fs.writeFile(path.join(ctx.artifactsDir, 'before', `${slug}-d.png`), 'PNGDATA');
        await fs.writeFile(path.join(ctx.artifactsDir, 'before', `${slug}-m.png`), 'PNGDATA');
        return [
          {
            section: 'Header',
            issue: 'Low contrast primary CTA button',
            impact: 'High conversion drop on mobile and desktop',
            routes: [route.path],
            before: {
              desktop: `before/${slug}-d.png`,
              mobile: `before/${slug}-m.png`,
            },
          },
          ...(route.path === '/pricing'
            ? [
                {
                  section: 'Pricing Table',
                  issue: 'Unclear annual discount toggle',
                  impact: 'Users miss annual plan savings',
                  routes: ['/pricing'],
                  before: {
                    desktop: 'before/pricing-d.png',
                    mobile: 'before/pricing-m.png',
                  },
                },
              ]
            : []),
        ];
      } finally {
        stats.activeAnalyzers--;
        await ctx.runLog({ role: 'analyze', model: 'test-double', effort: 'medium', status: 'complete' });
      }
    },
    async variants(ctx, finding) {
      stats.variantsCalls.push({ id: finding.id, qa: finding.qa || '' });
      await ctx.runLog({ role: 'variants', model: 'test-double', effort: 'medium', status: 'complete' });
      if (overrides.variants) return overrides.variants(ctx, finding, stats);
      await fs.mkdir(path.join(ctx.artifactsDir, 'options'), { recursive: true });
      await fs.writeFile(path.join(ctx.artifactsDir, 'options', `${finding.id}-opt1-d.png`), 'OPT1D');
      await fs.writeFile(path.join(ctx.artifactsDir, 'options', `${finding.id}-opt1-m.png`), 'OPT1M');
      return [
        {
          id: 'opt-1',
          title: 'High-contrast pill CTA',
          rationale: 'Improves WCAG AA contrast and visual hierarchy',
          desktop: `options/${finding.id}-opt1-d.png`,
          mobile: `options/${finding.id}-opt1-m.png`,
        },
      ];
    },
    async implement(ctx, finding, option) {
      stats.implementCalls.push({
        findingId: finding.id,
        optionId: option.id,
        qa: finding.qa || '',
        revisions: finding.revisions || 0,
      });
      await ctx.runLog({ role: 'implement', model: 'test-double', effort: 'high', status: 'complete' });
      if (overrides.implement) return overrides.implement(ctx, finding, option, stats);
      // Modify target route file (do not rewrite homepage when finding is inner-page-specific)
      const includesHome = (finding.routes || []).some((p) => p === '/' || p === '/index.html');
      if (includesHome) {
        const indexPath = path.join(ctx.checkout, 'index.html');
        const prev = await fs.readFile(indexPath, 'utf8');
        await fs.writeFile(
          indexPath,
          prev.replace('Home Hero', `Home Hero (${option.id} rev ${finding.revisions || 0})`),
          'utf8'
        );
      } else {
        const pricingPath = path.join(ctx.checkout, 'pricing', 'index.html');
        const prev = await fs.readFile(pricingPath, 'utf8');
        await fs.writeFile(
          pricingPath,
          prev.replace('Pricing</h1>', `Pricing (${option.id} rev ${finding.revisions || 0})</h1>`),
          'utf8'
        );
      }
      await fs.writeFile(
        path.join(ctx.checkout, 'cta-styles.css'),
        '.cta-primary { background: #111; color: #fff; }\n',
        'utf8'
      );
    },
    async qa(ctx, finding, option) {
      stats.qaCalls.push({
        findingId: finding.id,
        optionId: option.id,
        revisions: finding.revisions || 0,
      });
      await ctx.runLog({ role: 'qa', model: 'test-double', effort: 'medium', status: 'complete' });
      if (overrides.qa) return overrides.qa(ctx, finding, option, stats);
      return { pass: true, feedback: 'Contrast and layout verified' };
    },
  };
  return workers;
}

test('full lifecycle: static repo, concurrent 2x analyzers, dedup without dropping paths, QA revision feedback, full diff with new files, server released', async (t) => {
  const tmpRoot = await makeTempDir('lifecycle');
  const repoDir = path.join(tmpRoot, 'site-repo');
  const studioDir = path.join(tmpRoot, '.review-studio');
  await createStaticGitRepo(repoDir);

  let qaCount = 0;
  const workers = createTestDoubleWorkers({
    async qa(_ctx, finding) {
      qaCount++;
      if (qaCount === 1) {
        return { pass: false, feedback: 'Increase mobile button padding to 44px' };
      }
      return { pass: true, feedback: 'Mobile tap target and contrast verified' };
    },
  });

  const engine = createEngine({ rootDir: studioDir, workers });
  t.after(async () => {
    await engine.dispose();
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const created = await engine.createJob({ repo: repoDir, url: 'https://example.com' });
  assert.ok(created.id);

  const inReview = await engine.waitForIdle(created.id);
  assert.equal(inReview.status, 'review');
  assert.equal(inReview.stage, 'review');
  assert.equal(inReview.branch, `review-studio/${created.id}`);
  assert.ok(inReview.checkout);

  // Verify 2 analyzers actually ran concurrently
  assert.equal(workers.stats.maxConcurrentAnalyzers, 2);

  // Shared Header finding deduplicated WITHOUT dropping either "/" or "/pricing"
  assert.equal(inReview.findings.length, 2);
  const headerFinding = inReview.findings.find((f) => f.section === 'Header');
  const pricingFinding = inReview.findings.find((f) => f.section === 'Pricing Table');
  assert.ok(headerFinding);
  assert.ok(pricingFinding);
  assert.deepEqual([...headerFinding.routes].sort(), ['/', '/pricing']);
  assert.equal(headerFinding.options.length, 1);

  // Verify local static server was released while holding in review
  const usedLocalUrl = workers.stats.seenLocalUrls[0];
  await assert.rejects(() => fetchText(`${usedLocalUrl}/`));

  // Request another variant with feedback on pricing finding
  await engine.applyAction(created.id, {
    action: 'another',
    findingId: pricingFinding.id,
    feedback: 'Try a segmented pill toggle',
  });
  const afterAnother = await engine.waitForIdle(created.id);
  assert.equal(afterAnother.status, 'review');
  const updatedPricing = afterAnother.findings.find((f) => f.id === pricingFinding.id);
  assert.equal(updatedPricing.options.length, 2);
  assert.equal(workers.stats.variantsCalls.at(-1).qa, 'Try a segmented pill toggle');

  // Guard: invalid optionId rejected with 400
  await assert.rejects(
    () =>
      engine.applyAction(created.id, {
        action: 'approve',
        findingId: headerFinding.id,
        optionId: 'non-existent',
      }),
    (err) => err.status === 400
  );

  // Approve header finding -> fails QA once, passes QA feedback via finding.qa, passes on revision 1
  await engine.applyAction(created.id, {
    action: 'approve',
    findingId: headerFinding.id,
    optionId: headerFinding.options[0].id,
  });
  const afterApprove = await engine.waitForIdle(created.id);
  assert.equal(afterApprove.status, 'review');

  const passedHeader = afterApprove.findings.find((f) => f.id === headerFinding.id);
  assert.equal(passedHeader.status, 'passed');
  assert.equal(passedHeader.revisions, 1);
  assert.equal(passedHeader.qa, 'Mobile tap target and contrast verified');
  assert.equal(workers.stats.implementCalls.length, 2);
  assert.equal(workers.stats.implementCalls[1].qa, 'Increase mobile button padding to 44px');

  // Guard approved/passed choice: cannot overwrite with keep, another, or different approve
  await assert.rejects(
    () => engine.applyAction(created.id, { action: 'keep', findingId: headerFinding.id }),
    (err) => err.status === 409
  );
  await assert.rejects(
    () => engine.applyAction(created.id, { action: 'another', findingId: headerFinding.id }),
    (err) => err.status === 409
  );

  // Keep remaining finding -> job completes with full diff including new untracked file
  const completed = await engine.applyAction(created.id, {
    action: 'keep',
    findingId: pricingFinding.id,
  });
  assert.equal(completed.status, 'complete');
  assert.equal(completed.stage, 'complete');
  assert.match(completed.diff, /Home Hero \(opt-1 rev 1\)/);
  assert.match(completed.diff, /new file mode 100644/);
  assert.match(completed.diff, /cta-styles\.css/);
  assert.match(completed.diff, /\.cta-primary/);
});

test('two revision attempts then escalate stays in review/escalated, preserves diff, allows fresh option recovery, blocks keep on failed code', async (t) => {
  const tmpRoot = await makeTempDir('escalate');
  const repoDir = path.join(tmpRoot, 'site-repo');
  const studioDir = path.join(tmpRoot, '.review-studio');
  await createStaticGitRepo(repoDir);

  let allowPassOnFreshOption = false;
  const workers = createTestDoubleWorkers({
    async baseline() {
      return { brief: 'Inner route audit', routes: [{ path: '/pricing', status: 'discovered' }] };
    },
    async analyze() {
      return [
        {
          section: 'Hero',
          issue: 'Headline wraps awkwardly',
          impact: 'Medium',
          routes: ['/pricing'],
          before: { desktop: 'before/hero-d.png', mobile: 'before/hero-m.png' },
        },
        {
          section: 'Footer',
          issue: 'Secondary link spacing',
          impact: 'Low',
          routes: ['/pricing'],
          before: { desktop: 'before/hero-d.png', mobile: 'before/hero-m.png' },
        },
      ];
    },
    async qa(_ctx, finding, option) {
      if (allowPassOnFreshOption && option.id !== 'opt-1') {
        return { pass: true, feedback: 'Fresh redesign passed QA' };
      }
      return {
        pass: false,
        feedback: `Still broken on attempt ${finding.revisions || 0}`,
      };
    },
  });

  const engine = createEngine({ rootDir: studioDir, workers });
  t.after(async () => {
    await engine.dispose();
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const job = await engine.createJob({ repo: repoDir, url: 'https://example.com' });
  const reviewJob = await engine.waitForIdle(job.id);
  const heroFinding = reviewJob.findings.find((f) => f.section === 'Hero');
  const footerFinding = reviewJob.findings.find((f) => f.section === 'Footer');

  await engine.applyAction(job.id, {
    action: 'approve',
    findingId: heroFinding.id,
    optionId: heroFinding.options[0].id,
  });
  const escalatedJob = await engine.waitForIdle(job.id);

  // Initial implement + 2 revision attempts = 3 implement calls, stays in review/escalated with failed diff preserved
  assert.equal(escalatedJob.status, 'review');
  assert.equal(escalatedJob.stage, 'escalated');
  assert.match(escalatedJob.diff, /cta-styles\.css/);
  assert.doesNotMatch(escalatedJob.diff, /--- a\/index\.html/);
  const escalatedHero = escalatedJob.findings.find((f) => f.id === heroFinding.id);
  assert.equal(escalatedHero.status, 'escalated');
  assert.equal(escalatedHero.revisions, 2);
  assert.equal(escalatedHero.qa, 'Still broken on attempt 2');
  assert.equal(workers.stats.implementCalls.length, 3);
  assert.equal(workers.stats.implementCalls[1].qa, 'Still broken on attempt 0');
  assert.equal(workers.stats.implementCalls[2].qa, 'Still broken on attempt 1');

  // Keeping another finding still holds in review/escalated while escalation remains unresolved
  const afterKeepFooter = await engine.applyAction(job.id, {
    action: 'keep',
    findingId: footerFinding.id,
  });
  assert.equal(afterKeepFooter.status, 'review');
  assert.equal(afterKeepFooter.stage, 'escalated');

  // Cannot quietly mark escalated finding as kept
  await assert.rejects(
    () => engine.applyAction(job.id, { action: 'keep', findingId: heroFinding.id }),
    (err) => err.status === 409
  );

  // Human requests a fresh option after escalation
  await engine.applyAction(job.id, {
    action: 'another',
    findingId: heroFinding.id,
    feedback: 'Use a cleaner two-line headline layout',
  });
  const afterAnother = await engine.waitForIdle(job.id);
  assert.equal(afterAnother.status, 'review');
  const refreshedHero = afterAnother.findings.find((f) => f.id === heroFinding.id);
  assert.equal(refreshedHero.status, 'pending');
  assert.equal(refreshedHero.options.length, 2);
  assert.match(refreshedHero.qa, /Still broken on attempt 2/);
  assert.match(refreshedHero.qa, /Use a cleaner two-line headline layout/);

  // Even after requesting another option, prior failed implementation cannot be quietly marked kept
  await assert.rejects(
    () => engine.applyAction(job.id, { action: 'keep', findingId: heroFinding.id }),
    (err) => err.status === 409
  );

  // Approve the fresh option -> passes QA -> job completes
  allowPassOnFreshOption = true;
  await engine.applyAction(job.id, {
    action: 'approve',
    findingId: heroFinding.id,
    optionId: refreshedHero.options[1].id,
  });
  const completed = await engine.waitForIdle(job.id);
  assert.equal(completed.status, 'complete');
  assert.equal(completed.stage, 'complete');
  assert.equal(completed.findings.find((f) => f.id === heroFinding.id).status, 'passed');
});

test('partial job failure, restart recovery (running -> paused), and safe resume without duplicate work', async (t) => {
  const tmpRoot = await makeTempDir('recovery');
  const repoDir = path.join(tmpRoot, 'site-repo');
  const studioDir = path.join(tmpRoot, '.review-studio');
  await createStaticGitRepo(repoDir);

  let failPricingOnce = true;
  const workers1 = createTestDoubleWorkers({
    async analyze(ctx, route) {
      if (route.path === '/pricing' && failPricingOnce) {
        failPricingOnce = false;
        throw new Error('Codex CLI timed out on /pricing');
      }
      return [
        {
          section: `Section ${route.path}`,
          issue: `Issue on ${route.path}`,
          impact: 'Medium',
          routes: [route.path],
          before: { desktop: 'before/d.png', mobile: 'before/m.png' },
        },
      ];
    },
  });

  const engine1 = createEngine({ rootDir: studioDir, workers: workers1, maxAnalyzeConcurrency: 1 });
  const created = await engine1.createJob({ repo: repoDir, url: 'https://example.com' });
  const errored = await engine1.waitForIdle(created.id);
  await engine1.dispose();

  assert.equal(errored.status, 'error');
  assert.match(errored.error, /Codex CLI timed out on \/pricing/);
  assert.equal(workers1.stats.baselineCalls, 1);
  assert.deepEqual(workers1.stats.analyzeCalls, ['/', '/pricing']);

  // Simulate an unclean crash leaving status === "running" on disk, then restart with fresh engine
  const store = createStore(studioDir);
  await store.updateJob(created.id, (draft) => {
    draft.status = 'running';
  });

  const workers2 = createTestDoubleWorkers({
    async analyze(_ctx, route) {
      return [
        {
          section: `Section ${route.path}`,
          issue: `Issue on ${route.path}`,
          impact: 'Medium',
          routes: [route.path],
          before: { desktop: 'before/d.png', mobile: 'before/m.png' },
        },
      ];
    },
  });

  const engine2 = createEngine({ rootDir: studioDir, workers: workers2 });
  t.after(async () => {
    await engine2.dispose();
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const recovered = await engine2.getJob(created.id);
  assert.equal(recovered.status, 'paused');

  await engine2.applyAction(created.id, { action: 'resume' });
  const resumed = await engine2.waitForIdle(created.id);

  assert.equal(resumed.status, 'review');
  // Baseline and "/" route were NOT duplicated on resume!
  assert.equal(workers2.stats.baselineCalls, 0);
  assert.deepEqual(workers2.stats.analyzeCalls, ['/pricing']);
  assert.equal(resumed.findings.length, 2);
});

test('npm-based marketing site launch discovery from README + isolated process cleanup', async (t) => {
  const tmpRoot = await makeTempDir('npm-site');
  const repoDir = path.join(tmpRoot, 'npm-repo');
  const studioDir = path.join(tmpRoot, '.review-studio');
  await createNpmGitRepo(repoDir);

  let observedHtml = '';
  const workers = createTestDoubleWorkers({
    async baseline(ctx) {
      const res = await fetchText(`${ctx.localUrl}/`);
      observedHtml = res.body;
      return { brief: 'NPM marketing site', routes: [{ path: '/', status: 'discovered' }] };
    },
    async analyze() {
      return [];
    },
  });

  const engine = createEngine({ rootDir: studioDir, workers });
  t.after(async () => {
    await engine.dispose();
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const created = await engine.createJob({ repo: repoDir, url: 'https://example.com' });
  const completed = await engine.waitForIdle(created.id);

  assert.equal(completed.status, 'complete');
  assert.match(observedHtml, /NPM Marketing Site/);

  // Verify the spawned npm dev server was cleanly terminated and port released
  const usedLocalUrl = workers.stats.seenLocalUrls[0];
  await assert.rejects(() => fetchText(`${usedLocalUrl}/`));
});

test('API routes: Origin/Host CSRF guards, async params, artifact containment/MIME/Range, error envelopes', async (t) => {
  const tmpRoot = await makeTempDir('api-routes');
  const repoDir = path.join(tmpRoot, 'site-repo');
  const studioDir = path.join(tmpRoot, '.review-studio');
  await createStaticGitRepo(repoDir);

  const workers = createTestDoubleWorkers({
    async analyze() {
      return [];
    },
  });
  const engine = createEngine({ rootDir: studioDir, workers });
  setEngineInstance(engine);
  t.after(async () => {
    setEngineInstance(null);
    await engine.dispose();
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // Foreign Origin POST rejected with 403 { error }
  const foreignPost = new Request('http://127.0.0.1:3000/api/jobs', {
    method: 'POST',
    headers: {
      Host: '127.0.0.1:3000',
      Origin: 'https://evil.example',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ repo: repoDir, url: 'https://example.com' }),
  });
  const foreignRes = await createJobRoute(foreignPost);
  assert.equal(foreignRes.status, 403);
  const foreignBody = await foreignRes.json();
  assert.ok(foreignBody.error);

  // Non-loopback Host GET rejected with 403
  const badHostGet = new Request('http://127.0.0.1:3000/api/jobs', {
    method: 'GET',
    headers: { Host: 'evil.example:3000' },
  });
  const badHostRes = await listJobsRoute(badHostGet);
  assert.equal(badHostRes.status, 403);

  // Valid loopback POST creates job
  const validPost = new Request('http://localhost:3000/api/jobs', {
    method: 'POST',
    headers: {
      Host: 'localhost:3000',
      Origin: 'http://localhost:3000',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ repo: repoDir, url: 'https://example.com' }),
  });
  const createRes = await createJobRoute(validPost);
  assert.equal(createRes.status, 201);
  const { job } = await createRes.json();
  await engine.waitForIdle(job.id);

  // GET /api/jobs lists created job
  const listRes = await listJobsRoute(
    new Request('http://localhost:3000/api/jobs', { headers: { Host: 'localhost:3000' } })
  );
  assert.equal(listRes.status, 200);
  const listData = await listRes.json();
  assert.equal(listData.jobs.length, 1);

  // GET /api/jobs/[id] with Next.js async Promise params
  const singleRes = await getJobRoute(
    new Request(`http://localhost:3000/api/jobs/${job.id}`, {
      headers: { Host: 'localhost:3000' },
    }),
    { params: Promise.resolve({ id: job.id }) }
  );
  assert.equal(singleRes.status, 200);
  const singleData = await singleRes.json();
  assert.equal(singleData.job.id, job.id);

  // POST /api/jobs/[id] invalid action -> 400 { error }
  const badActionRes = await postJobActionRoute(
    new Request(`http://localhost:3000/api/jobs/${job.id}`, {
      method: 'POST',
      headers: {
        Host: 'localhost:3000',
        Origin: 'http://localhost:3000',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'delete-everything' }),
    }),
    { params: Promise.resolve({ id: job.id }) }
  );
  assert.equal(badActionRes.status, 400);
  assert.ok((await badActionRes.json()).error);

  // Artifact serving: MIME, Range support, path traversal guard
  const artifactsDir = engine.store.getArtifactsDir(job.id);
  await fs.mkdir(path.join(artifactsDir, 'media'), { recursive: true });
  await fs.writeFile(path.join(artifactsDir, 'media', 'clip.mp4'), Buffer.from('0123456789ABCDEF'));

  const headRes = await headArtifactRoute(
    new Request(`http://localhost:3000/api/jobs/${job.id}/artifacts/media/clip.mp4`, {
      method: 'HEAD',
      headers: { Host: 'localhost:3000' },
    }),
    { params: Promise.resolve({ id: job.id, path: ['media', 'clip.mp4'] }) }
  );
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('content-type'), 'video/mp4');
  assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');

  const rangeRes = await getArtifactRoute(
    new Request(`http://localhost:3000/api/jobs/${job.id}/artifacts/media/clip.mp4`, {
      method: 'GET',
      headers: { Host: 'localhost:3000', Range: 'bytes=2-5' },
    }),
    { params: Promise.resolve({ id: job.id, path: ['media', 'clip.mp4'] }) }
  );
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), 'bytes 2-5/16');
  assert.equal(await rangeRes.text(), '2345');

  // Path traversal attempt blocked with 403
  const traversalRes = await getArtifactRoute(
    new Request(`http://localhost:3000/api/jobs/${job.id}/artifacts/../job.json`, {
      method: 'GET',
      headers: { Host: 'localhost:3000' },
    }),
    { params: Promise.resolve({ id: job.id, path: ['..', 'job.json'] }) }
  );
  assert.equal(traversalRes.status, 403);
});

test('baseline blocked/skipped/reference-only routes are excluded and retain notes; / and /index.html stay diagnosis-only while shared inner findings group inner-first', async (t) => {
  const tmpRoot = await makeTempDir('route-filtering');
  const repoDir = path.join(tmpRoot, 'site-repo');
  const studioDir = path.join(tmpRoot, '.review-studio');
  await createStaticGitRepo(repoDir);

  const workers = createTestDoubleWorkers({
    async baseline() {
      return {
        brief: 'Parity-checked site audit',
        routes: [
          { path: '/', status: 'ok', note: 'Homepage pilot baseline' },
          { path: '/index.html', status: 'ok', note: 'Homepage alias' },
          { path: '/pricing', status: 'ok', note: 'Inner redesign target' },
          { path: '/blog', status: 'blocked', note: 'Requires live CMS token' },
          { path: '/about', status: 'reference-only', note: 'Live parity reference only' },
          { path: '/legacy', status: 'skipped', note: 'Excluded from redesign scope' },
        ],
      };
    },
    async analyze(_ctx, route) {
      if (route.path === '/index.html') {
        return [
          {
            section: 'Home Banner',
            issue: 'Homepage-only banner alignment',
            impact: 'Low',
            routes: ['/index.html'],
            before: { desktop: 'before/home-alias-d.png', mobile: 'before/home-alias-m.png' },
          },
        ];
      }
      return [
        {
          section: 'Header',
          issue: 'Low contrast primary CTA button',
          impact: 'High',
          routes: [route.path],
          before: {
            desktop: route.path === '/' ? 'before/home-d.png' : 'before/pricing-d.png',
            mobile: route.path === '/' ? 'before/home-m.png' : 'before/pricing-m.png',
          },
        },
      ];
    },
  });

  const engine = createEngine({ rootDir: studioDir, workers });
  t.after(async () => {
    await engine.dispose();
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const created = await engine.createJob({ repo: repoDir, url: 'https://example.com' });
  const reviewJob = await engine.waitForIdle(created.id);

  assert.equal(reviewJob.status, 'review');
  assert.deepEqual([...workers.stats.analyzeCalls].sort(), ['/', '/index.html', '/pricing']);

  const byPath = new Map(reviewJob.routes.map((r) => [r.path, r]));
  assert.equal(byPath.get('/').status, 'defects-analyzed');
  assert.equal(byPath.get('/').note, 'Homepage pilot baseline');
  assert.equal(byPath.get('/index.html').status, 'defects-analyzed');
  assert.equal(byPath.get('/index.html').note, 'Homepage alias');
  assert.equal(byPath.get('/pricing').status, 'analyzed');
  assert.equal(byPath.get('/pricing').note, 'Inner redesign target');
  assert.equal(byPath.get('/blog').status, 'blocked');
  assert.equal(byPath.get('/blog').note, 'Requires live CMS token');
  assert.equal(byPath.get('/about').status, 'reference-only');
  assert.equal(byPath.get('/about').note, 'Live parity reference only');
  assert.equal(byPath.get('/legacy').status, 'skipped');
  assert.equal(byPath.get('/legacy').note, 'Excluded from redesign scope');

  // Solely-home finding (/index.html) is diagnosis-only with before evidence and NO variants enqueued
  const homeOnly = reviewJob.findings.find((f) => f.section === 'Home Banner');
  assert.ok(homeOnly);
  assert.equal(homeOnly.referenceOnly, true);
  assert.equal(homeOnly.before.desktop, 'before/home-alias-d.png');
  assert.equal(homeOnly.options.length, 0);
  assert.ok(!workers.stats.variantsCalls.some((c) => c.id === homeOnly.id));
  await assert.rejects(
    () => engine.applyAction(created.id, { action: 'approve', findingId: homeOnly.id, optionId: 'opt-1' }),
    (err) => err.status === 409
  );

  // Shared Header finding confirmed on /pricing groups with inner route ordered FIRST and keeps '/'
  const shared = reviewJob.findings.find((f) => f.section === 'Header');
  assert.ok(shared);
  assert.equal(shared.referenceOnly, undefined);
  assert.deepEqual(shared.routes, ['/pricing', '/']);
  assert.equal(shared.before.desktop, 'before/pricing-d.png');
  assert.equal(shared.options.length, 1);
});

test('rejects untrusted git remotes and local folders without a committed git baseline', async (t) => {
  const tmpRoot = await makeTempDir('git-guards');
  const plainDir = path.join(tmpRoot, 'plain-html');
  const emptyGitDir = path.join(tmpRoot, 'empty-git');
  const studioDir = path.join(tmpRoot, '.review-studio');
  await fs.mkdir(plainDir, { recursive: true });
  await fs.writeFile(path.join(plainDir, 'index.html'), '<h1>Not a git repo</h1>', 'utf8');
  await fs.mkdir(emptyGitDir, { recursive: true });
  await runGit(['init'], emptyGitDir);

  const workers = createTestDoubleWorkers();
  const engine = createEngine({ rootDir: studioDir, workers });
  t.after(async () => {
    await engine.dispose();
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  for (const badRemote of [
    'file:///tmp/some-repo',
    'ext::sh -c echo',
    'git://example.com/repo.git',
    '\\\\server\\share\\repo',
  ]) {
    await assert.rejects(
      () => engine.createJob({ repo: badRemote, url: 'https://example.com' }),
      (err) => err.status === 400
    );
  }

  const plainJob = await engine.createJob({ repo: plainDir, url: 'https://example.com' });
  const plainResult = await engine.waitForIdle(plainJob.id);
  assert.equal(plainResult.status, 'error');
  assert.match(plainResult.error, /Git repository root with a committed baseline/);

  const emptyGitJob = await engine.createJob({ repo: emptyGitDir, url: 'https://example.com' });
  const emptyGitResult = await engine.waitForIdle(emptyGitJob.id);
  assert.equal(emptyGitResult.status, 'error');
  assert.match(emptyGitResult.error, /Git repository root with a committed baseline/);
});
