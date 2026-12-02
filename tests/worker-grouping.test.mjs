import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { groupFindingsAcrossRoutes } from '../lib/worker-grouping.mjs';
import { readJsonSafe } from '../lib/worker-utils.mjs';

test('groupFindingsAcrossRoutes deduplicates shared header across routes while preserving all detections and per-route screens', async (t) => {
  const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-group-'));
  t.after(() => fs.rm(artifactsDir, { recursive: true, force: true }));

  const baselineEvidence = {
    sharedComponents: {
      'shared-header-abcd1234': {
        componentKey: 'shared-header-abcd1234',
        sectionName: 'Site Header',
        landmark: 'header',
        signature: 'abcd1234ef56',
        routes: ['/', '/pricing', '/about'],
        selectorsByRoute: {
          '/': 'header',
          '/pricing': 'header',
          '/about': 'header',
        },
      },
    },
    routeScreens: {
      '/': { desktop: 'routes/home-desktop.png', mobile: 'routes/home-mobile.png' },
      '/pricing': { desktop: 'routes/pricing-desktop.png', mobile: 'routes/pricing-mobile.png' },
      '/about': { desktop: 'routes/about-desktop.png', mobile: 'routes/about-mobile.png' },
    },
  };

  const homeCapture = {
    path: '/',
    before: baselineEvidence.routeScreens['/'],
    sections: [
      { selector: 'header', sectionName: 'Site Header', landmark: 'header', signature: 'abcd1234ef56' },
      { selector: 'main > section:nth-of-type(1)', sectionName: 'Hero', landmark: 'section', signature: 'hero1111' },
    ],
  };

  const pricingCapture = {
    path: '/pricing',
    before: baselineEvidence.routeScreens['/pricing'],
    sections: [
      { selector: 'header', sectionName: 'Site Header', landmark: 'header', signature: 'abcd1234ef56' },
      { selector: 'main > section:nth-of-type(1)', sectionName: 'Pricing Tiers', landmark: 'section', signature: 'price2222' },
    ],
  };

  const first = await groupFindingsAcrossRoutes({
    routePath: '/',
    rawFindings: [
      {
        section: 'Site Header',
        targetSelector: 'header',
        componentKey: 'shared-header-abcd1234',
        issue: 'Navigation links have low contrast and no visible CTA emphasis.',
        impact: 'Users struggle to find primary action across all pages.',
        evidence: 'Measured nav links blend into header background.',
        severity: 'high',
      },
      {
        section: 'Hero',
        targetSelector: 'main > section:nth-of-type(1)',
        componentKey: '',
        issue: 'Hero subhead is cramped on mobile.',
        impact: 'Reduces above-the-fold clarity.',
        evidence: '390px screenshot shows tight line spacing.',
        severity: 'medium',
      },
    ],
    routeCapture: homeCapture,
    baselineEvidence,
    existingFindings: [],
    artifactsDir,
  });

  assert.equal(first.findings.length, 2);
  const headerFinding = first.findings.find((f) => f.section === 'Site Header');
  assert.deepEqual(headerFinding.routes, ['/', '/pricing', '/about']);
  assert.equal(headerFinding.routeScreens['/pricing'].desktop, 'routes/pricing-desktop.png');
  assert.equal(headerFinding.routeScreens['/about'].mobile, 'routes/about-mobile.png');

  // Second route flags the same shared header + a pricing-only issue
  const second = await groupFindingsAcrossRoutes({
    routePath: '/pricing',
    rawFindings: [
      {
        section: 'Site Header',
        targetSelector: 'header',
        componentKey: 'shared-header-abcd1234',
        issue: 'Navigation links have low contrast and weak CTA emphasis.',
        impact: 'Global navigation lacks visual hierarchy.',
        evidence: 'Observed on /pricing header.',
        severity: 'high',
      },
      {
        section: 'Pricing Tiers',
        targetSelector: 'main > section:nth-of-type(1)',
        componentKey: '',
        issue: 'Recommended plan is not visually differentiated.',
        impact: 'Slows plan selection.',
        evidence: 'All cards look identical.',
        severity: 'high',
      },
    ],
    routeCapture: pricingCapture,
    baselineEvidence,
    existingFindings: first.findings,
    artifactsDir,
  });

  // Duplicate shared header should NOT emit a second card; only Pricing Tiers emits
  assert.equal(second.findings.length, 1);
  assert.equal(second.findings[0].section, 'Pricing Tiers');
  assert.deepEqual(second.findings[0].routes, ['/pricing']);

  // Both raw detections remain accessible on the grouped finding AND in persisted dedup ledger
  assert.equal(headerFinding.detections.length, 2);
  const ledger = await readJsonSafe(path.join(artifactsDir, 'evidence', 'dedup-detections.json'));
  assert.equal(ledger.detections.length, 4);
  const screens = await readJsonSafe(path.join(artifactsDir, 'evidence', 'route-screens.json'));
  assert.equal(screens['/about'].desktop, 'routes/about-desktop.png');
});

test('concurrent groupFindingsAcrossRoutes calls serialize ledger writes and preserve all per-route screens', async (t) => {
  const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-group-race-'));
  t.after(() => fs.rm(artifactsDir, { recursive: true, force: true }));

  const routes = ['/r1', '/r2', '/r3', '/r4'];
  await Promise.all(
    routes.map((r) =>
      groupFindingsAcrossRoutes({
        routePath: r,
        rawFindings: [
          {
            section: `Section ${r}`,
            targetSelector: '#main',
            componentKey: '',
            issue: `Unique issue on ${r}`,
            impact: 'Impact',
            evidence: 'Evidence',
            severity: 'medium',
          },
        ],
        routeCapture: {
          path: r,
          before: { desktop: `routes/${r.slice(1)}-desktop.png`, mobile: `routes/${r.slice(1)}-mobile.png` },
          sections: [],
        },
        baselineEvidence: { sharedComponents: {}, routeScreens: {} },
        existingFindings: [],
        artifactsDir,
      })
    )
  );

  const ledger = await readJsonSafe(path.join(artifactsDir, 'evidence', 'dedup-detections.json'));
  assert.equal(ledger.detections.length, 4);
  const screens = await readJsonSafe(path.join(artifactsDir, 'evidence', 'route-screens.json'));
  for (const r of routes) {
    assert.equal(screens[r].desktop, `routes/${r.slice(1)}-desktop.png`);
  }
});

test('referenceOnly homepage shared finding does not suppress actionable inner-route finding and preserves confirmedRoutes', async (t) => {
  const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-group-refonly-'));
  t.after(() => fs.rm(artifactsDir, { recursive: true, force: true }));

  const baselineEvidence = {
    sharedComponents: {
      'shared-header-abcd1234': {
        componentKey: 'shared-header-abcd1234',
        sectionName: 'Site Header',
        landmark: 'header',
        signature: 'abcd1234ef56',
        routes: ['/', '/pricing', '/about'],
        selectorsByRoute: { '/': 'header', '/pricing': 'header', '/about': 'header' },
      },
    },
    routeScreens: {
      '/': { desktop: 'routes/home-desktop.png', mobile: 'routes/home-mobile.png' },
      '/pricing': { desktop: 'routes/pricing-desktop.png', mobile: 'routes/pricing-mobile.png' },
    },
  };

  const first = await groupFindingsAcrossRoutes({
    routePath: '/',
    rawFindings: [
      {
        section: 'Site Header',
        targetSelector: 'header',
        componentKey: 'shared-header-abcd1234',
        issue: 'Low contrast header nav.',
        impact: 'Hard to read.',
        evidence: 'Measured on /.',
        severity: 'high',
      },
    ],
    routeCapture: { path: '/', before: baselineEvidence.routeScreens['/'], sections: [] },
    baselineEvidence,
    existingFindings: [],
    artifactsDir,
  });

  const refOnlyPrior = first.findings.map((f) => ({ ...f, referenceOnly: true }));
  const inner = await groupFindingsAcrossRoutes({
    routePath: '/pricing',
    rawFindings: [
      {
        section: 'Site Header',
        targetSelector: 'header',
        componentKey: 'shared-header-abcd1234',
        issue: 'Low contrast header nav.',
        impact: 'Hard to read on pricing.',
        evidence: 'Measured on /pricing.',
        severity: 'high',
      },
    ],
    routeCapture: { path: '/pricing', before: baselineEvidence.routeScreens['/pricing'], sections: [] },
    baselineEvidence,
    existingFindings: refOnlyPrior,
    artifactsDir,
  });

  assert.equal(inner.findings.length, 1);
  assert.deepEqual(inner.findings[0].confirmedRoutes, ['/', '/pricing']);
  assert.equal(inner.findings[0].routeScreens['/'].desktop, 'routes/home-desktop.png');
  assert.equal(inner.findings[0].routeScreens['/pricing'].desktop, 'routes/pricing-desktop.png');
});
