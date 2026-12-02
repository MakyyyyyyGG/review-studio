import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import {
  clearReferenceCache,
  detectBotChallenge,
  extractPreviewImageUrls,
  normalizeOptionReferences,
  resolveFindingReferences,
  validateReferenceUrl,
} from '../lib/worker-references.mjs';
import { analyze, qa, variants } from '../lib/workers.mjs';
import { fileExists } from '../lib/worker-utils.mjs';

// Valid >1KB synthetic PNG buffer for mocked preview image responses
const FAKE_PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(2048, 0x42),
]);

function mockResponse({ status = 200, body = '', headers = {} } = {}) {
  const headerMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    status,
    headers: {
      get: (k) => headerMap.get(String(k).toLowerCase()) ?? null,
    },
    text: async () => (Buffer.isBuffer(body) ? body.toString('utf8') : String(body)),
    json: async () => JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : String(body)),
    arrayBuffer: async () => {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

test('validateReferenceUrl allows official Framer gallery, Awwwards sites, and Figma files while rejecting unsafe URLs', () => {
  const arch = validateReferenceUrl('https://www.framer.com/community/gallery/categories/architecture/?utm_source=test#top');
  assert.equal(arch?.source, 'framer');
  assert.equal(arch?.url, 'https://www.framer.com/community/gallery/categories/architecture/');

  const aww = validateReferenceUrl('https://awwwards.com/sites/studio-example?ref=1');
  assert.equal(aww?.source, 'awwwards');
  assert.equal(aww?.url, 'https://www.awwwards.com/sites/studio-example');

  const fig = validateReferenceUrl('https://www.figma.com/design/abc123/Landing-System?node-id=1-2');
  assert.equal(fig?.source, 'figma');
  assert.equal(fig?.url, 'https://www.figma.com/design/abc123/Landing-System');

  const figComm = validateReferenceUrl('https://www.figma.com/community/file/123456/editorial-kit');
  assert.equal(figComm?.source, 'figma');

  // Rejected cases
  assert.equal(validateReferenceUrl('http://www.framer.com/community/gallery/'), null);
  assert.equal(validateReferenceUrl('https://127.0.0.1/community/gallery/'), null);
  assert.equal(validateReferenceUrl('https://localhost/sites/demo'), null);
  assert.equal(validateReferenceUrl('https://192.168.1.10/sites/demo'), null);
  assert.equal(validateReferenceUrl('https://evil.example.com/community/gallery/'), null);
  assert.equal(validateReferenceUrl('https://www.framer.com/pricing'), null);
  assert.equal(validateReferenceUrl('https://www.figma.com/login'), null);
  assert.equal(validateReferenceUrl('https://user:pass@www.framer.com/community/gallery/'), null);
});

test('extractPreviewImageUrls handles Framer trailing-slash srcset, prioritizes ~1024w project screenshots, and rejects avatars/client URLs', () => {
  const html = `
    <html>
      <head>
        <meta property="og:image" content="https://www.framer.com/images/og-image.png" />
        <link rel="icon" href="https://www.framer.com/favicon.ico" />
      </head>
      <body>
        <img src="https://www.framer.com/images/framer-logo.svg" />
        <img srcset="/creators-assets/_next/image/?url=https%3A%2F%2Fframerusercontent.com%2Fimages%2Favatar%2Fuser_70.png&amp;w=1024&amp;q=70 1024w" />
        <img srcset="/creators-assets/_next/image/?url=https%3A%2F%2Fclient-private.example.com%2Fsecret.png&amp;w=1024&amp;q=70 1024w" />
        <img srcset="
          /creators-assets/_next/image/?url=https%3A%2F%2Fframerusercontent.com%2Fimages%2Farch-project.png&amp;w=32&amp;q=70 32w,
          /creators-assets/_next/image/?url=https%3A%2F%2Fframerusercontent.com%2Fimages%2Farch-project.png&amp;w=640&amp;q=70 640w,
          /creators-assets/_next/image/?url=https%3A%2F%2Fframerusercontent.com%2Fimages%2Farch-project.png&amp;w=1024&amp;q=70 1024w,
          /creators-assets/_next/image/?url=https%3A%2F%2Fframerusercontent.com%2Fimages%2Farch-project.png&amp;w=2048&amp;q=70 2048w
        " />
      </body>
    </html>
  `;
  const urls = extractPreviewImageUrls(
    html,
    'framer',
    'https://www.framer.com/community/gallery/categories/architecture/'
  );
  assert.equal(urls.length, 3);
  assert.match(urls[0], /^https:\/\/www\.framer\.com\/creators-assets\/_next\/image\/\?.*w=1024/);
  for (const u of urls) {
    assert.doesNotMatch(u, /w=32\b|avatar|user_70|client-private|og-image|logo|favicon/i);
  }
});

test('extractPreviewImageUrls allows verified Framer Vercel Blob media inside optimizer and rejects arbitrary Vercel Blob', () => {
  const verifiedNested = encodeURIComponent(
    'https://y4pdgnepgswqffpt.public.blob.vercel-storage.com/media/c52547ae-74d6-4150-82d7-5780c4e144e8/01a21476-491e-748e-aad1-533cdaf1cced.jpg'
  );
  const rogueBlob = encodeURIComponent(
    'https://other-tenant.public.blob.vercel-storage.com/media/c52547ae-74d6-4150-82d7-5780c4e144e8/01a21476-491e-748e-aad1-533cdaf1cced.jpg'
  );
  const nonMediaPath = encodeURIComponent(
    'https://y4pdgnepgswqffpt.public.blob.vercel-storage.com/other/arbitrary.jpg'
  );
  const html = `
    <img srcset="
      /creators-assets/_next/image/?url=${rogueBlob}&amp;w=1080&amp;q=75 1080w,
      /creators-assets/_next/image/?url=${nonMediaPath}&amp;w=1080&amp;q=75 1080w,
      /creators-assets/_next/image/?url=${verifiedNested}&amp;w=32&amp;q=70 32w,
      /creators-assets/_next/image/?url=${verifiedNested}&amp;w=640&amp;q=75 640w,
      /creators-assets/_next/image/?url=${verifiedNested}&amp;w=1080&amp;q=75 1080w,
      /creators-assets/_next/image/?url=${verifiedNested}&amp;w=1200&amp;q=75 1200w,
      /creators-assets/_next/image/?url=${verifiedNested}&amp;w=2048&amp;q=75 2048w
    " />
  `;
  const urls = extractPreviewImageUrls(
    html,
    'framer',
    'https://www.framer.com/community/gallery/categories/architecture/'
  );
  assert.equal(urls.length, 4);
  assert.match(urls[0], /w=(?:1080|1200)&/);
  for (const u of urls) {
    assert.doesNotMatch(u, /other-tenant|other%2Farbitrary|w=32\b/i);
    assert.doesNotMatch(u, /,$/);
  }
});

test('extractPreviewImageUrls prefers Awwwards og:image screenshot over user avatars on /sites/<name>', () => {
  const html = `
    <html>
      <head>
        <meta property="og:title" content="Locomotive - Awwwards SOTD" />
        <meta property="og:image" content="https://assets.awwwards.com/awards/screenshots/2014/07/53bf50f3c9798.jpeg" />
      </head>
      <body>
        <img src="https://assets.awwwards.com/awards/media/cache/thumb_user_70/default/user3.jpg" />
        <img src="https://assets.awwwards.com/awards/submissions/2014/07/sub-preview.jpg" />
      </body>
    </html>
  `;
  const urls = extractPreviewImageUrls(html, 'awwwards', 'https://www.awwwards.com/sites/locomotive');
  assert.equal(urls[0], 'https://assets.awwwards.com/awards/screenshots/2014/07/53bf50f3c9798.jpeg');
  assert.equal(urls[1], 'https://assets.awwwards.com/awards/submissions/2014/07/sub-preview.jpg');
  for (const u of urls) {
    assert.doesNotMatch(u, /thumb_user|default\/user|user3/i);
  }
});

test('resolveFindingReferences fetches Framer preview and Figma oEmbed thumbnail without leaking customer data', async (t) => {
  clearReferenceCache();
  const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-ref-live-'));
  t.after(() => fs.rm(artifactsDir, { recursive: true, force: true }));

  const seenRequests = [];
  const transport = async (url, init) => {
    seenRequests.push({ url, headers: init?.headers || {} });
    if (url.startsWith('https://www.figma.com/api/oembed?')) {
      return mockResponse({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Minimal Editorial Design Kit',
          thumbnail_url: 'https://s3-alpha.figma.com/thumbnails/editorial-preview.png',
        }),
      });
    }
    if (url === 'https://s3-alpha.figma.com/thumbnails/editorial-preview.png') {
      return mockResponse({
        status: 200,
        headers: { 'content-type': 'image/png' },
        body: FAKE_PNG_BYTES,
      });
    }
    if (url === 'https://www.framer.com/community/gallery/categories/architecture/') {
      return mockResponse({
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: '<head><meta property="og:title" content="Architecture Websites — Framer Gallery"></head><img srcset="/creators-assets/_next/image/?url=https%3A%2F%2Fframerusercontent.com%2Fimages%2Fstudio1.png&amp;w=1024&amp;q=80 1024w">',
      });
    }
    if (url.startsWith('https://www.framer.com/creators-assets/_next/image/?')) {
      return mockResponse({
        status: 200,
        headers: { 'content-type': 'image/png' },
        body: FAKE_PNG_BYTES,
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const pack = await resolveFindingReferences({
    finding: { id: 'f1', section: 'Architecture Hero', issue: 'Weak editorial hierarchy' },
    brief: 'SECRET_CUSTOMER_BRIEF_TOKEN_999',
    jobReferenceUrls: [
      'https://www.figma.com/design/abc123/Editorial-Kit',
      'https://www.framer.com/community/gallery/categories/architecture/',
    ],
    artifactsDir,
    jobId: 'job-ref-1',
    transport,
  });

  assert.equal(pack.consulted.length, 2);
  assert.equal(pack.images.length, 2);
  for (const imgPath of pack.images) {
    assert.ok(await fileExists(imgPath));
  }
  assert.equal(pack.manifest[0].basis, 'oembed-thumbnail');
  assert.equal(pack.manifest[0].liveVisited, true);
  assert.equal(pack.manifest[1].basis, 'live-preview');
  assert.equal(pack.manifest[1].liveVisited, true);
  assert.equal(pack.manifest[1].title, 'Architecture Websites — Framer Gallery');

  // Verify zero customer data leaked to remote requests
  for (const req of seenRequests) {
    assert.doesNotMatch(req.url, /SECRET_CUSTOMER_BRIEF|127\.0\.0\.1|localhost/i);
    assert.doesNotMatch(JSON.stringify(req.headers), /SECRET_CUSTOMER_BRIEF|authorization|cookie/i);
  }
});

test('resolveFindingReferences denies unsafe redirects, rejects bot challenges/403, and caches concurrent failures', async (t) => {
  clearReferenceCache();
  const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-ref-fail-'));
  t.after(() => fs.rm(artifactsDir, { recursive: true, force: true }));

  assert.equal(detectBotChallenge(200, '<html><title>Just a moment...</title>Cloudflare</html>').blocked, true);
  assert.equal(detectBotChallenge(403, 'Forbidden').blocked, true);

  let callCount = 0;
  const transport = async (url) => {
    callCount += 1;
    if (url.includes('framer.com')) {
      // Simulate Cloudflare bot challenge
      return mockResponse({
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: '<html><title>Just a moment...</title><body>Verify you are human - Cloudflare</body></html>',
      });
    }
    if (url.includes('awwwards.com')) {
      // Simulate malicious redirect to loopback
      return mockResponse({
        status: 302,
        headers: { location: 'http://127.0.0.1:8080/internal-admin' },
      });
    }
    throw new Error('offline');
  };

  // Concurrent requests for the same job must dedup even on failure
  const [packA, packB] = await Promise.all([
    resolveFindingReferences({
      finding: { id: 'f1', section: 'Hero', issue: 'Hierarchy' },
      artifactsDir,
      jobId: 'job-dedup-fail',
      transport,
    }),
    resolveFindingReferences({
      finding: { id: 'f2', section: 'Hero', issue: 'Hierarchy' },
      artifactsDir,
      jobId: 'job-dedup-fail',
      transport,
    }),
  ]);

  assert.equal(callCount, 2); // Only 1 attempt per unique source URL despite 2 concurrent calls
  assert.equal(packA.consulted.length, 0);
  assert.equal(packA.manifest.length, 0);
  assert.equal(packA.images.length, 0);
  assert.equal(packB.consulted.length, 0);
  assert.equal(packB.images.length, 0);
  assert.match(packA.offlineHeuristics, /No live visual reference previews/i);
  assert.deepEqual(
    normalizeOptionReferences(
      [
        {
          title: 'Framer Community Gallery — Architecture',
          url: 'https://www.framer.com/community/gallery/categories/architecture/',
          source: 'framer',
          insight: 'Should not be cited when fetch failed.',
        },
      ],
      packA.consulted
    ),
    []
  );
});

test('normalizeOptionReferences keeps only validated consulted references with non-empty insights', () => {
  const consulted = [
    {
      id: 'framer-architecture-gallery',
      title: 'Framer Community Gallery — Architecture',
      url: 'https://www.framer.com/community/gallery/categories/architecture/',
      source: 'framer',
    },
  ];
  const normalized = normalizeOptionReferences(
    [
      {
        title: 'Spoofed Title',
        url: 'https://www.framer.com/community/gallery/categories/architecture/?x=1',
        source: 'wrong',
        insight: 'Adapted the 2-column asymmetric hero split with hairline divider.',
      },
      {
        title: 'Unconsulted Site',
        url: 'https://www.awwwards.com/sites/not-consulted',
        source: 'awwwards',
        insight: 'Should be dropped.',
      },
      {
        title: 'Empty Insight',
        url: 'https://www.framer.com/community/gallery/categories/architecture/',
        source: 'framer',
        insight: '   ',
      },
    ],
    consulted
  );

  assert.equal(normalized.length, 1);
  assert.deepEqual(normalized[0], {
    title: 'Framer Community Gallery — Architecture',
    url: 'https://www.framer.com/community/gallery/categories/architecture/',
    source: 'framer',
    insight: 'Adapted the 2-column asymmetric hero split with hairline divider.',
  });
});

test('workers analyze streams onFindings per slice, variants attaches consulted references, and qa awaits option.specPath', async (t) => {
  clearReferenceCache();
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-worker-ref-e2e-'));
  const checkoutDir = path.join(workDir, 'checkout');
  const artifactsDir = path.join(workDir, 'artifacts');
  await fs.mkdir(checkoutDir, { recursive: true });

  const htmlPage = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Studio</title>
<style>body{margin:0;font-family:system-ui;} #hero{padding:40px;background:#fff;color:#111;}</style></head>
<body><main><section id="hero"><h1>Studio Craft</h1><p>Independent design engineering.</p><a class="cta" href="/#hero">Explore</a></section></main></body>
</html>`;

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(htmlPage);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const localUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(workDir, { recursive: true, force: true });
  });

  const streamedBatches = [];
  let capturedVariantsImages = [];
  let capturedVariantsPrompt = '';
  let capturedQaPrompt = '';

  const referenceTransport = async (url) => {
    if (url === 'https://www.framer.com/community/gallery/categories/architecture/') {
      return mockResponse({
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: '<img srcset="/creators-assets/_next/image/?url=https%3A%2F%2Fframerusercontent.com%2Fimages%2Farch-card.png&amp;w=1024&amp;q=80 1024w">',
      });
    }
    if (url.startsWith('https://www.framer.com/creators-assets/_next/image/?')) {
      return mockResponse({
        status: 200,
        headers: { 'content-type': 'image/png' },
        body: FAKE_PNG_BYTES,
      });
    }
    return mockResponse({ status: 403, body: 'Forbidden' });
  };

  const ctx = {
    job: {
      id: 'job-stream-ref',
      brief: 'Minimal architectural studio with crisp typography.',
      findings: [],
      referenceUrls: ['https://www.framer.com/community/gallery/categories/architecture/'],
    },
    checkout: checkoutDir,
    artifactsDir,
    localUrl,
    referenceTransport,
    onFindings: async (batch) => {
      streamedBatches.push(batch);
    },
    codexRunner: async ({ role, prompt, images }) => {
      if (role === 'analyze') {
        return {
          data: {
            findings: [
              {
                section: 'Architecture Hero',
                targetSelector: '#hero',
                componentKey: '',
                issue: 'Hero lacks editorial grid structure and CTA contrast.',
                impact: 'Weak first impression.',
                evidence: 'Flat single-column text block.',
                severity: 'high',
                rubricDimensions: ['Visual Hierarchy'],
              },
            ],
          },
        };
      }
      if (role === 'variants') {
        capturedVariantsImages = images;
        capturedVariantsPrompt = prompt;
        return {
          data: {
            options: [
              {
                id: 'arch-split',
                title: 'Asymmetric Editorial Split',
                rationale: 'Pairs bold headline with structured right rail.',
                targetSelector: '#hero',
                replaceMode: 'styleOnly',
                html: '',
                css: '#hero { display: grid; grid-template-columns: 1.4fr 1fr; gap: 32px; border-bottom: 1px solid #111; }',
                js: '',
                motionFocusSelectors: ['#hero .cta'],
                implementationNotes: 'Update hero CSS grid.',
                references: [
                  {
                    title: 'Framer Community Gallery — Architecture',
                    url: 'https://www.framer.com/community/gallery/categories/architecture/',
                    source: 'framer',
                    insight: 'Adapted asymmetric 1.4fr/1fr editorial split and hairline bottom rule to client studio brief.',
                  },
                  {
                    title: 'Fake Unconsulted',
                    url: 'https://www.awwwards.com/sites/never-consulted',
                    source: 'awwwards',
                    insight: 'Must be filtered out.',
                  },
                ],
              },
              {
                id: 'monolith-band',
                title: 'Monolith Band Hero',
                rationale: 'High-contrast dark band with focused CTA.',
                targetSelector: '#hero',
                replaceMode: 'styleOnly',
                html: '',
                css: '#hero { background: #111; color: #fff; padding: 64px 40px; } #hero a { color: #fff; }',
                js: '',
                motionFocusSelectors: ['#hero .cta'],
                implementationNotes: 'Apply dark hero tokens.',
                references: [],
              },
            ],
          },
        };
      }
      if (role === 'qa') {
        capturedQaPrompt = prompt;
        return { data: { pass: true, feedback: 'Looks great.', visualMatchScore: 0.95, failedChecks: [] } };
      }
      throw new Error(`Unexpected role ${role}`);
    },
    runLog: async () => {},
  };

  // 1. Analyze publishes batchGrouped.findings via ctx.onFindings
  const findings = await analyze(ctx, { path: '/', status: 'ok' });
  assert.equal(findings.length, 1);
  assert.equal(streamedBatches.length, 1);
  assert.equal(streamedBatches[0][0].id, findings[0].id);

  // 2. Variants attaches retrieved reference preview image + manifest + validated option.references
  const opts = await variants(ctx, findings[0]);
  assert.equal(opts.length, 2);
  assert.ok(capturedVariantsImages.length >= 3); // before desktop + mobile + fetched Framer preview
  assert.match(capturedVariantsPrompt, /VISUAL INSPIRATION REFERENCES/);
  assert.equal(opts[0].references.length, 1);
  assert.equal(opts[0].references[0].url, 'https://www.framer.com/community/gallery/categories/architecture/');
  assert.match(opts[0].references[0].insight, /asymmetric 1\.4fr\/1fr/i);
  assert.deepEqual(opts[1].references, []);

  // 3. QA properly awaits readJsonSafe(option.specPath) so cssNotes from spec file appear in prompt
  const qaRes = await qa(ctx, findings[0], opts[0]);
  assert.equal(qaRes.pass, true);
  assert.match(capturedQaPrompt, /grid-template-columns: 1\.4fr 1fr/);
});

test('resolveFindingReferences converts real AVIF preview and cached AVIF entries to PNG and enforces body read timeout', async (t) => {
  clearReferenceCache();
  const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-ref-avif-'));
  t.after(() => fs.rm(artifactsDir, { recursive: true, force: true }));

  // Generate a real 160x120 AVIF image buffer using sharp
  const avifBuf = await sharp({
    create: { width: 160, height: 120, channels: 3, background: { r: 34, g: 85, b: 136 } },
  })
    .avif({ quality: 60 })
    .toBuffer();

  let seenAcceptHeader = '';
  const transport = async (url, init) => {
    if (url === 'https://www.framer.com/community/gallery/categories/architecture/') {
      return mockResponse({
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: '<img srcset="/creators-assets/_next/image/?url=https%3A%2F%2Fframerusercontent.com%2Fimages%2Freal-avif.png&amp;w=1080&amp;q=75 1080w">',
      });
    }
    if (url.startsWith('https://www.framer.com/creators-assets/_next/image/?')) {
      seenAcceptHeader = init?.headers?.accept || '';
      return mockResponse({
        status: 200,
        headers: { 'content-type': 'image/avif' },
        body: avifBuf,
      });
    }
    return mockResponse({ status: 403, body: 'Forbidden' });
  };

  const pack = await resolveFindingReferences({
    finding: { id: 'f-avif', section: 'Hero', issue: 'Hierarchy' },
    jobReferenceUrls: ['https://www.framer.com/community/gallery/categories/architecture/'],
    artifactsDir,
    jobId: 'job-avif-1',
    transport,
  });

  assert.match(seenAcceptHeader, /^image\/png,image\/jpeg/);
  assert.doesNotMatch(seenAcceptHeader, /avif|webp/i);
  assert.equal(pack.images.length, 1);
  assert.ok(pack.images[0].endsWith('.png'));
  const savedBytes = await fs.readFile(pack.images[0]);
  assert.deepEqual([...savedBytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const meta = await sharp(savedBytes).metadata();
  assert.equal(meta.format, 'png');
  assert.equal(meta.width, 160);
  assert.equal(meta.height, 120);

  // Legacy cached .avif entry on disk must be normalized to .png rather than returned unchanged
  clearReferenceCache('job-avif-legacy');
  const legacyAvifAbs = path.join(artifactsDir, 'references', 'legacy-cached.avif');
  await fs.writeFile(legacyAvifAbs, avifBuf);
  const cacheIndexAbs = path.join(artifactsDir, 'references', 'cache-index.json');
  await fs.writeFile(
    cacheIndexAbs,
    JSON.stringify({
      'https://www.framer.com/community/gallery/categories/architecture/': {
        id: 'framer-architecture-gallery',
        title: 'Framer Community Gallery — Architecture',
        url: 'https://www.framer.com/community/gallery/categories/architecture/',
        source: 'framer',
        status: 'fetched',
        basis: 'live-preview',
        liveVisited: true,
        failureReason: null,
        previewImageRel: 'references/legacy-cached.avif',
      },
    }),
    'utf8'
  );
  const upgradedPack = await resolveFindingReferences({
    finding: { id: 'f-avif-2', section: 'Hero', issue: 'Hierarchy' },
    jobReferenceUrls: ['https://www.framer.com/community/gallery/categories/architecture/'],
    artifactsDir,
    jobId: 'job-avif-legacy',
    transport: async () => mockResponse({ status: 403, body: 'Forbidden' }),
  });
  assert.equal(upgradedPack.images.length, 1);
  assert.ok(upgradedPack.images[0].endsWith('.png'));
  const upgradedMeta = await sharp(await fs.readFile(upgradedPack.images[0])).metadata();
  assert.equal(upgradedMeta.format, 'png');

  // Stalled body read must time out promptly under timeoutMs
  clearReferenceCache('job-stall');
  const stallArtifactsDir = path.join(artifactsDir, 'stall-fresh');
  let stallTransportCalls = 0;
  const t0 = Date.now();
  const stallPack = await resolveFindingReferences({
    finding: { id: 'f-stall', section: 'Hero', issue: 'Hierarchy' },
    jobReferenceUrls: ['https://www.framer.com/community/gallery/categories/architecture/'],
    artifactsDir: stallArtifactsDir,
    jobId: 'job-stall',
    timeoutMs: 250,
    transport: async () => {
      stallTransportCalls += 1;
      return {
        status: 200,
        headers: { get: () => 'text/html' },
        arrayBuffer: () => new Promise(() => {}),
      };
    },
  });
  assert.ok(stallTransportCalls >= 1);
  assert.equal(stallPack.images.length, 0);
  assert.ok(Date.now() - t0 < 2000);
});
