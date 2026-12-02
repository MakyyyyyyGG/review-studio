import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyze, baseline, implement, qa, variants } from '../lib/workers.mjs';
import { fileExists } from '../lib/worker-utils.mjs';

function createSyntheticSiteServer(checkoutDir) {
  return http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;

    if (pathname === '/admin') {
      res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><h1>403 Forbidden</h1></body></html>');
      return;
    }

    if (pathname === '/styles.css') {
      try {
        const css = await fs.readFile(path.join(checkoutDir, 'styles.css'), 'utf8');
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' });
        res.end(css);
      } catch {
        res.writeHead(404);
        res.end('Not found');
      }
      return;
    }

    const pageMap = {
      '/': 'index.html',
      '/pricing': 'pricing.html',
      '/about': 'about.html',
    };
    const fileName = pageMap[pathname];
    if (!fileName) {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><h1>Not Found</h1></body></html>');
      return;
    }

    const headerHtml = await fs.readFile(path.join(checkoutDir, 'header.partial.html'), 'utf8');
    const bodyHtml = await fs.readFile(path.join(checkoutDir, fileName), 'utf8');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(bodyHtml.replace('<!--HEADER-->', headerHtml));
  });
}

async function seedSyntheticCheckout(checkoutDir) {
  await fs.mkdir(checkoutDir, { recursive: true });
  await fs.writeFile(
    path.join(checkoutDir, 'styles.css'),
    `
* { box-sizing: border-box; }
body { margin: 0; font-family: system-ui, sans-serif; color: #1a1a1a; background: #ffffff; }
header.site-header { display: flex; justify-content: space-between; align-items: center; padding: 14px 24px; background: #f2f2f2; border-bottom: 1px solid #ddd; }
header.site-header nav { display: flex; gap: 16px; align-items: center; }
header.site-header a { color: #666; text-decoration: none; }
header.site-header a:focus-visible, button:focus-visible { outline: 2px solid #111; outline-offset: 2px; }
main { max-width: 960px; margin: 0 auto; padding: 40px 24px; }
footer { padding: 24px; text-align: center; color: #666; border-top: 1px solid #eee; }
@media (prefers-reduced-motion: reduce) { * { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; } }
`,
    'utf8'
  );

  await fs.writeFile(
    path.join(checkoutDir, 'header.partial.html'),
    `<header class="site-header" id="site-header">
  <a href="/" class="brand">Acme Studio</a>
  <nav aria-label="Primary">
    <a href="/">Home</a>
    <a href="/pricing">Pricing</a>
    <a href="/about">About</a>
    <a href="/admin">Admin</a>
  </nav>
</header>`,
    'utf8'
  );

  const wrap = (title, mainHtml) => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><link rel="stylesheet" href="/styles.css"></head>
<body>
<!--HEADER-->
<main>${mainHtml}</main>
<footer>Acme Studio Inc.</footer>
</body></html>`;

  await fs.writeFile(
    path.join(checkoutDir, 'index.html'),
    wrap(
      'Acme Studio',
      `<section id="hero"><h1>Design Systems Made Simple</h1><p>Craft clear interfaces quickly.</p><a class="cta" href="/pricing">View Plans</a></section>`
    ),
    'utf8'
  );

  await fs.writeFile(
    path.join(checkoutDir, 'pricing.html'),
    wrap(
      'Pricing - Acme Studio',
      `<section id="pricing"><h1>Pricing</h1><p>Transparent plans for growing teams.</p><form><label for="email">Work Email</label><input id="email" type="email"><button type="submit">Start Trial</button></form></section>`
    ),
    'utf8'
  );

  await fs.writeFile(
    path.join(checkoutDir, 'about.html'),
    wrap('About - Acme Studio', `<section id="about"><h1>About Acme</h1><p>Independent studio building web tools.</p></section>`),
    'utf8'
  );
}

// TEST DOUBLE: Deterministic Codex runner simulating structured Codex CLI responses
// and applying real edits to the synthetic checkout during `implement`.
function createCodexTestDouble(checkoutDir, { failQa = false } = {}) {
  return async ({ role, sandbox, prompt }) => {
    if (role === 'baseline') {
      assert.equal(sandbox, 'read-only');
      return {
        verifiedModel: 'test-double-codex',
        verifiedEffort: 'medium',
        data: {
          brief: 'Clean minimal monochrome brand with neutral grays and system typography.',
          brandSummary: {
            tone: 'Minimalist studio',
            primaryColors: ['#1a1a1a', '#ffffff', '#f2f2f2'],
            typography: 'system-ui sans-serif',
            ctaHierarchy: 'Primary CTA links to /pricing',
            spacingRhythm: '24px container padding, 40px section rhythm',
            motionLanguage: 'Subtle transitions with reduced-motion safeguard',
          },
          paritySummary: 'Local server matches baseline structure.',
          crawlNotes: 'Discovered 3 public routes and 1 blocked admin route.',
        },
      };
    }

    if (role === 'analyze') {
      assert.equal(sandbox, 'read-only');
      if (prompt.includes('TARGET ROUTE: /pricing')) {
        return {
          verifiedModel: 'test-double-codex',
          verifiedEffort: 'medium',
          data: {
            findings: [
              {
                section: 'Site Header',
                targetSelector: '#site-header',
                componentKey: '',
                issue: 'Header links lack contrast and have no primary CTA button.',
                impact: 'Low visual hierarchy across pages.',
                evidence: 'Muted gray nav links on light gray bar.',
                severity: 'high',
                rubricDimensions: ['Visual Hierarchy', 'Brand Cohesion'],
              },
            ],
          },
        };
      }
      return {
        verifiedModel: 'test-double-codex',
        verifiedEffort: 'medium',
        data: {
          findings: [
            {
              section: 'Site Header',
              targetSelector: '#site-header',
              componentKey: '',
              issue: 'Header links lack contrast and have no primary CTA button.',
              impact: 'Visitors miss the main call to action across every page.',
              evidence: 'Header nav links are low-contrast #666 on #f2f2f2.',
              severity: 'high',
              rubricDimensions: ['Visual Hierarchy', 'Accessibility'],
            },
          ],
        },
      };
    }

    if (role === 'variants') {
      assert.equal(sandbox, 'read-only');
      const isRegen = prompt.includes('Make it darker');
      return {
        verifiedModel: 'test-double-codex',
        verifiedEffort: 'high',
        data: {
          options: [
            {
              id: isRegen ? 'midnight-bar' : 'editorial-bar',
              title: isRegen ? 'Midnight Contrast Header' : 'Editorial High-Contrast Header',
              rationale: isRegen
                ? 'Addresses feedback with a dark high-contrast bar and crisp pill CTA.'
                : 'Elevates brand clarity with crisp dark text and a dedicated pill CTA.',
              targetSelector: '#site-header',
              replaceMode: 'outerHTML',
              html: `<header class="site-header rs-v1" id="site-header">
  <a href="/" class="brand">Acme Studio</a>
  <nav aria-label="Primary">
    <a href="/">Home</a>
    <a href="/pricing">Pricing</a>
    <a href="/about">About</a>
    <a href="/pricing" class="rs-cta">Start Free</a>
  </nav>
</header>`,
              css: `#site-header.rs-v1 { background: ${isRegen ? '#0f172a' : '#111827'}; color: #fff; padding: 16px 28px; }
#site-header.rs-v1 a { color: #f8fafc; font-weight: 500; }
#site-header.rs-v1 a.rs-cta { background: #38bdf8; color: #0f172a; padding: 8px 14px; border-radius: 999px; font-weight: 700; }
@media (max-width: 768px) { #site-header.rs-v1 { flex-wrap: wrap; gap: 10px; } }
@media (prefers-reduced-motion: reduce) { #site-header.rs-v1 * { transition: none !important; } }`,
              js: '',
              motionFocusSelectors: ['#site-header a.rs-cta'],
              implementationNotes: 'Update header.partial.html and styles.css.',
            },
            {
              id: 'crisp-border-bar',
              title: 'Crisp Minimal Border Header',
              rationale: 'Clean white bar with dark ink typography and structured spacing.',
              targetSelector: '#site-header',
              replaceMode: 'styleOnly',
              html: '',
              css: `#site-header { background: #ffffff; border-bottom: 2px solid #111827; padding: 18px 28px; }
#site-header a { color: #111827; font-weight: 600; }`,
              js: '',
              motionFocusSelectors: ['#site-header nav a'],
              implementationNotes: 'Update styles.css header rules.',
            },
          ],
        },
      };
    }

    if (role === 'implement') {
      assert.equal(sandbox, 'read-only');
      return {
        verifiedModel: 'test-double-codex',
        verifiedEffort: 'high',
        data: {
          summary: 'Updated shared header.partial.html and styles.css with Midnight Contrast Header.',
          alreadyApplied: false,
          statusReason: '',
          edits: [
            {
              file: 'header.partial.html',
              sourceHash: '',
              op: 'replace',
              old: `<header class="site-header" id="site-header">
  <a href="/" class="brand">Acme Studio</a>
  <nav aria-label="Primary">
    <a href="/">Home</a>
    <a href="/pricing">Pricing</a>
    <a href="/about">About</a>
    <a href="/admin">Admin</a>
  </nav>
</header>`,
              new: `<header class="site-header rs-v1" id="site-header">
  <a href="/" class="brand">Acme Studio</a>
  <nav aria-label="Primary">
    <a href="/">Home</a>
    <a href="/pricing">Pricing</a>
    <a href="/about">About</a>
    <a href="/pricing" class="rs-cta">Start Free</a>
  </nav>
</header>`,
            },
            {
              file: 'styles.css',
              sourceHash: '',
              op: 'insert_after',
              old: 'footer { padding: 24px; text-align: center; color: #666; border-top: 1px solid #eee; }',
              new: '\n#site-header.rs-v1 { background: #0f172a; color: #fff; padding: 16px 28px; }\n#site-header.rs-v1 a { color: #f8fafc; font-weight: 500; }\n#site-header.rs-v1 a.rs-cta { background: #38bdf8; color: #0f172a; padding: 8px 14px; border-radius: 999px; font-weight: 700; }',
            },
          ],
          verificationNotes: 'Applied across all routes sharing header.partial.html.',
        },
      };
    }

    if (role === 'qa') {
      assert.equal(sandbox, 'read-only');
      return {
        verifiedModel: 'test-double-codex',
        verifiedEffort: 'high',
        data: failQa
          ? {
              pass: false,
              feedback: 'Header CTA pill color does not match approved option.',
              visualMatchScore: 0.45,
              failedChecks: ['visual-parity'],
            }
          : {
              pass: true,
              feedback: 'Midnight Contrast Header matches approved design across /, /pricing, and /about with accessible keyboard focus.',
              visualMatchScore: 0.96,
              failedChecks: [],
            },
      };
    }

    throw new Error(`Unexpected role: ${role}`);
  };
}

test('full end-to-end worker pipeline with real Playwright against local loopback synthetic site', async (t) => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-e2e-'));
  const checkoutDir = path.join(workDir, 'checkout');
  const artifactsDir = path.join(workDir, 'artifacts');
  await seedSyntheticCheckout(checkoutDir);

  const server = createSyntheticSiteServer(checkoutDir);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const localUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(workDir, { recursive: true, force: true });
  });

  const runLogs = [];
  const job = { id: 'job-1', repo: checkoutDir, url: localUrl, brief: '', routes: [], findings: [], runs: [] };
  const ctx = {
    job,
    checkout: checkoutDir,
    artifactsDir,
    localUrl,
    liveUrl: null,
    codexRunner: createCodexTestDouble(checkoutDir),
    runLog: async (entry) => {
      runLogs.push(entry);
      job.runs.push(entry);
    },
  };

  // 1. Baseline: discovers public pages + blocked /admin + shared header
  const base = await baseline(ctx);
  assert.ok(base.brief.length > 10);
  const paths = base.routes.map((r) => r.path);
  assert.ok(paths.includes('/'));
  assert.ok(paths.includes('/pricing'));
  assert.ok(paths.includes('/about'));
  const blockedAdmin = base.routes.find((r) => r.path === '/admin');
  assert.equal(blockedAdmin?.status, 'blocked');
  assert.ok(Object.keys(base.sharedComponents).length >= 1);
  job.brief = base.brief;
  job.routes = base.routes;

  // 2. Analyze: home route + pricing route dedups shared header
  const homeFindings = await analyze(ctx, { path: '/', status: 'ok' });
  assert.equal(homeFindings.length, 1);
  const headerFinding = homeFindings[0];
  assert.equal(headerFinding.status, 'pending');
  assert.ok(headerFinding.routes.includes('/'));
  assert.ok(headerFinding.routes.includes('/pricing'));
  assert.ok(headerFinding.routes.includes('/about'));
  assert.ok(!path.isAbsolute(headerFinding.before.desktop));
  assert.ok(await fileExists(path.join(artifactsDir, headerFinding.before.desktop)));
  assert.ok(await fileExists(path.join(artifactsDir, headerFinding.before.mobile)));
  job.findings.push(...homeFindings);

  const pricingFindings = await analyze(ctx, { path: '/pricing', status: 'ok' });
  assert.equal(pricingFindings.length, 0); // Deduplicated shared header

  // 3. Variants: renders real desktop/mobile PNGs + playable .webm motion previews
  const firstOpts = await variants(ctx, headerFinding);
  assert.ok(firstOpts.length >= 2 && firstOpts.length <= 3);
  for (const opt of firstOpts) {
    assert.ok(await fileExists(path.join(artifactsDir, opt.desktop)));
    assert.ok(await fileExists(path.join(artifactsDir, opt.mobile)));
    assert.ok(opt.video && opt.video.endsWith('.webm'));
    assert.ok(await fileExists(path.join(artifactsDir, opt.video)));
    assert.ok(opt.specPath && (await fileExists(path.join(artifactsDir, opt.specPath))));
  }
  headerFinding.options = firstOpts;

  // 4. Fresh regeneration with reviewer feedback stored on finding.reviewerFeedback
  const regenOpts = await variants(ctx, { ...headerFinding, revisions: 1, reviewerFeedback: 'Make it darker' });
  assert.equal(regenOpts[0].id, 'midnight-bar');
  assert.notEqual(regenOpts[0].desktop, firstOpts[0].desktop);

  // 5. Implement: applies selected approved option to client source
  const selected = regenOpts[0];
  const impl = await implement(ctx, headerFinding, selected);
  assert.ok(impl.changedFiles.includes('header.partial.html'));
  assert.ok(impl.changedFiles.includes('styles.css'));

  // 6. QA: verifies live served change across routes with real Playwright
  const qaPass = await qa(ctx, headerFinding, selected);
  assert.equal(qaPass.pass, true);
  assert.ok(qaPass.feedback.length > 5);

  // 7. QA negative case
  const qaFail = await qa({ ...ctx, codexRunner: createCodexTestDouble(checkoutDir, { failQa: true }) }, headerFinding, selected);
  assert.equal(qaFail.pass, false);
  assert.match(qaFail.feedback, /CTA pill color/i);

  // 8. Retried/discovered/analyzing route status is analyzed rather than rejected
  const retriedFindings = await analyze(ctx, { path: '/about', status: 'failed' });
  assert.ok(Array.isArray(retriedFindings));

  // 9. Unmatched variant target selector reports failure instead of falling back to main/body
  await assert.rejects(
    () =>
      variants(
        {
          ...ctx,
          codexRunner: async () => ({
            verifiedModel: 'test-double-codex',
            verifiedEffort: 'high',
            data: {
              options: [
                {
                  id: 'broken-1',
                  title: 'Broken 1',
                  rationale: 'Missing target',
                  targetSelector: '#does-not-exist',
                  replaceMode: 'outerHTML',
                  html: '<div>x</div>',
                  css: '',
                  js: '',
                  motionFocusSelectors: [],
                  implementationNotes: '',
                },
                {
                  id: 'broken-2',
                  title: 'Broken 2',
                  rationale: 'Missing target',
                  targetSelector: '#also-missing',
                  replaceMode: 'outerHTML',
                  html: '<div>y</div>',
                  css: '',
                  js: '',
                  motionFocusSelectors: [],
                  implementationNotes: '',
                },
              ],
            },
          }),
        },
        { ...headerFinding, targetSelector: '#nonexistent-component', componentKey: '' }
      ),
    /Failed to render usable variant previews/i
  );

  assert.ok(runLogs.length >= 6);
});

test('baseline labels routes beyond maxRoutes as discovered and QA ignores preexisting mobile overflow outside approved scope', async (t) => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-cov-qa-'));
  const checkoutDir = path.join(workDir, 'checkout');
  const artifactsDir = path.join(workDir, 'artifacts');
  await seedSyntheticCheckout(checkoutDir);

  // Introduce a PREEXISTING unrelated mobile overflow on the homepage footer
  const cssPath = path.join(checkoutDir, 'styles.css');
  const baseCss = await fs.readFile(cssPath, 'utf8');
  await fs.writeFile(cssPath, `${baseCss}\nfooter { width: 900px; }\n`, 'utf8');

  const server = createSyntheticSiteServer(checkoutDir);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const localUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(workDir, { recursive: true, force: true });
  });

  const ctx = {
    job: { id: 'job-cov', repo: checkoutDir, url: localUrl, brief: '', routes: [], findings: [], runs: [] },
    checkout: checkoutDir,
    artifactsDir,
    localUrl,
    liveUrl: null,
    maxRoutes: 1,
    codexRunner: createCodexTestDouble(checkoutDir),
    runLog: async () => {},
  };

  const base = await baseline(ctx);
  assert.match(base.brief, /Discovery & Batch Cap/i);
  const discoveredPricing = base.routes.find((r) => r.path === '/pricing');
  assert.equal(discoveredPricing?.status, 'discovered');

  // Incremental audit beyond maxRoutes captures and analyzes the discovered route
  const pricingFindings = await analyze(ctx, discoveredPricing);
  assert.equal(pricingFindings.length, 1);

  // Preexisting mobile overflow in footer must NOT automatically veto QA for an approved header change
  const homeFindings = await analyze(ctx, { path: '/', status: 'ok' });
  const finding = homeFindings[0] || pricingFindings[0];
  const opts = await variants(ctx, finding);
  await implement(ctx, finding, opts[0]);
  const qaRes = await qa(ctx, finding, opts[0]);
  assert.equal(qaRes.pass, true);
});

test('inner motion finding captures before.webm, live base path is honored in brief, and QA collects CTA/form runtime evidence', async (t) => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-accept-'));
  const checkoutDir = path.join(workDir, 'checkout');
  const artifactsDir = path.join(workDir, 'artifacts');
  await seedSyntheticCheckout(checkoutDir);

  const server = http.createServer(async (req, res) => {
    const p = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (p === '/ref' || p === '/ref/') {
      const html = (await fs.readFile(path.join(checkoutDir, 'index.html'), 'utf8')).replace(
        '<!--HEADER-->',
        await fs.readFile(path.join(checkoutDir, 'header.partial.html'), 'utf8')
      );
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (p === '/styles.css') {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
      res.end(await fs.readFile(path.join(checkoutDir, 'styles.css'), 'utf8'));
      return;
    }
    const map = { '/': 'index.html', '/pricing': 'pricing.html', '/about': 'about.html' };
    const file = map[p];
    if (!file) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const html = (await fs.readFile(path.join(checkoutDir, file), 'utf8')).replace(
      '<!--HEADER-->',
      await fs.readFile(path.join(checkoutDir, 'header.partial.html'), 'utf8')
    );
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const localUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(workDir, { recursive: true, force: true });
  });

  let capturedQaPrompt = '';
  const ctx = {
    job: { id: 'job-acc', repo: checkoutDir, url: localUrl, brief: '', routes: [], findings: [], runs: [] },
    checkout: checkoutDir,
    artifactsDir,
    localUrl,
    liveUrl: `${localUrl}/ref`,
    codexRunner: async ({ role, prompt }) => {
      if (role === 'baseline') {
        return {
          data: {
            brief: 'Minimal studio.',
            brandSummary: { tone: 'clean', primaryColors: [], typography: 'system-ui', ctaHierarchy: 'pricing', spacingRhythm: '24px', motionLanguage: 'subtle' },
            paritySummary: 'Checked live ref.',
            crawlNotes: '3 routes.',
          },
        };
      }
      if (role === 'analyze') {
        return {
          data: {
            findings: [
              {
                section: 'Pricing',
                targetSelector: '#pricing',
                componentKey: '',
                issue: 'Hover transition and reveal animation feel abrupt on pricing card.',
                impact: 'Jarring motion.',
                evidence: 'Abrupt state change.',
                severity: 'medium',
                rubricDimensions: ['Motion'],
              },
              {
                section: 'About Static Copy',
                targetSelector: '#about',
                componentKey: '',
                issue: 'Paragraph line length is slightly wide.',
                impact: 'Readability.',
                evidence: 'Static text block.',
                severity: 'low',
                rubricDimensions: ['Typography'],
              },
            ],
          },
        };
      }
      if (role === 'qa') {
        capturedQaPrompt = prompt;
        return { data: { pass: true, feedback: 'Verified.', visualMatchScore: 0.95, failedChecks: [] } };
      }
      throw new Error(`Unexpected role ${role}`);
    },
    runLog: async () => {},
  };

  const base = await baseline(ctx);
  assert.equal(base.parity.compared, true);
  assert.equal(base.parity.liveBasePath, '/ref');
  assert.match(base.brief, /Live Parity Coverage:/i);

  const pricingFindings = await analyze(ctx, { path: '/pricing', status: 'ok' });
  const motionFinding = pricingFindings.find((f) => f.section === 'Pricing');
  const staticFinding = pricingFindings.find((f) => f.section === 'About Static Copy');
  assert.ok(motionFinding.before.video && motionFinding.before.video.endsWith('-before.webm'));
  assert.ok(await fileExists(path.join(artifactsDir, motionFinding.before.video)));
  assert.equal(staticFinding.before.video, undefined);

  const qaRes = await qa(ctx, motionFinding, {
    id: 'opt-1',
    title: 'Smooth Motion',
    rationale: 'Polish',
    desktop: motionFinding.before.desktop,
    mobile: motionFinding.before.mobile,
  });
  assert.equal(qaRes.pass, true);
  assert.match(capturedQaPrompt, /formBehaviorChecks/i);
  assert.match(capturedQaPrompt, /untested/i);
  assert.match(capturedQaPrompt, /ctaDestinationChecks/i);
});

test('analyze measures unguarded infinite animations under standard vs reduced motion', async (t) => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-motion-ev-'));
  const checkoutDir = path.join(workDir, 'checkout');
  const artifactsDir = path.join(workDir, 'artifacts');
  await seedSyntheticCheckout(checkoutDir);
  await fs.writeFile(
    path.join(checkoutDir, 'styles.css'),
    `@keyframes pulse { from { opacity: 0.6; } to { opacity: 1; } }
     body { margin: 0; font-family: system-ui; }
     #hero .cta { display: inline-block; animation: pulse 1.2s infinite; }`,
    'utf8'
  );

  const server = createSyntheticSiteServer(checkoutDir);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const localUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(workDir, { recursive: true, force: true });
  });

  let analyzePrompt = '';
  await analyze(
    {
      job: { id: 'job-mot', findings: [] },
      checkout: checkoutDir,
      artifactsDir,
      localUrl,
      codexRunner: async ({ prompt }) => {
        analyzePrompt = prompt;
        return { data: { findings: [] } };
      },
      runLog: async () => {},
    },
    { path: '/', status: 'ok' }
  );

  assert.match(analyzePrompt, /"motionEvidence"/);
  assert.match(analyzePrompt, /"infiniteCount": 1/);
  assert.match(analyzePrompt, /"unresolvedReducedMotionDefect": true/);
});

test('loopback safeguard rejects non-loopback localUrl and read-only guard catches checkout writes in analyze', async (t) => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-guard-'));
  const checkoutDir = path.join(workDir, 'checkout');
  const artifactsDir = path.join(workDir, 'artifacts');
  await seedSyntheticCheckout(checkoutDir);
  t.after(() => fs.rm(workDir, { recursive: true, force: true }));

  await assert.rejects(
    () =>
      baseline({
        job: { id: 'j' },
        checkout: checkoutDir,
        artifactsDir,
        localUrl: 'https://example.com',
        runLog: async () => {},
      }),
    /loopback/i
  );

  const server = createSyntheticSiteServer(checkoutDir);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise((resolve) => server.close(resolve)));

  // TEST DOUBLE: malicious runner that tries to mutate checkout during read-only analyze
  const mutatingRunner = async () => {
    await fs.writeFile(path.join(checkoutDir, 'rogue.txt'), 'mutated', 'utf8');
    return { data: { findings: [] } };
  };

  await assert.rejects(
    () =>
      analyze(
        {
          job: { id: 'j', findings: [] },
          checkout: checkoutDir,
          artifactsDir,
          localUrl: `http://127.0.0.1:${port}`,
          codexRunner: mutatingRunner,
          runLog: async () => {},
        },
        { path: '/', status: 'ok' }
      ),
    /Read-only stage "analyze" unexpectedly modified client source/i
  );
});
