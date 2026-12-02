import path from 'node:path';
import {
  normalizeRoutePath,
  readJsonSafe,
  resolveWithinDir,
  shortHash,
  slugify,
  withFileLock,
  writeJsonAtomic,
} from './worker-utils.mjs';

function tokenizeIssue(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]+/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2)
  );
}

function jaccardSimilarity(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function resolveComponentIdentity(rawFinding, routePath, routeCapture, sharedComponents = {}) {
  const normRoute = normalizeRoutePath(routePath);
  const explicitKey = String(rawFinding.componentKey || '').trim();
  if (explicitKey && sharedComponents[explicitKey]) {
    return {
      isShared: true,
      componentKey: explicitKey,
      sharedInfo: sharedComponents[explicitKey],
    };
  }

  // Match by selector or section signature against detected shared components
  const matchingSection =
    (routeCapture?.sections || []).find((s) => s.selector === rawFinding.targetSelector) ||
    (routeCapture?.sections || []).find(
      (s) => s.sectionName.toLowerCase() === String(rawFinding.section || '').toLowerCase()
    );

  if (matchingSection) {
    for (const sc of Object.values(sharedComponents)) {
      if (
        sc.signature === matchingSection.signature ||
        (sc.selectorsByRoute?.[normRoute] && sc.selectorsByRoute[normRoute] === matchingSection.selector)
      ) {
        return {
          isShared: true,
          componentKey: sc.componentKey,
          sharedInfo: sc,
        };
      }
    }
  }

  // Fallback landmark matching for header/footer when selector matches a known shared landmark
  const lowerSection = String(rawFinding.section || '').toLowerCase();
  for (const sc of Object.values(sharedComponents)) {
    if (!sc.routes.includes(normRoute)) continue;
    if (
      (sc.landmark === 'header' && /\b(header|navbar|nav bar|top nav|navigation)\b/.test(lowerSection)) ||
      (sc.landmark === 'footer' && /\bfooter\b/.test(lowerSection))
    ) {
      return {
        isShared: true,
        componentKey: sc.componentKey,
        sharedInfo: sc,
      };
    }
  }

  return {
    isShared: false,
    componentKey: `route:${normRoute}::${slugify(rawFinding.section || rawFinding.targetSelector || 'section')}`,
    sharedInfo: null,
  };
}

function isSameSharedIssue(existingFinding, candidate) {
  if (!existingFinding || !candidate) return false;
  if (existingFinding.componentKey !== candidate.componentKey) return false;
  const sim = jaccardSimilarity(
    tokenizeIssue(`${existingFinding.section} ${existingFinding.issue}`),
    tokenizeIssue(`${candidate.section} ${candidate.issue}`)
  );
  if (sim >= 0.4) return true;
  return existingFinding.section.toLowerCase() === candidate.section.toLowerCase();
}

export async function groupFindingsAcrossRoutes({
  routePath,
  rawFindings = [],
  routeCapture,
  baselineEvidence = null,
  existingFindings = [],
  artifactsDir,
}) {
  const normRoute = normalizeRoutePath(routePath);
  const sharedComponents = baselineEvidence?.sharedComponents || {};
  const allRouteScreens = { ...(baselineEvidence?.routeScreens || {}) };
  if (routeCapture?.before) {
    allRouteScreens[normRoute] = routeCapture.before;
  }

  const ledgerAbs = resolveWithinDir(artifactsDir, 'evidence/dedup-detections.json');
  const screensAbs = resolveWithinDir(artifactsDir, 'evidence/route-screens.json');

  return withFileLock(ledgerAbs, async () => {
    const ledger = (await readJsonSafe(ledgerAbs, null)) || {
      detections: [],
      groupedByKey: {},
    };
    const existingScreens = (await readJsonSafe(screensAbs, null)) || {};
    const mergedScreens = { ...existingScreens, ...allRouteScreens };
    await writeJsonAtomic(screensAbs, mergedScreens);
    Object.assign(allRouteScreens, mergedScreens);

    const newlyCreated = [];
  const priorList = Array.isArray(existingFindings) ? existingFindings : [];

  for (const raw of rawFindings) {
    if (!raw || !raw.issue || !raw.section) continue;
    const identity = resolveComponentIdentity(raw, normRoute, routeCapture, sharedComponents);

    const rawDetection = {
      route: normRoute,
      componentKey: identity.componentKey,
      isShared: identity.isShared,
      section: String(raw.section).trim(),
      targetSelector: String(raw.targetSelector || '').trim(),
      issue: String(raw.issue).trim(),
      impact: String(raw.impact || '').trim(),
      evidence: String(raw.evidence || '').trim(),
      severity: raw.severity || 'medium',
      before: routeCapture?.before || allRouteScreens[normRoute] || null,
      detectedAt: new Date().toISOString(),
    };
    ledger.detections.push(rawDetection);

    const candidateSummary = {
      componentKey: identity.componentKey,
      section: rawDetection.section,
      issue: rawDetection.issue,
    };

    // Check active (non-referenceOnly) live job findings or newly created findings for shared-component dedup
    let matchedExisting = null;
    let persistedGroup = null;
    if (identity.isShared) {
      matchedExisting =
        priorList.find((f) => !f.referenceOnly && isSameSharedIssue(f, candidateSummary)) ||
        newlyCreated.find((f) => isSameSharedIssue(f, candidateSummary)) ||
        null;

      if (!matchedExisting && ledger.groupedByKey[identity.componentKey]) {
        persistedGroup =
          ledger.groupedByKey[identity.componentKey].find((g) => isSameSharedIssue(g, candidateSummary)) || null;
      }
    }

    if (matchedExisting) {
      if (!Array.isArray(matchedExisting.routes)) matchedExisting.routes = [];
      if (!matchedExisting.routes.includes(normRoute)) {
        matchedExisting.routes.push(normRoute);
      }
      if (!Array.isArray(matchedExisting.confirmedRoutes)) {
        matchedExisting.confirmedRoutes = Array.from(
          new Set((matchedExisting.detections || []).map((d) => d.route).filter(Boolean))
        );
      }
      if (!matchedExisting.confirmedRoutes.includes(normRoute)) {
        matchedExisting.confirmedRoutes.push(normRoute);
      }
      if (!matchedExisting.routeScreens) matchedExisting.routeScreens = {};
      if (routeCapture?.before) {
        matchedExisting.routeScreens[normRoute] = routeCapture.before;
      }
      if (!Array.isArray(matchedExisting.detections)) matchedExisting.detections = [];
      matchedExisting.detections.push(rawDetection);
      continue;
    }

    const routes = identity.isShared
      ? Array.from(new Set([normRoute, ...(persistedGroup?.routes || []), ...(identity.sharedInfo?.routes || [])]))
      : [normRoute];

    const routeScreens = { ...(persistedGroup?.routeScreens || {}) };
    for (const r of routes) {
      if (allRouteScreens[r]) {
        routeScreens[r] = allRouteScreens[r];
      }
    }
    if (routeCapture?.before) {
      routeScreens[normRoute] = routeCapture.before;
    }

    const priorDetections = Array.isArray(persistedGroup?.detections) ? persistedGroup.detections : [];
    const combinedDetections = [...priorDetections, rawDetection];
    const confirmedRoutes = Array.from(new Set(combinedDetections.map((d) => d.route).filter(Boolean)));

    const primaryBefore = routeCapture?.before || allRouteScreens[routes[0]] || { desktop: '', mobile: '' };
    const findingId =
      persistedGroup?.id ||
      `f-${slugify(rawDetection.section, 'finding', 24)}-${shortHash(
        `${identity.componentKey}|${rawDetection.issue}`,
        8
      )}`;

    const finding = {
      id: findingId,
      section: rawDetection.section,
      issue: rawDetection.issue,
      impact: rawDetection.impact,
      routes,
      confirmedRoutes,
      status: 'pending',
      before: {
        desktop: primaryBefore.desktop,
        mobile: primaryBefore.mobile,
        ...(primaryBefore.video ? { video: primaryBefore.video } : {}),
      },
      options: [],
      componentKey: identity.componentKey,
      targetSelector:
        rawDetection.targetSelector || identity.sharedInfo?.selectorsByRoute?.[normRoute] || '',
      routeScreens,
      detections: combinedDetections,
    };

    newlyCreated.push(finding);

    if (identity.isShared) {
      if (!ledger.groupedByKey[identity.componentKey]) {
        ledger.groupedByKey[identity.componentKey] = [];
      }
      if (persistedGroup) {
        persistedGroup.routes = [...finding.routes];
        persistedGroup.confirmedRoutes = [...finding.confirmedRoutes];
        persistedGroup.routeScreens = { ...finding.routeScreens };
        persistedGroup.detections = [...finding.detections];
      } else {
        ledger.groupedByKey[identity.componentKey].push({
          id: finding.id,
          componentKey: finding.componentKey,
          section: finding.section,
          issue: finding.issue,
          routes: [...finding.routes],
          confirmedRoutes: [...finding.confirmedRoutes],
          routeScreens: { ...finding.routeScreens },
          detections: [rawDetection],
        });
      }
    }
  }

    await writeJsonAtomic(ledgerAbs, ledger);

    return {
      findings: newlyCreated,
      ledgerPath: path.posix.join('evidence', 'dedup-detections.json'),
      routeScreensPath: path.posix.join('evidence', 'route-screens.json'),
    };
  });
}
