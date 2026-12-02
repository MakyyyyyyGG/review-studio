import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createEngine } from '../lib/engine.mjs';
import { createStore } from '../lib/store.mjs';

const execFileAsync = promisify(execFile);

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), `review-studio-stream-${prefix}-`));
}

async function runGit(args, cwd) {
  return execFileAsync('git', args, { cwd, shell: false, windowsHide: true });
}

async function createStaticGitRepo(dir) {
  await fs.mkdir(path.join(dir, 'pricing'), { recursive: true });
  await fs.mkdir(path.join(dir, 'features'), { recursive: true });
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
  await fs.writeFile(
    path.join(dir, 'features', 'index.html'),
    '<!doctype html><html><body><h1>Features</h1></body></html>\n',
    'utf8'
  );
  await runGit(['init'], dir);
  await runGit(['config', 'user.name', 'Test Author'], dir);
  await runGit(['config', 'user.email', 'test@localhost'], dir);
  await runGit(['add', '-A'], dir);
  await runGit(['commit', '-m', 'Initial static site'], dir);
}

test('streaming audit->design overlaps slow analyzer with 2 concurrent designers, allows durable early decisions without double writes, pairs tasks uniquely, and runs implement/qa serially after reads', async (t) => {
  const tmpRoot = await makeTempDir('overlap');
  const repoDir = path.join(tmpRoot, 'site-repo');
  const studioDir = path.join(tmpRoot, '.review-studio');
  await createStaticGitRepo(repoDir);

  const releasePricingAnalyze = createDeferred();
  const releaseFeaturesAnalyze = createDeferred();
  const designerAStarted = createDeferred();
  const designerALoggedComplete = createDeferred();
  const releaseDesignerA = createDeferred();
  const designerB1Started = createDeferred();
  const releaseDesignerB1 = createDeferred();
  const designerCStarted = createDeferred();
  const releaseDesignerC = createDeferred();
  const designerB2Started = createDeferred();
  const releaseDesignerB2 = createDeferred();

  let activeAnalyzers = 0;
  let activeDesigners = 0;
  let maxConcurrentDesigners = 0;
  let activeReadsWhenImplementStarted = -1;
  const variantsCalls = [];
  const implementCalls = [];
  const qaCalls = [];
  const bPassCounts = { count: 0 };

  const workers = {
    async baseline(ctx) {
      await ctx.runLog({ role: 'baseline', model: 'base-m', effort: 'low', status: 'running' });
      await ctx.runLog({ role: 'baseline', model: 'base-m', effort: 'low', status: 'complete' });
      return {
        brief: 'Streaming conversion audit',
        routes: [
          { path: '/pricing', status: 'discovered' },
          { path: '/features', status: 'discovered' },
        ],
      };
    },
    async analyze(ctx, route) {
      activeAnalyzers++;
      await ctx.runLog({
        role: 'analyze',
        model: route.path === '/pricing' ? 'eval-pricing' : 'eval-features',
        effort: 'medium',
        status: 'running',
      });
      try {
        if (route.path === '/pricing') {
          await ctx.onFindings([
            {
              id: 'f-cta',
              section: 'Pricing CTA',
              issue: 'Low contrast primary CTA button',
              impact: 'High',
              routes: ['/pricing'],
              before: { desktop: 'before/cta-d.png', mobile: 'before/cta-m.png' },
            },
            {
              id: 'f-toggle',
              section: 'Billing Toggle',
              issue: 'Annual savings toggle is hidden',
              impact: 'High',
              routes: ['/pricing'],
              before: { desktop: 'before/toggle-d.png', mobile: 'before/toggle-m.png' },
            },
            {
              id: 'f-faq',
              section: 'Pricing FAQ',
              issue: 'Accordion spacing feels cramped',
              impact: 'Medium',
              routes: ['/pricing'],
              before: { desktop: 'before/faq-d.png', mobile: 'before/faq-m.png' },
            },
            {
              id: 'f-ref',
              section: 'Reference Banner',
              issue: 'Reference-only note should never be designed',
              impact: 'Info',
              routes: ['/pricing'],
              referenceOnly: true,
              before: { desktop: 'before/ref-d.png', mobile: 'before/ref-m.png' },
            },
          ]);

          await releasePricingAnalyze.promise;

          // Repeat already-streamed findings in final return to verify dedup & decision preservation
          return [
            {
              id: 'f-cta',
              section: 'Pricing CTA',
              issue: 'Low contrast primary CTA button',
              impact: 'High',
              routes: ['/pricing'],
              before: { desktop: 'before/cta-d.png', mobile: 'before/cta-m.png' },
            },
            {
              id: 'f-toggle',
              section: 'Billing Toggle',
              issue: 'Annual savings toggle is hidden',
              impact: 'High',
              routes: ['/pricing'],
              before: { desktop: 'before/toggle-d.png', mobile: 'before/toggle-m.png' },
            },
          ];
        }

        await releaseFeaturesAnalyze.promise;
        // Shared finding across /features and /pricing must merge route without resetting early keep
        return [
          {
            section: 'Pricing CTA',
            issue: 'Low contrast primary CTA button',
            impact: 'High',
            routes: ['/features'],
            before: { desktop: 'before/feat-cta-d.png', mobile: 'before/feat-cta-m.png' },
          },
        ];
      } finally {
        await ctx.runLog({
          role: 'analyze',
          model: route.path === '/pricing' ? 'eval-pricing' : 'eval-features',
          effort: 'medium',
          status: 'complete',
        });
        activeAnalyzers--;
      }
    },
    async variants(ctx, finding) {
      activeDesigners++;
      maxConcurrentDesigners = Math.max(maxConcurrentDesigners, activeDesigners);
      variantsCalls.push({ id: finding.id, qa: finding.qa || '' });
      try {
        if (finding.id === 'f-cta') {
          await ctx.runLog({ role: 'variants', model: 'designer-alpha', effort: 'high', status: 'running' });
          designerAStarted.resolve();
          // Simulate LLM runLog completing before capture finishes
          await ctx.runLog({ role: 'variants', model: 'designer-alpha', effort: 'high', status: 'complete' });
          designerALoggedComplete.resolve();
          await releaseDesignerA.promise;
          return [
            {
              id: 'cta-opt-1',
              title: 'Bold high-contrast button',
              rationale: 'Clear hierarchy',
              desktop: 'options/cta-1-d.png',
              mobile: 'options/cta-1-m.png',
              references: [
                {
                  title: 'Trusted Figma Ref',
                  url: 'https://www.figma.com/design/abc123/Checkout-UI?node-id=1-2',
                  source: 'Figma',
                  insight: 'Strong button contrast',
                },
                {
                  title: 'Untrusted Evil Link',
                  url: 'https://evil.example/phish',
                  source: 'web',
                  insight: 'Should be dropped',
                },
                {
                  title: 'Untrusted HTTP Awwwards',
                  url: 'http://www.awwwards.com/sites/insecure',
                  source: 'awwwards',
                  insight: 'Non-https dropped',
                },
              ],
            },
          ];
        }

        if (finding.id === 'f-toggle') {
          bPassCounts.count += 1;
          if (bPassCounts.count === 1) {
            await ctx.runLog({ role: 'variants', model: 'designer-beta', effort: 'low', status: 'running' });
            designerB1Started.resolve();
            await releaseDesignerB1.promise;
            await ctx.runLog({ role: 'variants', model: 'designer-beta', effort: 'low', status: 'complete' });
            return [
              {
                id: 'toggle-opt-1',
                title: 'Segmented pill toggle',
                rationale: 'Highlights annual savings',
                desktop: 'options/toggle-1-d.png',
                mobile: 'options/toggle-1-m.png',
              },
            ];
          }
          await ctx.runLog({ role: 'variants', model: 'designer-beta-v2', effort: 'high', status: 'running' });
          designerB2Started.resolve();
          await releaseDesignerB2.promise;
          await ctx.runLog({ role: 'variants', model: 'designer-beta-v2', effort: 'high', status: 'complete' });
          return [
            {
              id: 'toggle-opt-2',
              title: 'Badge-annotated savings switch',
              rationale: 'Explicit 20% off badge',
              desktop: 'options/toggle-2-d.png',
              mobile: 'options/toggle-2-m.png',
            },
          ];
        }

        if (finding.id === 'f-faq') {
          await ctx.runLog({ role: 'variants', model: 'designer-gamma', effort: 'medium', status: 'running' });
          designerCStarted.resolve();
          await releaseDesignerC.promise;
          await ctx.runLog({ role: 'variants', model: 'designer-gamma', effort: 'medium', status: 'complete' });
          return [
            {
              id: 'faq-opt-1',
              title: 'Spacious two-column FAQ',
              rationale: 'Improved scannability',
              desktop: 'options/faq-1-d.png',
              mobile: 'options/faq-1-m.png',
            },
          ];
        }

        throw new Error(`Unexpected variants call for ${finding.id}`);
      } finally {
        activeDesigners--;
      }
    },
    async implement(ctx, finding, option) {
      activeReadsWhenImplementStarted = activeAnalyzers + activeDesigners;
      implementCalls.push({ findingId: finding.id, optionId: option.id });
      await ctx.runLog({ role: 'implement', model: 'coder-m', effort: 'high', status: 'complete' });
      const pricingPath = path.join(ctx.checkout, 'pricing', 'index.html');
      const prev = await fs.readFile(pricingPath, 'utf8');
      await fs.writeFile(
        pricingPath,
        prev.replace('Pricing</h1>', `Pricing (${option.id})</h1>`),
        'utf8'
      );
    },
    async qa(ctx, finding, option) {
      qaCalls.push({ findingId: finding.id, optionId: option.id });
      await ctx.runLog({ role: 'qa', model: 'qa-m', effort: 'medium', status: 'complete' });
      return { pass: true, feedback: 'Verified toggle layout' };
    },
  };

  const engine = createEngine({
    rootDir: studioDir,
    workers,
    maxAnalyzeConcurrency: 2,
    maxDesignConcurrency: 2,
  });
  t.after(async () => {
    await engine.dispose();
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const referenceUrls = [
    'https://www.figma.com/design/abc123/Checkout-UI',
    'https://www.framer.com/community/gallery/clean-saas',
    'https://www.awwwards.com/sites/linear',
  ];
  const created = await engine.createJob({
    repo: repoDir,
    url: 'https://example.com',
    referenceUrls,
  });
  assert.deepEqual(created.referenceUrls, referenceUrls);

  // Wait until BOTH designer A and designer B1 have started concurrently while slow /pricing analyzer is still running
  await Promise.all([designerAStarted.promise, designerALoggedComplete.promise, designerB1Started.promise]);
  assert.equal(maxConcurrentDesigners, 2);

  // Inspect live job state during overlap:
  // - f-cta & f-toggle tasks are running with distinct model/effort (no cross-talk!)
  // - f-cta task stays 'running' even after ctx.runLog(complete) while capture is still pending
  // - f-faq task is visible as 'queued'
  // - f-ref (referenceOnly) has NO variants task
  const midJob = await engine.getJob(created.id);
  assert.equal(midJob.status, 'running');
  const ctaTaskRunning = midJob.tasks.find((task) => task.role === 'variants' && task.findingId === 'f-cta');
  const toggleTaskRunning = midJob.tasks.find((task) => task.role === 'variants' && task.findingId === 'f-toggle');
  const faqTaskQueued = midJob.tasks.find((task) => task.role === 'variants' && task.findingId === 'f-faq');
  const refTask = midJob.tasks.find((task) => task.findingId === 'f-ref');
  assert.equal(ctaTaskRunning.status, 'running');
  assert.equal(ctaTaskRunning.model, 'designer-alpha');
  assert.equal(ctaTaskRunning.effort, 'high');
  assert.equal(ctaTaskRunning.finishedAt, undefined);
  assert.equal(toggleTaskRunning.status, 'running');
  assert.equal(toggleTaskRunning.model, 'designer-beta');
  assert.equal(toggleTaskRunning.effort, 'low');
  assert.equal(faqTaskQueued.status, 'queued');
  assert.equal(refTask, undefined);

  // Premature choices on designing / queued / referenceOnly findings must reject 409
  await assert.rejects(
    () => engine.applyAction(created.id, { action: 'keep', findingId: 'f-cta' }),
    (err) => err.status === 409
  );
  await assert.rejects(
    () => engine.applyAction(created.id, { action: 'approve', findingId: 'f-faq', optionId: 'faq-opt-1' }),
    (err) => err.status === 409
  );
  await assert.rejects(
    () => engine.applyAction(created.id, { action: 'keep', findingId: 'f-ref' }),
    (err) => err.status === 409
  );

  // Finish designer A -> designer C starts from queue immediately while analyzer & designer B1 are still active
  releaseDesignerA.resolve();
  await designerCStarted.promise;

  // Verify normalized references stripped untrusted links on f-cta
  const afterA = await engine.getJob(created.id);
  const ctaReady = afterA.findings.find((f) => f.id === 'f-cta');
  assert.equal(ctaReady.options.length, 1);
  assert.deepEqual(ctaReady.options[0].references, [
    {
      title: 'Trusted Figma Ref',
      url: 'https://www.figma.com/design/abc123/Checkout-UI?node-id=1-2',
      source: 'Figma',
      insight: 'Strong button contrast',
    },
  ]);

  // Early keep on f-cta while analyzers & other designers are still running -> stays running!
  const afterEarlyKeep = await engine.applyAction(created.id, { action: 'keep', findingId: 'f-cta' });
  assert.equal(afterEarlyKeep.status, 'running');
  assert.equal(afterEarlyKeep.findings.find((f) => f.id === 'f-cta').status, 'kept');

  // Double / conflicting choices on already-kept f-cta reject 409
  await assert.rejects(
    () => engine.applyAction(created.id, { action: 'keep', findingId: 'f-cta' }),
    (err) => err.status === 409
  );
  await assert.rejects(
    () => engine.applyAction(created.id, { action: 'approve', findingId: 'f-cta', optionId: 'cta-opt-1' }),
    (err) => err.status === 409
  );
  await assert.rejects(
    () => engine.applyAction(created.id, { action: 'another', findingId: 'f-cta' }),
    (err) => err.status === 409
  );

  // Finish designer B1 -> request early 'another' on f-toggle and race a second 'another' concurrently
  releaseDesignerB1.resolve();
  // Wait for f-toggle pass 1 to become ready
  while (true) {
    const snap = await engine.getJob(created.id);
    const f = snap.findings.find((item) => item.id === 'f-toggle');
    if (f?.options?.length === 1) break;
    await new Promise((r) => setImmediate(r));
  }

  const anotherRace = await Promise.allSettled([
    engine.applyAction(created.id, {
      action: 'another',
      findingId: 'f-toggle',
      feedback: 'Show explicit savings badge',
    }),
    engine.applyAction(created.id, {
      action: 'another',
      findingId: 'f-toggle',
      feedback: 'Duplicate request must fail',
    }),
  ]);
  assert.equal(anotherRace.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(anotherRace.filter((r) => r.status === 'rejected' && r.reason.status === 409).length, 1);

  // Stale approve or keep on f-toggle while pass 2 is generating must reject 409
  await assert.rejects(
    () => engine.applyAction(created.id, { action: 'approve', findingId: 'f-toggle', optionId: 'toggle-opt-1' }),
    (err) => err.status === 409
  );
  await assert.rejects(
    () => engine.applyAction(created.id, { action: 'keep', findingId: 'f-toggle' }),
    (err) => err.status === 409
  );

  // Finish designer C so designer B2 runs immediately while analyzers are still running
  releaseDesignerC.resolve();
  await designerB2Started.promise;
  releaseDesignerB2.resolve();
  while (true) {
    const snap = await engine.getJob(created.id);
    const f = snap.findings.find((item) => item.id === 'f-toggle');
    if (f?.options?.length === 2) break;
    await new Promise((r) => setImmediate(r));
  }

  // Concurrent early approve race on f-toggle -> exactly one succeeds, no double write
  const approveRace = await Promise.allSettled([
    engine.applyAction(created.id, {
      action: 'approve',
      findingId: 'f-toggle',
      optionId: 'toggle-opt-2',
    }),
    engine.applyAction(created.id, {
      action: 'approve',
      findingId: 'f-toggle',
      optionId: 'toggle-opt-1',
    }),
  ]);
  assert.equal(approveRace.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(approveRace.filter((r) => r.status === 'rejected' && r.reason.status === 409).length, 1);
  const chosenToggleOption = (await engine.getJob(created.id)).findings.find(
    (f) => f.id === 'f-toggle'
  ).selectedOptionId;

  // Implement must NOT have started while analyzers are still active
  assert.equal(implementCalls.length, 0);

  // Release both analyzers (including repeat & shared findings)
  releasePricingAnalyze.resolve();
  releaseFeaturesAnalyze.resolve();

  const reviewJob = await engine.waitForIdle(created.id);
  assert.equal(reviewJob.status, 'review');

  // Reads finished before implement ran serially
  assert.equal(activeReadsWhenImplementStarted, 0);
  assert.deepEqual(implementCalls, [{ findingId: 'f-toggle', optionId: chosenToggleOption }]);
  assert.equal(qaCalls.length, 1);

  // Early decisions survived repeat/shared merges and merged /features route onto f-cta
  const finalCta = reviewJob.findings.find((f) => f.id === 'f-cta');
  const finalToggle = reviewJob.findings.find((f) => f.id === 'f-toggle');
  const finalFaq = reviewJob.findings.find((f) => f.id === 'f-faq');
  assert.equal(finalCta.status, 'kept');
  assert.deepEqual([...finalCta.routes].sort(), ['/features', '/pricing']);
  assert.equal(finalToggle.status, 'passed');
  assert.equal(finalFaq.status, 'pending');

  // Exactly 4 variants calls: f-cta (1), f-toggle (2), f-faq (1); 0 for f-ref
  assert.equal(variantsCalls.length, 4);
  assert.ok(!variantsCalls.some((c) => c.id === 'f-ref'));

  // All tasks reached terminal 'complete' with timestamps & unique pairing
  assert.ok(reviewJob.tasks.length >= 8);
  assert.ok(reviewJob.tasks.every((task) => task.status === 'complete' && task.startedAt && task.finishedAt));
  assert.ok(reviewJob.runs.length > 0);

  // Keep remaining pending finding -> completes with full diff
  const completed = await engine.applyAction(created.id, { action: 'keep', findingId: 'f-faq' });
  assert.equal(completed.status, 'complete');
  assert.match(completed.diff, new RegExp(`Pricing \\(${chosenToggleOption}\\)`));
});

test('no premature completion when keeping early finding while second route is still analyzing, and shared home->inner finding promotes to design', async (t) => {
  const tmpRoot = await makeTempDir('drain');
  const repoDir = path.join(tmpRoot, 'site-repo');
  const studioDir = path.join(tmpRoot, '.review-studio');
  await createStaticGitRepo(repoDir);

  const homeDone = createDeferred();
  const pricingAnalyzed = createDeferred();
  const releaseFeatures = createDeferred();
  const variantsFinished = createDeferred();
  const variantsSeen = [];

  const workers = {
    async baseline() {
      return {
        brief: 'Shared promotion audit',
        routes: [
          { path: '/', status: 'discovered' },
          { path: '/pricing', status: 'discovered' },
          { path: '/features', status: 'discovered' },
        ],
      };
    },
    async analyze(_ctx, route) {
      if (route.path === '/') {
        homeDone.resolve();
        return [
          {
            section: 'Header',
            issue: 'Shared nav contrast',
            impact: 'High',
            routes: ['/'],
            before: { desktop: 'before/h-d.png', mobile: 'before/h-m.png' },
          },
          {
            section: 'Home Only',
            issue: 'Home hero flourish',
            impact: 'Low',
            routes: ['/'],
            before: { desktop: 'before/ho-d.png', mobile: 'before/ho-m.png' },
          },
        ];
      }
      if (route.path === '/pricing') {
        await homeDone.promise;
        pricingAnalyzed.resolve();
        return [
          {
            section: 'Header',
            issue: 'Shared nav contrast',
            impact: 'High',
            routes: ['/pricing'],
            before: { desktop: 'before/p-d.png', mobile: 'before/p-m.png' },
          },
        ];
      }
      await releaseFeatures.promise;
      return [];
    },
    async variants(_ctx, finding) {
      variantsSeen.push(finding.id);
      const opts = [
        {
          id: 'opt-1',
          title: 'Crisp nav',
          rationale: 'AA contrast',
          desktop: 'options/nav-d.png',
          mobile: 'options/nav-m.png',
        },
      ];
      setImmediate(() => variantsFinished.resolve());
      return opts;
    },
    async implement() {},
    async qa() {
      return { pass: true, feedback: 'ok' };
    },
  };

  const engine = createEngine({
    rootDir: studioDir,
    workers,
    maxAnalyzeConcurrency: 3,
    maxDesignConcurrency: 2,
  });
  t.after(async () => {
    await engine.dispose();
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const job = await engine.createJob({ repo: repoDir, url: 'https://example.com' });
  await pricingAnalyzed.promise;
  await variantsFinished.promise;

  // Wait until promoted Header finding has options ready while /features is still running
  let headerId = null;
  while (!headerId) {
    const snap = await engine.getJob(job.id);
    const header = snap.findings.find((f) => f.section === 'Header');
    if (header && !header.referenceOnly && header.options.length === 1) {
      headerId = header.id;
      break;
    }
    await new Promise((r) => setImmediate(r));
  }

  // Keeping the ONLY actionable finding while /features is still running must NOT complete prematurely
  const afterKeep = await engine.applyAction(job.id, { action: 'keep', findingId: headerId });
  assert.equal(afterKeep.status, 'running');
  assert.equal(afterKeep.findings.find((f) => f.id === headerId).status, 'kept');

  releaseFeatures.resolve();
  const finalJob = await engine.waitForIdle(job.id);
  assert.equal(finalJob.status, 'complete');
  assert.equal(variantsSeen.length, 1);
  const homeOnly = finalJob.findings.find((f) => f.section === 'Home Only');
  assert.equal(homeOnly.referenceOnly, true);
  assert.equal(homeOnly.options.length, 0);
});

test('error cleanup, restart recovery clears stale active tasks, preserves durable double-another guard, and supports older jobs', async (t) => {
  const tmpRoot = await makeTempDir('recovery-older');
  const repoDir = path.join(tmpRoot, 'site-repo');
  const studioDir = path.join(tmpRoot, '.review-studio');
  await createStaticGitRepo(repoDir);

  const pricingReady = createDeferred();
  const failFeaturesNow = createDeferred();
  let passCount = 0;

  const workers1 = {
    async baseline() {
      return {
        brief: 'Recovery test',
        routes: [
          { path: '/pricing', status: 'discovered' },
          { path: '/features', status: 'discovered' },
        ],
      };
    },
    async analyze(ctx, route) {
      if (route.path === '/pricing') {
        await ctx.onFindings([
          {
            id: 'f-1',
            section: 'Plan Card',
            issue: 'Missing highlight',
            impact: 'High',
            routes: ['/pricing'],
            before: { desktop: 'before/p-d.png', mobile: 'before/p-m.png' },
          },
        ]);
        return [];
      }
      await failFeaturesNow.promise;
      throw new Error('Synthetic route analyzer crash');
    },
    async variants() {
      passCount += 1;
      if (passCount === 1) {
        setImmediate(() => pricingReady.resolve());
        return [
          {
            id: 'opt-1',
            title: 'Card A',
            rationale: 'Highlight tier',
            desktop: 'options/a-d.png',
            mobile: 'options/a-m.png',
          },
        ];
      }
      throw new Error('Interrupted pass 2');
    },
    async implement() {},
    async qa() {
      return { pass: true, feedback: 'ok' };
    },
  };

  const engine1 = createEngine({ rootDir: studioDir, workers: workers1, maxAnalyzeConcurrency: 2 });
  const created = await engine1.createJob({ repo: repoDir, url: 'https://example.com' });
  await pricingReady.promise;
  while (true) {
    const snap = await engine1.getJob(created.id);
    if (snap.findings.find((f) => f.id === 'f-1')?.options?.length === 1) break;
    await new Promise((r) => setImmediate(r));
  }

  // Request 'another' on f-1, then trigger analyzer failure
  await engine1.applyAction(created.id, { action: 'another', findingId: 'f-1', feedback: 'More contrast' });
  failFeaturesNow.resolve();
  const errored = await engine1.waitForIdle(created.id);
  await engine1.dispose();

  assert.equal(errored.status, 'error');
  // No stale queued/running tasks left after error
  assert.ok(errored.tasks.every((task) => task.status !== 'queued' && task.status !== 'running'));

  // Synthesize an older job on disk (missing tasks & referenceUrls & meta.json) + a crashed running task
  const store = createStore(studioDir);
  await store.updateJob(created.id, (draft) => {
    draft.status = 'running';
    draft.tasks.push({
      id: 'stale-task-1',
      role: 'variants',
      target: 'Plan Card',
      findingId: 'f-1',
      status: 'running',
      startedAt: new Date().toISOString(),
    });
  });

  const legacyJobId = 'job-legacy-001';
  const legacyJobDir = store.getJobDir(legacyJobId);
  await fs.mkdir(path.join(legacyJobDir, 'artifacts'), { recursive: true });
  await fs.writeFile(
    path.join(legacyJobDir, 'job.json'),
    JSON.stringify(
      {
        id: legacyJobId,
        repo: repoDir,
        url: 'https://example.com',
        status: 'review',
        stage: 'review',
        createdAt: new Date().toISOString(),
        routes: [{ path: '/pricing', status: 'analyzed' }],
        brief: 'Legacy brief',
        findings: [
          {
            id: 'legacy-f1',
            section: 'Legacy Header',
            issue: 'Legacy contrast issue',
            impact: 'Medium',
            routes: ['/pricing'],
            status: 'pending',
            before: { desktop: '', mobile: '' },
            options: [{ id: 'leg-opt-1', title: 'Legacy Opt', rationale: 'Better', desktop: '', mobile: '' }],
          },
        ],
        runs: [],
      },
      null,
      2
    ),
    'utf8'
  );

  const workers2 = {
    async baseline() {
      throw new Error('Baseline must not rerun');
    },
    async analyze(_ctx, route) {
      assert.equal(route.path, '/features');
      return [];
    },
    async variants(_ctx, finding) {
      return [
        {
          id: 'opt-2',
          title: 'Card B',
          rationale: 'Fresh pass after resume',
          desktop: 'options/b-d.png',
          mobile: 'options/b-m.png',
        },
      ];
    },
    async implement() {},
    async qa() {
      return { pass: true, feedback: 'ok' };
    },
  };

  const engine2 = createEngine({ rootDir: studioDir, workers: workers2 });
  t.after(async () => {
    await engine2.dispose();
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // Restart recovery marks crashed running job -> paused and stale active task -> interrupted
  const recovered = await engine2.getJob(created.id);
  assert.equal(recovered.status, 'paused');
  const staleTask = recovered.tasks.find((task) => task.id === 'stale-task-1');
  assert.equal(staleTask.status, 'interrupted');
  assert.ok(staleTask.finishedAt);

  // Durable double-'another' guard holds across restart before pass-2 completes
  await assert.rejects(
    () => engine2.applyAction(created.id, { action: 'another', findingId: 'f-1' }),
    (err) => err.status === 409
  );
  await assert.rejects(
    () => engine2.applyAction(created.id, { action: 'approve', findingId: 'f-1', optionId: 'opt-1' }),
    (err) => err.status === 409
  );

  // Resume finishes /features and pass-2 variants for f-1
  await engine2.applyAction(created.id, { action: 'resume' });
  const resumed = await engine2.waitForIdle(created.id);
  assert.equal(resumed.status, 'review');
  assert.equal(resumed.findings.find((f) => f.id === 'f-1').options.length, 2);

  // Older legacy job loads cleanly with normalized tasks/referenceUrls and completes on keep
  const legacyJob = await engine2.getJob(legacyJobId);
  assert.deepEqual(legacyJob.tasks, []);
  assert.deepEqual(legacyJob.referenceUrls, []);
  const legacyDone = await engine2.applyAction(legacyJobId, { action: 'keep', findingId: 'legacy-f1' });
  assert.equal(legacyDone.status, 'complete');
});

test('referenceUrls intake validation enforces max 3 and trusted public https allowlist', async (t) => {
  const tmpRoot = await makeTempDir('ref-urls');
  const repoDir = path.join(tmpRoot, 'site-repo');
  const studioDir = path.join(tmpRoot, '.review-studio');
  await createStaticGitRepo(repoDir);

  const workers = {
    async baseline() {
      return { brief: 'Ref check', routes: [{ path: '/', status: 'discovered' }] };
    },
    async analyze() {
      return [];
    },
    async variants() {
      return [];
    },
    async implement() {},
    async qa() {
      return { pass: true, feedback: 'ok' };
    },
  };

  const engine = createEngine({ rootDir: studioDir, workers });
  t.after(async () => {
    await engine.dispose();
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const invalidInputs = [
    'https://www.awwwards.com/sites/linear',
    [
      'https://figma.com/design/a/1',
      'https://figma.com/community/file/123/kit',
      'https://www.framer.com/community/gallery/one',
      'https://www.awwwards.com/sites/two',
    ],
    ['http://www.awwwards.com/sites/linear'],
    ['https://evil.example/sites/linear'],
    ['https://www.figma.com/file/'],
    ['https://www.figma.com/design/'],
    ['https://www.framer.com/pricing'],
    ['https://www.awwwards.com/sites/'],
    ['https://user:pass@www.awwwards.com/sites/linear'],
    ['https://www.awwwards.com:8443/sites/linear'],
    ['https://www.awwwards.com/sites/%2e%2e/admin'],
  ];

  for (const badRefs of invalidInputs) {
    await assert.rejects(
      () => engine.createJob({ repo: repoDir, url: 'https://example.com', referenceUrls: badRefs }),
      (err) => err.status === 400
    );
  }

  const valid = await engine.createJob({
    repo: repoDir,
    url: 'https://example.com',
    referenceUrls: [
      'https://www.figma.com/file/abc123/legacy-private',
      'https://framer.com/community/gallery/editorial-kit',
      'https://awwwards.com/sites/stripe-press',
    ],
  });
  await engine.waitForIdle(valid.id);
  const persisted = await engine.getJob(valid.id);
  assert.deepEqual(persisted.referenceUrls, [
    'https://www.figma.com/design/abc123/legacy-private',
    'https://www.framer.com/community/gallery/editorial-kit',
    'https://www.awwwards.com/sites/stripe-press',
  ]);
});
