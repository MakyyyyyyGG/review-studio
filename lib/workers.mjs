import fs from 'node:fs/promises';
import path from 'node:path';
import {
  captureRouteRegionScreenshots,
  captureSingleRoute,
  discoverAndCaptureSite,
  planLongPageSlices,
  recordPageMotionVideo,
  renderVariantPreviews,
  verifyImplementedFinding,
  withBrowser,
} from './worker-browser.mjs';
import { getRoleCodexConfig, runCodexExec } from './worker-codex.mjs';
import { implementViaStagedEdits } from './worker-edits.mjs';
import { groupFindingsAcrossRoutes } from './worker-grouping.mjs';
import { normalizeOptionReferences, resolveFindingReferences } from './worker-references.mjs';
import {
  ANALYZE_SCHEMA,
  BASELINE_SCHEMA,
  IMPLEMENT_SCHEMA,
  QA_SCHEMA,
  VARIANTS_SCHEMA,
  buildAnalyzePrompt,
  buildBaselinePrompt,
  buildImplementPrompt,
  buildQaPrompt,
  buildVariantsPrompt,
} from './worker-prompts.mjs';
import {
  assertCheckoutUnchanged,
  assertLoopbackUrl,
  diffCheckoutSnapshots,
  emitRunLog,
  fileExists,
  normalizeRoutePath,
  readJsonSafe,
  resolveWithinDir,
  routeToSlug,
  shortHash,
  slugify,
  snapshotCheckout,
  toPosixRel,
  withFileLock,
  writeJsonAtomic,
} from './worker-utils.mjs';

function resolveWorkingDir(ctx) {
  if (ctx?.checkout) return path.resolve(ctx.checkout);
  if (ctx?.artifactsDir) return path.resolve(ctx.artifactsDir);
  return process.cwd();
}

const SHARED_WORKER_OUTPUT_GUARDRAIL =
  '\n\nOutput discipline: The calling dashboard handles all work logs and run tracking. Structured output fields must contain only website findings and requested site data—never personal skill, tool, or filesystem narration.';

async function runRoleCodex(ctx, { role, prompt, schema, sandbox, images = [], validate = null }) {
  const { configuredModel, configuredEffort, timeoutMs } = getRoleCodexConfig(role, ctx);
  await emitRunLog(ctx, {
    role,
    model: `${configuredModel || 'codex-default'} (unverified)`,
    effort: `${configuredEffort || 'codex-default'} (unverified)`,
    status: 'running',
  });
  const guardedPrompt = `${prompt || ''}${SHARED_WORKER_OUTPUT_GUARDRAIL}`;
  try {
    const result = await runCodexExec({
      role,
      prompt: guardedPrompt,
      schema,
      cwd: resolveWorkingDir(ctx),
      sandbox,
      images,
      model: configuredModel,
      effort: configuredEffort,
      timeoutMs,
      signal: ctx?.signal || null,
      codexBin: ctx?.codexBin || null,
      validate,
      codexRunner: ctx?.codexRunner || null,
    });
    await emitRunLog(ctx, result.runRecord);
    return result;
  } catch (err) {
    await emitRunLog(
      ctx,
      err.runRecord || {
        role,
        model: `${configuredModel || 'codex-default'} (unverified)`,
        effort: `${configuredEffort || 'codex-default'} (unverified)`,
        status: 'error',
      }
    );
    throw err;
  }
}

export async function baseline(ctx) {
  assertLoopbackUrl(ctx?.localUrl, 'localUrl');
  if (!ctx?.artifactsDir) throw new Error('ctx.artifactsDir is required');
  await fs.mkdir(ctx.artifactsDir, { recursive: true });

  const beforeSnap = await snapshotCheckout(ctx.checkout);

  const crawl = await discoverAndCaptureSite({
    localUrl: ctx.localUrl,
    liveUrl: ctx.liveUrl || null,
    artifactsDir: ctx.artifactsDir,
    maxRoutes: ctx.maxRoutes || Number(process.env.REVIEW_STUDIO_MAX_ROUTES || 12),
  });

  const homeCapture = crawl.captures.find((c) => c.status === 'ok') || null;
  const images = [];
  if (homeCapture?.before?.desktop) {
    images.push(resolveWithinDir(ctx.artifactsDir, homeCapture.before.desktop));
  }
  if (homeCapture?.before?.mobile) {
    images.push(resolveWithinDir(ctx.artifactsDir, homeCapture.before.mobile));
  }
  const liveHome = crawl.parity?.routeDiffs?.find((r) => r.liveDesktop);
  if (liveHome?.liveDesktop) {
    images.push(resolveWithinDir(ctx.artifactsDir, liveHome.liveDesktop));
  }

  const prompt = await buildBaselinePrompt({
    brand: crawl.brand,
    routes: crawl.routes,
    crawlCoverage: crawl.crawlCoverage,
    parity: crawl.parity,
    sharedComponents: crawl.sharedComponents,
  });

  const codexRes = await runRoleCodex(ctx, {
    role: 'baseline',
    prompt,
    schema: BASELINE_SCHEMA,
    sandbox: 'read-only',
    images,
    validate: (data) => {
      if (!data || typeof data.brief !== 'string' || !data.brief.trim()) {
        throw new Error('Baseline Codex output missing brief');
      }
    },
  });

  await assertCheckoutUnchanged(ctx.checkout, beforeSnap, 'baseline');

  const cov = crawl.crawlCoverage || {};
  const capNote =
    cov.discoveredUnvisitedCount > 0 || cov.droppedByCapCount > 0
      ? `\n\nDiscovery & Batch Cap: Initial baseline captured ${cov.crawledCount} route(s) (maxRoutes=${cov.maxRoutes}). ${cov.discoveredUnvisitedCount} additional same-origin route(s) were labeled "discovered" for incremental audit (discovery cap=${cov.maxDiscoveredRoutes}${cov.droppedByCapCount > 0 ? `, ${cov.droppedByCapCount} omitted beyond cap` : ''}).`
      : '';
  const parityCoverageNote = crawl.parity?.coverageNote ? `\n\nLive Parity Coverage:\n${crawl.parity.coverageNote}` : '';
  const briefParts = [
    codexRes.data.brief.trim(),
    codexRes.data.paritySummary ? `\n\nParity Summary:\n${codexRes.data.paritySummary.trim()}` : '',
    parityCoverageNote,
    codexRes.data.crawlNotes ? `\n\nCrawl Coverage:\n${codexRes.data.crawlNotes.trim()}` : '',
    capNote,
  ].filter(Boolean);
  const fullBrief = briefParts.join('');

  const evidencePayload = {
    brief: fullBrief,
    brandSummary: codexRes.data.brandSummary,
    routes: crawl.routes,
    captures: crawl.captures,
    sharedComponents: crawl.sharedComponents,
    routeScreens: crawl.routeScreens,
    brand: crawl.brand,
    parity: crawl.parity,
    crawlCoverage: crawl.crawlCoverage,
    generatedAt: new Date().toISOString(),
  };

  const baselineAbs = resolveWithinDir(ctx.artifactsDir, 'evidence/baseline.json');
  const routeScreensAbs = resolveWithinDir(ctx.artifactsDir, 'evidence/route-screens.json');
  await writeJsonAtomic(baselineAbs, evidencePayload);
  await writeJsonAtomic(routeScreensAbs, crawl.routeScreens);

  return {
    brief: fullBrief,
    routes: crawl.routes,
    brandSummary: codexRes.data.brandSummary,
    parity: crawl.parity,
    sharedComponents: crawl.sharedComponents,
    routeScreens: crawl.routeScreens,
    crawlCoverage: crawl.crawlCoverage,
    evidencePath: toPosixRel(ctx.artifactsDir, baselineAbs),
  };
}

export function buildSliceRouteCapture(routeCapture, slice, plan = null) {
  const before = {
    ...(routeCapture?.before || {}),
    desktop: slice?.desktop || routeCapture?.before?.desktop || null,
    mobile: slice?.mobile || routeCapture?.before?.mobile || null,
  };
  const sliceMeta = {
    index: slice?.index ?? 0,
    total: slice?.total ?? plan?.slices?.length ?? 1,
    label: slice?.label || 'Full page',
    sectionStart: slice?.sectionStart ?? 0,
    sectionEnd: slice?.sectionEnd ?? (slice?.sections?.length || 0),
    totalSections: plan?.totalSections ?? (slice?.sections?.length || 0),
    yStart: slice?.yStart ?? 0,
    yEnd: slice?.yEnd ?? 0,
    desktop: before.desktop,
    mobile: before.mobile,
  };
  const next = {
    ...routeCapture,
    before,
    slice: sliceMeta,
  };
  if (routeCapture?.dom && typeof routeCapture.dom === 'object') {
    next.dom = {
      ...routeCapture.dom,
      sections: Array.isArray(slice?.sections) ? slice.sections : routeCapture.dom.sections,
    };
  }
  if (Array.isArray(routeCapture?.sections)) {
    next.sections = Array.isArray(slice?.sections) ? slice.sections : routeCapture.sections;
  }
  return next;
}

async function analyzeSingleRoute(ctx, routeInput, baselineEvidence, accumulatedFindings) {
  const routeObj = typeof routeInput === 'string' ? { path: routeInput, status: 'ok' } : routeInput;
  if (!routeObj || !routeObj.path) return [];
  if (routeObj.status === 'blocked') {
    return [];
  }

  const normPath = normalizeRoutePath(routeObj.path);
  const perRouteEvidenceAbs = resolveWithinDir(ctx.artifactsDir, `evidence/routes/${routeToSlug(normPath)}.json`);
  let routeCapture =
    (baselineEvidence?.captures || []).find((c) => normalizeRoutePath(c.path) === normPath) ||
    (await readJsonSafe(perRouteEvidenceAbs, null)) ||
    null;

  if (!routeCapture || routeCapture.status !== 'ok' || !routeCapture.before?.desktop) {
    routeCapture = await withBrowser((browser) =>
      captureSingleRoute(browser, {
        baseUrl: ctx.localUrl,
        routePath: normPath,
        artifactsDir: ctx.artifactsDir,
        relDir: 'routes',
        recordVideo: false,
      })
    );
    if (routeCapture && routeCapture.status === 'ok') {
      await writeJsonAtomic(perRouteEvidenceAbs, routeCapture);
      if (routeCapture.before) {
        const screensAbs = resolveWithinDir(ctx.artifactsDir, 'evidence/route-screens.json');
        await withFileLock(screensAbs, async () => {
          const existingScreens = (await readJsonSafe(screensAbs, null)) || {};
          existingScreens[normPath] = routeCapture.before;
          await writeJsonAtomic(screensAbs, existingScreens);
        });
      }
    }
  }

  if (!routeCapture || routeCapture.status !== 'ok') {
    return [];
  }

  const slicePlan = planLongPageSlices(routeCapture);
  let slices = slicePlan.slices;

  if (slicePlan.isLongPage) {
    const capturedSlices = await withBrowser((browser) =>
      captureRouteRegionScreenshots(browser, {
        baseUrl: ctx.localUrl,
        routePath: normPath,
        artifactsDir: ctx.artifactsDir,
        relDir: 'routes',
        slices,
      })
    ).catch(() => []);

    slices = slices.map((slice, idx) => {
      const cap = capturedSlices[idx];
      return {
        ...slice,
        desktop: cap?.desktop || routeCapture.before.desktop,
        mobile: cap?.mobile || routeCapture.before.mobile,
        desktopRegion: cap?.desktopRegion || null,
        mobileRegion: cap?.mobileRegion || null,
      };
    });

    routeCapture = {
      ...routeCapture,
      slices: slices.map((s) => ({
        index: s.index,
        total: s.total,
        label: s.label,
        sectionStart: s.sectionStart,
        sectionEnd: s.sectionEnd,
        yStart: s.yStart,
        yEnd: s.yEnd,
        desktop: s.desktop,
        mobile: s.mobile,
      })),
    };
    await writeJsonAtomic(perRouteEvidenceAbs, routeCapture);
  } else {
    slices = slices.map((slice) => ({
      ...slice,
      desktop: routeCapture.before.desktop,
      mobile: routeCapture.before.mobile,
    }));
  }

  const priorFindings = Array.isArray(accumulatedFindings) ? accumulatedFindings : [];
  let routeFindings = [];

  for (const slice of slices) {
    const sliceCapture = buildSliceRouteCapture(routeCapture, slice, slicePlan);
    const images = [sliceCapture.before.desktop, sliceCapture.before.mobile]
      .filter(Boolean)
      .map((relPath) => resolveWithinDir(ctx.artifactsDir, relPath));

    const contextFindings = mergeBatchFindingsById(priorFindings, routeFindings);
    const existingSharedFindings = contextFindings
      .filter((f) => !f.referenceOnly && f.componentKey && String(f.componentKey).startsWith('shared-'))
      .map((f) => ({
        componentKey: f.componentKey,
        section: f.section,
        issue: f.issue,
        routes: f.routes,
      }));

    let prompt = await buildAnalyzePrompt({
      routePath: normPath,
      brief: ctx.job?.brief || baselineEvidence?.brief || '',
      routeCapture: sliceCapture,
      sharedComponents: baselineEvidence?.sharedComponents || {},
      existingSharedFindings,
    });

    if (slicePlan.isLongPage) {
      prompt += `\n\n[Long-page batch ${slice.index + 1}/${slice.total}: ${slice.label}; sections ${slice.sectionStart + 1}-${slice.sectionEnd} of ${slicePlan.totalSections}; vertical region y=${slice.yStart}..${slice.yEnd}px. Audit only the sections in this batch using the attached region desktop/mobile screenshots.]`;
    }

    const codexRes = await runRoleCodex(ctx, {
      role: 'analyze',
      prompt,
      schema: ANALYZE_SCHEMA,
      sandbox: 'read-only',
      images,
      validate: (data) => {
        if (!data || !Array.isArray(data.findings)) {
          throw new Error('Analyze Codex output missing findings array');
        }
      },
    });

    const batchGrouped = await groupFindingsAcrossRoutes({
      routePath: normPath,
      rawFindings: codexRes.data.findings,
      routeCapture: sliceCapture,
      baselineEvidence,
      existingFindings: contextFindings,
      artifactsDir: ctx.artifactsDir,
    });
    const batchFindings = Array.isArray(batchGrouped?.findings) ? batchGrouped.findings : [];
    routeFindings = mergeBatchFindingsById(routeFindings, batchFindings);
    if (batchFindings.length > 0 && typeof ctx?.onFindings === 'function') {
      await ctx.onFindings(batchFindings);
    }
  }

  const motionPattern = /\b(motion|animat\w*|transition|parallax|marquee|hover|scroll|reveal|reduced-motion|keyframe|micro-?interaction)\b/i;
  const innerMotionFindings = routeFindings.filter(
    (f) =>
      normPath !== '/' &&
      !f.before?.video &&
      motionPattern.test(`${f.section} ${f.issue} ${f.impact}`)
  );
  if (innerMotionFindings.length > 0) {
    const fullRouteUrl = new URL(normPath, assertLoopbackUrl(ctx.localUrl, 'localUrl').origin).toString();
    await withBrowser(async (browser) => {
      for (const finding of innerMotionFindings.slice(0, 2)) {
        const vRel = `routes/${routeToSlug(normPath)}-${slugify(finding.id, 'motion', 24)}-before.webm`;
        const recorded = await recordPageMotionVideo(browser, {
          url: fullRouteUrl,
          artifactsDir: ctx.artifactsDir,
          destRel: vRel,
          targetSelector: finding.targetSelector || null,
          focusSelectors: finding.targetSelector ? [finding.targetSelector] : [],
        });
        if (recorded) {
          finding.before.video = vRel;
          if (finding.routeScreens?.[normPath]) {
            finding.routeScreens[normPath].video = vRel;
          }
        }
      }
    });
  }

  return routeFindings;
}

export function mergeBatchFindingsById(routeFindings = [], batchFindings = []) {
  const merged = Array.isArray(routeFindings) ? [...routeFindings] : [];
  const indexById = new Map();
  for (let i = 0; i < merged.length; i += 1) {
    const id = merged[i]?.id;
    if (id != null && id !== '') indexById.set(String(id), i);
  }
  for (const finding of Array.isArray(batchFindings) ? batchFindings : []) {
    if (!finding) continue;
    const key = finding.id != null && finding.id !== '' ? String(finding.id) : null;
    if (key && indexById.has(key)) {
      merged[indexById.get(key)] = finding;
    } else {
      if (key) indexById.set(key, merged.length);
      merged.push(finding);
    }
  }
  return merged;
}

export async function analyze(ctx, route = null) {
  assertLoopbackUrl(ctx?.localUrl, 'localUrl');
  if (!ctx?.artifactsDir) throw new Error('ctx.artifactsDir is required');
  await fs.mkdir(ctx.artifactsDir, { recursive: true });

  const beforeSnap = await snapshotCheckout(ctx.checkout);
  const baselineAbs = resolveWithinDir(ctx.artifactsDir, 'evidence/baseline.json');
  const baselineEvidence = await readJsonSafe(baselineAbs, null);

  const existing = Array.isArray(ctx.job?.findings) ? [...ctx.job.findings] : [];
  let targetRoutes;

  if (Array.isArray(route)) {
    targetRoutes = route;
  } else if (route) {
    targetRoutes = [route];
  } else {
    targetRoutes = (baselineEvidence?.routes || ctx.job?.routes || [{ path: '/', status: 'ok' }]).filter(
      (r) => r.status !== 'blocked'
    );
  }

  const emitted = [];
  for (const r of targetRoutes) {
    const routeFindings = await analyzeSingleRoute(ctx, r, baselineEvidence, [...existing, ...emitted]);
    emitted.push(...routeFindings);
  }

  await assertCheckoutUnchanged(ctx.checkout, beforeSnap, 'analyze');
  return emitted;
}

export async function variants(ctx, finding, opts = {}) {
  assertLoopbackUrl(ctx?.localUrl, 'localUrl');
  if (!ctx?.artifactsDir) throw new Error('ctx.artifactsDir is required');
  if (!finding || !finding.id) throw new Error('finding with id is required');

  const beforeSnap = await snapshotCheckout(ctx.checkout);
  const baselineEvidence = await readJsonSafe(resolveWithinDir(ctx.artifactsDir, 'evidence/baseline.json'), null);

  const primaryRoute = normalizeRoutePath((finding.routes && finding.routes[0]) || '/');
  const routeCapture =
    (baselineEvidence?.captures || []).find((c) => normalizeRoutePath(c.path) === primaryRoute) || null;

  const feedback = String(
    opts.feedback ?? ctx.feedback ?? finding.reviewerFeedback ?? finding.feedback ?? finding.qa ?? ''
  ).trim();
  const baseRevision = Number(opts.revision ?? ctx.revision ?? finding.revisions ?? 0);
  const hasPrevious = Array.isArray(finding.options) && finding.options.length > 0;
  const revTag = hasPrevious
    ? `rev-${Math.max(baseRevision, 1)}-${shortHash(`${Date.now()}-${feedback}`, 6)}`
    : `rev-${baseRevision}`;

  const briefText = ctx.job?.brief || baselineEvidence?.brief || '';
  const referencePack = await resolveFindingReferences({
    finding,
    brief: briefText,
    jobReferenceUrls: opts.referenceUrls ?? ctx.job?.referenceUrls ?? ctx.referenceUrls ?? [],
    artifactsDir: ctx.artifactsDir,
    jobId: ctx.job?.id || null,
    signal: ctx?.signal || null,
    transport: ctx?.referenceTransport || null,
    fetcher: ctx?.referenceFetcher || null,
    browserRunner: ctx?.referenceBrowser || null,
    timeoutMs: ctx?.referenceTimeoutMs,
  });

  const images = [];
  if (finding.before?.desktop) {
    images.push(resolveWithinDir(ctx.artifactsDir, finding.before.desktop));
  }
  if (finding.before?.mobile) {
    images.push(resolveWithinDir(ctx.artifactsDir, finding.before.mobile));
  }
  for (const refImgAbs of referencePack.images || []) {
    if (refImgAbs && (await fileExists(refImgAbs))) {
      images.push(refImgAbs);
    }
  }

  const prompt = await buildVariantsPrompt({
    finding,
    brief: briefText,
    routeCapture,
    feedback,
    revision: hasPrevious ? Math.max(baseRevision, 1) : baseRevision,
    previousOptions: finding.options || [],
    referenceManifest: referencePack.manifest || [],
    offlineHeuristics: referencePack.offlineHeuristics || '',
  });

  const codexRes = await runRoleCodex(ctx, {
    role: 'variants',
    prompt,
    schema: VARIANTS_SCHEMA,
    sandbox: 'read-only',
    images,
    validate: (data) => {
      if (!data || !Array.isArray(data.options) || data.options.length < 2) {
        throw new Error('Variants Codex output must contain 2 or 3 design options');
      }
    },
  });

  const usedIds = new Set();
  const normalizedVariants = codexRes.data.options.slice(0, 3).map((opt, idx) => {
    let optId = slugify(opt.id || opt.title || `option-${idx + 1}`, `option-${idx + 1}`, 32);
    if (usedIds.has(optId)) optId = `${optId}-${idx + 1}`;
    usedIds.add(optId);
    return {
      ...opt,
      id: optId,
      title: String(opt.title || `Option ${idx + 1}`).trim(),
      rationale: String(opt.rationale || '').trim(),
      targetSelector: String(opt.targetSelector || finding.targetSelector || '').trim(),
      replaceMode: opt.replaceMode || 'styleOnly',
      html: String(opt.html || ''),
      css: String(opt.css || ''),
      js: String(opt.js || ''),
      motionFocusSelectors: Array.isArray(opt.motionFocusSelectors) ? opt.motionFocusSelectors : [],
      implementationNotes: String(opt.implementationNotes || ''),
      references: normalizeOptionReferences(opt.references, referencePack.consulted || []),
    };
  });

  const sharedSelector = finding.componentKey
    ? baselineEvidence?.sharedComponents?.[finding.componentKey]?.selectorsByRoute?.[primaryRoute]
    : null;
  const fallbackSelectors = Array.from(
    new Set([finding.targetSelector, sharedSelector].filter(Boolean))
  );

  const relPrefix = `variants/${slugify(finding.id, 'finding', 48)}/${revTag}`;
  const rendered = await renderVariantPreviews({
    localUrl: ctx.localUrl,
    routePath: primaryRoute,
    variants: normalizedVariants,
    fallbackSelectors,
    artifactsDir: ctx.artifactsDir,
    relPrefix,
  });

  const usable = rendered.filter((item) => item.applied && item.errors.length === 0 && item.desktop && item.mobile);
  const failed = rendered.filter((item) => !item.applied || item.errors.length > 0 || !item.desktop || !item.mobile);
  if (usable.length < 2) {
    const failureSummary = failed
      .map((item) => `${item.variant.id}: ${item.errors.join('; ') || 'selector did not match target component'}`)
      .join(' | ');
    throw new Error(
      `Failed to render usable variant previews for ${finding.id} (${usable.length}/${rendered.length} succeeded): ${failureSummary}`
    );
  }

  const optionRecords = [];
  for (const item of usable) {
    const specRel = `${relPrefix}/${item.variant.id}-spec.json`;
    const specAbs = resolveWithinDir(ctx.artifactsDir, specRel);
    await writeJsonAtomic(specAbs, {
      findingId: finding.id,
      routePath: primaryRoute,
      revision: revTag,
      feedback,
      applied: item.applied,
      matchedSelector: item.matchedSelector,
      renderErrors: item.errors,
      option: item.variant,
    });

    optionRecords.push({
      id: item.variant.id,
      title: item.variant.title,
      rationale: item.variant.rationale,
      desktop: item.desktop,
      mobile: item.mobile,
      ...(item.video ? { video: item.video } : {}),
      references: item.variant.references || [],
      specPath: toPosixRel(ctx.artifactsDir, specAbs),
    });
  }

  await assertCheckoutUnchanged(ctx.checkout, beforeSnap, 'variants');
  return optionRecords;
}

export async function implement(ctx, finding, option) {
  if (!ctx?.checkout || !(await fileExists(ctx.checkout))) {
    throw new Error('ctx.checkout directory is required for implement');
  }
  if (!finding || !option) {
    throw new Error('finding and option are required for implement');
  }

  const baselineEvidence = ctx.artifactsDir
    ? await readJsonSafe(resolveWithinDir(ctx.artifactsDir, 'evidence/baseline.json'), null)
    : null;

  let optionSpec = null;
  if (option.specPath && ctx.artifactsDir) {
    const loaded = await readJsonSafe(resolveWithinDir(ctx.artifactsDir, option.specPath), null);
    optionSpec = loaded?.option || loaded || null;
  }

  const images = [];
  if (ctx.artifactsDir) {
    for (const rel of [option.desktop, option.mobile, finding.before?.desktop, finding.before?.mobile]) {
      if (rel) {
        const abs = resolveWithinDir(ctx.artifactsDir, rel);
        if (await fileExists(abs)) images.push(abs);
      }
    }
  }

  return implementViaStagedEdits({
    ctx,
    finding,
    option,
    baselineEvidence,
    optionSpec,
    images,
    runRoleCodex,
  });
}

export async function qa(ctx, finding, option) {
  assertLoopbackUrl(ctx?.localUrl, 'localUrl');
  if (!ctx?.artifactsDir) throw new Error('ctx.artifactsDir is required');
  if (!finding || !option) throw new Error('finding and option are required for qa');

  const beforeSnap = await snapshotCheckout(ctx.checkout);
  const baselineEvidence = await readJsonSafe(resolveWithinDir(ctx.artifactsDir, 'evidence/baseline.json'), null);
  const rev = Number(finding.revisions || 0);

  const sharedInfo = finding.componentKey ? baselineEvidence?.sharedComponents?.[finding.componentKey] : null;
  const baselineCaptures = [...(baselineEvidence?.captures || [])];
  const knownBaselinePaths = new Set(baselineCaptures.map((c) => normalizeRoutePath(c.path)));
  for (const r of finding.routes || ['/']) {
    const normR = normalizeRoutePath(r);
    if (knownBaselinePaths.has(normR)) continue;
    const perRouteCap = await readJsonSafe(
      resolveWithinDir(ctx.artifactsDir, `evidence/routes/${routeToSlug(normR)}.json`),
      null
    );
    if (perRouteCap) {
      baselineCaptures.push(perRouteCap);
      knownBaselinePaths.add(normR);
    }
  }
  const qaEvidence = await verifyImplementedFinding({
    localUrl: ctx.localUrl,
    finding,
    option,
    artifactsDir: ctx.artifactsDir,
    rev,
    selectorsByRoute: sharedInfo?.selectorsByRoute || {},
    baselineCaptures,
  });

  const images = [];
  const addImage = async (rel) => {
    if (!rel) return;
    const abs = resolveWithinDir(ctx.artifactsDir, rel);
    if (await fileExists(abs)) images.push(abs);
  };

  await addImage(option.desktop);
  await addImage(option.mobile);
  const primaryReport = qaEvidence.routeReports[0];
  if (primaryReport) {
    await addImage(primaryReport.desktop);
    await addImage(primaryReport.mobile);
  }
  const secondaryReport = qaEvidence.routeReports[1];
  if (secondaryReport?.desktop) {
    await addImage(secondaryReport.desktop);
  }
  await addImage(finding.before?.desktop);
  await addImage(finding.before?.mobile);

  const excludedSiblings = Array.isArray(ctx.job?.findings)
    ? ctx.job.findings
        .filter(
          (f) =>
            f &&
            f.id !== finding.id &&
            (f.decision === 'keep' ||
              f.status === 'kept' ||
              f.status === 'rejected' ||
              f.status === 'skipped' ||
              f.selectedOptionId === 'keep' ||
              f.keepCurrent === true)
        )
        .slice(0, 12)
        .map((f) => ({
          id: f.id,
          section: f.section || '',
          issue: String(f.issue || '').slice(0, 180),
          targetSelector: f.targetSelector || '',
          decision: f.decision || f.status || 'keep',
        }))
    : [];

  const specPayload = option?.specPath
    ? await readJsonSafe(resolveWithinDir(ctx.artifactsDir, option.specPath), null)
    : null;
  const prompt = buildQaPrompt({
    finding,
    option,
    optionSpec: specPayload?.option || option?.spec || option,
    excludedSiblings,
    qaEvidence,
    brief: ctx.job?.brief || baselineEvidence?.brief || '',
  });

  const codexRes = await runRoleCodex(ctx, {
    role: 'qa',
    prompt,
    schema: QA_SCHEMA,
    sandbox: 'read-only',
    images,
    validate: (data) => {
      if (!data || typeof data.pass !== 'boolean' || typeof data.feedback !== 'string') {
        throw new Error('QA Codex output must include boolean pass and string feedback');
      }
    },
  });

  await assertCheckoutUnchanged(ctx.checkout, beforeSnap, 'qa');

  const hardFailures = qaEvidence.hardFailures || [];
  const finalPass = Boolean(codexRes.data.pass) && hardFailures.length === 0;
  const feedbackParts = [];
  if (hardFailures.length > 0) {
    feedbackParts.push(`Runtime verification failures: ${hardFailures.join(' ')}`);
  }
  if (codexRes.data.feedback.trim()) {
    feedbackParts.push(codexRes.data.feedback.trim());
  }
  if (qaEvidence.warnings.length > 0 && !finalPass) {
    feedbackParts.push(`Additional warnings: ${qaEvidence.warnings.join(' ')}`);
  }

  const finalFeedback = feedbackParts.join(' ').trim() || (finalPass ? 'Passed visual and runtime QA.' : 'QA failed.');

  const qaReportAbs = resolveWithinDir(
    ctx.artifactsDir,
    `qa/${slugify(finding.id, 'finding', 48)}/rev-${rev}/report.json`
  );
  await writeJsonAtomic(qaReportAbs, {
    findingId: finding.id,
    optionId: option.id,
    pass: finalPass,
    feedback: finalFeedback,
    codexVerdict: codexRes.data,
    qaEvidence,
  });

  return {
    pass: finalPass,
    feedback: finalFeedback,
  };
}
