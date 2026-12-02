import { loadInstalledSkillGuidance } from './worker-utils.mjs';

export const TASTE_CRITIQUE_RUBRIC = `
TASTE & CRAFT CRITIQUE RUBRIC (apply rigorously):
1. Visual Hierarchy & Focal Point: Clear above-the-fold value proposition, unmistakable primary vs secondary CTA separation, disciplined typographic scale and line lengths.
2. Brand Cohesion & Surface Craft: Intentional color relationships derived from the homepage brand, strong WCAG contrast (>=4.5:1 body, >=3:1 large text/UI), clean borders/elevation without generic cluttered "AI-slop" card spam or gratuitous gradients.
3. Layout, Rhythm & Responsive Reflow: Consistent spacing rhythm, crisp alignment, zero horizontal overflow or awkward wraps at 1440px desktop and 390px mobile.
4. Content & Asset Integrity: Zero broken images, missing fonts, clipped labels, or dead controls; scannable section pacing.
5. Interaction, Motion & Accessibility: Tasteful purposeful motion honoring prefers-reduced-motion, visible keyboard focus indicators, semantic landmarks, and reliable labeled forms/CTAs.
`.trim();

export const BASELINE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['brief', 'brandSummary', 'paritySummary', 'crawlNotes'],
  properties: {
    brief: { type: 'string' },
    brandSummary: {
      type: 'object',
      additionalProperties: false,
      required: ['tone', 'primaryColors', 'typography', 'ctaHierarchy', 'spacingRhythm', 'motionLanguage'],
      properties: {
        tone: { type: 'string' },
        primaryColors: { type: 'array', items: { type: 'string' } },
        typography: { type: 'string' },
        ctaHierarchy: { type: 'string' },
        spacingRhythm: { type: 'string' },
        motionLanguage: { type: 'string' },
      },
    },
    paritySummary: { type: 'string' },
    crawlNotes: { type: 'string' },
  },
};

export const ANALYZE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['findings'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'section',
          'targetSelector',
          'componentKey',
          'issue',
          'impact',
          'evidence',
          'severity',
          'rubricDimensions',
        ],
        properties: {
          section: { type: 'string' },
          targetSelector: { type: 'string' },
          componentKey: { type: 'string' },
          issue: { type: 'string' },
          impact: { type: 'string' },
          evidence: { type: 'string' },
          severity: { type: 'string', enum: ['high', 'medium', 'low'] },
          rubricDimensions: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
};

export const VARIANTS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['options'],
  properties: {
    options: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'id',
          'title',
          'rationale',
          'targetSelector',
          'replaceMode',
          'html',
          'css',
          'js',
          'motionFocusSelectors',
          'implementationNotes',
          'references',
        ],
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          rationale: { type: 'string' },
          targetSelector: { type: 'string' },
          replaceMode: { type: 'string', enum: ['outerHTML', 'innerHTML', 'styleOnly'] },
          html: { type: 'string' },
          css: { type: 'string' },
          js: { type: 'string' },
          motionFocusSelectors: { type: 'array', items: { type: 'string' } },
          implementationNotes: { type: 'string' },
          references: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['title', 'url', 'source', 'insight'],
              properties: {
                title: { type: 'string' },
                url: { type: 'string' },
                source: { type: 'string' },
                insight: { type: 'string' },
              },
            },
          },
        },
      },
    },
  },
};

export const IMPLEMENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'changedFiles', 'verificationNotes'],
  properties: {
    summary: { type: 'string' },
    changedFiles: { type: 'array', items: { type: 'string' } },
    verificationNotes: { type: 'string' },
  },
};

export const QA_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['pass', 'feedback', 'visualMatchScore', 'failedChecks'],
  properties: {
    pass: { type: 'boolean' },
    feedback: { type: 'string' },
    visualMatchScore: { type: 'number' },
    failedChecks: { type: 'array', items: { type: 'string' } },
  },
};

export async function buildBaselinePrompt({ brand, routes, crawlCoverage, parity, sharedComponents }) {
  const skills = await loadInstalledSkillGuidance();
  return [
    'You are the Lead Design Systems & Frontend Baseline Auditor for Review Studio.',
    'MODE: READ-ONLY. Do not modify any files in the repository.',
    '',
    'Inspect the attached homepage desktop/mobile screenshots (and live screenshot if attached) alongside the Playwright telemetry below.',
    'Produce a concise, actionable homepage-derived design brief covering:',
    '- Brand visual identity, palette, and typography',
    '- CTA hierarchy and conversion clarity',
    '- Spacing rhythm, layout grid, and motion language',
    '- Live vs local parity issues (missing assets, font mismatches, layout shifts) if liveUrl was compared',
    '- Crawl coverage summary including any blocked, error, or limit-skipped routes',
    '',
    TASTE_CRITIQUE_RUBRIC,
    skills.excerpt ? `\nLOCAL SKILL GUIDANCE:\n${skills.excerpt}` : '',
    '',
    'DISCOVERED ROUTES & COVERAGE:',
    JSON.stringify({ crawlCoverage, routes }, null, 2),
    '',
    'HOMEPAGE TELEMETRY:',
    JSON.stringify(brand, null, 2),
    '',
    'SHARED COMPONENTS DETECTED ACROSS ROUTES:',
    JSON.stringify(Object.values(sharedComponents || {}), null, 2),
    '',
    'LIVE VS LOCAL PARITY DATA:',
    JSON.stringify(parity, null, 2),
    '',
    'Return strictly valid JSON matching the required schema.',
  ]
    .filter(Boolean)
    .join('\n');
}

export async function buildAnalyzePrompt({
  routePath,
  brief,
  routeCapture,
  sharedComponents,
  existingSharedFindings = [],
}) {
  const skills = await loadInstalledSkillGuidance();
  const compactSections = (routeCapture.sections || []).map((s) => ({
    sectionName: s.sectionName,
    landmark: s.landmark,
    selector: s.selector,
    signature: s.signature,
    headingText: s.headingText,
    rect: s.rect,
    interactiveCount: s.interactiveCount,
    textSnippet: s.textSnippet.slice(0, 180),
  }));

  const routeSharedComponents = Object.values(sharedComponents || {})
    .filter((sc) => sc.routes.includes(routePath))
    .map((sc) => ({
      componentKey: sc.componentKey,
      sectionName: sc.sectionName,
      landmark: sc.landmark,
      selectorOnThisRoute: sc.selectorsByRoute[routePath],
      routes: sc.routes,
    }));

  return [
    'You are a Principal Product Designer & Frontend UX Auditor for Review Studio.',
    'MODE: READ-ONLY. Do not edit any files in the repository.',
    '',
    `TARGET ROUTE: ${routePath}`,
    'Inspect the attached desktop (1440px) and mobile (390px) screenshots plus the DOM/runtime evidence below.',
    'Identify 0 to 4 highest-impact, concrete, evidence-backed design/UX/accessibility findings on this route. Return an empty findings array [] if no clear, evidence-backed issues remain.',
    '',
    'RULES:',
    '- Every finding MUST cite concrete visual or runtime evidence from the screenshots or telemetry (never invent issues).',
    '- If an issue belongs to one of the listed SHARED COMPONENTS, set `componentKey` to that exact `componentKey`. Otherwise set `componentKey` to an empty string "".',
    '- Set `targetSelector` to the exact CSS selector from the sections list below.',
    '- Do NOT repeat shared-component findings already recorded on earlier routes unless this route exhibits a genuinely distinct new issue.',
    '- When `motionEvidence.reduced.persistentCount > 0` (active or infinite animations persist under prefers-reduced-motion: reduce), prioritize reporting the unresolved reduced-motion defect with the concrete measured selector/region and duration.',
    '- Base every finding strictly on observed screenshot or runtime data; do not infer AI authorship or claim timing stutter/jank without concrete measured evidence.',
    '- Prioritize meaningful taste, hierarchy, layout, contrast, responsiveness, CTA clarity, and interaction craft improvements.',
    '',
    TASTE_CRITIQUE_RUBRIC,
    skills.excerpt ? `\nLOCAL SKILL GUIDANCE:\n${skills.excerpt}` : '',
    '',
    'HOMEPAGE BRAND BRIEF:',
    brief || '(No brief yet)',
    '',
    'SHARED COMPONENTS PRESENT ON THIS ROUTE:',
    JSON.stringify(routeSharedComponents, null, 2),
    '',
    'SHARED FINDINGS ALREADY LOGGED ON EARLIER ROUTES:',
    JSON.stringify(existingSharedFindings, null, 2),
    '',
    'ROUTE RUNTIME EVIDENCE:',
    JSON.stringify(
      {
        title: routeCapture.desktop?.title,
        desktopOverflowX: routeCapture.desktop?.overflowX,
        mobileOverflowX: routeCapture.mobile?.overflowX,
        consoleErrors: routeCapture.consoleErrors,
        pageErrors: routeCapture.pageErrors,
        failedRequests: routeCapture.failedRequests.slice(0, 10),
        brokenImages: (routeCapture.desktop?.images || []).filter((i) => i.broken),
        loadedFonts: routeCapture.desktop?.loadedFonts,
        typography: routeCapture.desktop?.typography,
        motionEvidence: routeCapture.desktop?.motionEvidence || null,
        forms: routeCapture.desktop?.forms,
        sections: compactSections,
      },
      null,
      2
    ),
    '',
    'Return strictly valid JSON matching the required schema.',
  ]
    .filter(Boolean)
    .join('\n');
}

export async function buildVariantsPrompt({
  finding,
  brief,
  routeCapture,
  feedback = '',
  revision = 0,
  previousOptions = [],
  referenceManifest = [],
  offlineHeuristics = '',
}) {
  const skills = await loadInstalledSkillGuidance();
  const targetSection =
    (routeCapture?.sections || []).find((s) => s.selector === finding.targetSelector) ||
    (routeCapture?.sections || []).find((s) =>
      s.sectionName.toLowerCase().includes(String(finding.section || '').toLowerCase())
    ) ||
    (routeCapture?.sections || [])[0] ||
    null;

  return [
    'You are a Principal Design Director & Creative Frontend Engineer for Review Studio.',
    'MODE: READ-ONLY. Inspect the repository if helpful for design tokens/assets, but DO NOT write or modify any repository files.',
    '',
    'Create 3 distinct, high-craft design variations (minimum 2, maximum 3) solving the finding below.',
    'Each variation will be injected directly into the LIVE running local page via Playwright to render desktop (1440px), mobile (390px), and a playable motion preview.',
    '',
    'CRITICAL VARIANT REQUIREMENTS:',
    '- Preserve the brand identity, real copy, real links, and real asset URLs from the current page (no lorem ipsum, no broken placeholder images).',
    '- Make the 3 options meaningfully distinct in layout, hierarchy, visual craft, or interaction polish — not minor color swaps.',
    '- `targetSelector` must accurately match the DOM element on the page.',
    '- `replaceMode`: use `"outerHTML"` or `"innerHTML"` when restructuring markup, or `"styleOnly"` when pure CSS suffices.',
    '- `css` MUST be cleanly scoped to the target element/classes, responsive for 390px mobile (`@media (max-width: 768px)`), include visible `:focus-visible` keyboard styles, and honor `@media (prefers-reduced-motion: reduce)`.',
    '- `js` is optional (use empty string `""` if CSS handles hover/motion cleanly); if provided, keep it short, safe, and scoped to `root`.',
    '- `motionFocusSelectors`: list 1-2 CSS selectors inside the redesigned section for the motion preview to hover/focus.',
    '- `implementationNotes`: concise guidance on how to apply this exact design cleanly in the client repository source code.',
    ...(Array.isArray(referenceManifest) && referenceManifest.length > 0
      ? [
          '- `references`: attach 1-2 entries citing ONLY live-consulted references listed in VISUAL INSPIRATION REFERENCES below (using their exact `title`, `url`, and `source`). Each `insight` MUST explain a SPECIFIC layout relationship observed in the attached preview image (e.g. grid proportion, typographic scale contrast, sticky header rhythm, hairline framing, CTA separation) and how you adapted it to the client brand brief. NEVER cite unvisited or failed URLs.',
        ]
      : ['- `references`: return an empty array `[]` (live-only citations; do not cite any external URL when no live references were retrieved).']),
    '',
    TASTE_CRITIQUE_RUBRIC,
    skills.excerpt ? `\nLOCAL SKILL GUIDANCE:\n${skills.excerpt}` : '',
    '',
    'HOMEPAGE BRAND BRIEF:',
    brief || '(None)',
    '',
    'FINDING TO SOLVE:',
    JSON.stringify(
      {
        id: finding.id,
        section: finding.section,
        issue: finding.issue,
        impact: finding.impact,
        routes: finding.routes,
        targetSelector: finding.targetSelector || targetSection?.selector || '',
      },
      null,
      2
    ),
    '',
    'CURRENT TARGET SECTION DOM SNAPSHOT:',
    JSON.stringify(
      targetSection
        ? {
            selector: targetSection.selector,
            sectionName: targetSection.sectionName,
            htmlSnippet: targetSection.htmlSnippet,
            rect: targetSection.rect,
          }
        : { note: 'Inspect attached before screenshots and repository source.' },
      null,
      2
    ),
    Array.isArray(referenceManifest) && referenceManifest.length > 0
      ? [
          '',
          'VISUAL INSPIRATION REFERENCES (attached images after the before desktop/mobile screenshots are real live previews for references with `attachedImageIndex`):',
          JSON.stringify(referenceManifest, null, 2),
        ].join('\n')
      : offlineHeuristics
        ? ['', 'OPTIONAL NON-ATTRIBUTED DESIGN HEURISTICS (no live external references retrieved):', offlineHeuristics].join('\n')
        : '',
    revision > 0 || feedback
      ? [
          '',
          `REGENERATION CONTEXT (Revision ${revision}):`,
          feedback ? `Reviewer feedback (MUST directly address this): ${feedback}` : 'Generate genuinely fresh alternative directions.',
          previousOptions.length > 0
            ? `Previous options to improve upon / avoid repeating:\n${JSON.stringify(
                previousOptions.map((o) => ({ id: o.id, title: o.title, rationale: o.rationale })),
                null,
                2
              )}`
            : '',
        ].join('\n')
      : '',
    '',
    'Return strictly valid JSON matching the required schema.',
  ]
    .filter(Boolean)
    .join('\n');
}

export function buildImplementPrompt({ finding, option, optionSpec, brief, qaFeedback = '' }) {
  return [
    'You are a Senior Frontend Engineer implementing an approved design in the client repository.',
    'MODE: WORKSPACE-WRITE. Apply ONLY the selected approved design cleanly inside this repository.',
    '',
    'STRICT ENGINEERING RULES:',
    '- Reproduce the selected design option faithfully (match the attached approved desktop & mobile design screenshots and spec below).',
    '- If `finding.routes` spans multiple routes (shared component like header, nav, footer, or shared section), update the shared source component/template/stylesheet so ALL listed routes inherit the improvement consistently.',
    '- Scope strictly to the approved finding target section/component. Do NOT modify or fix unrelated preexisting page issues outside the approved scope.',
    '- Keep edits surgical and minimal. Do not refactor unrelated files, do not add hardcoded secrets, and do not remove existing functionality.',
    '- Preserve real original copy, real links/hrefs, existing assets, form behavior, semantic HTML, visible `:focus-visible` keyboard indicators, and `@media (prefers-reduced-motion: reduce)` handling.',
    '- Verify your modified section/component renders cleanly at 1440px desktop and 390px mobile without introducing any new horizontal overflow, broken images, or runtime errors.',
    '',
    'HOMEPAGE BRAND BRIEF:',
    brief || '(None)',
    '',
    'APPROVED FINDING:',
    JSON.stringify(
      {
        id: finding.id,
        section: finding.section,
        issue: finding.issue,
        impact: finding.impact,
        routes: finding.routes,
        targetSelector: finding.targetSelector || optionSpec?.targetSelector || '',
      },
      null,
      2
    ),
    '',
    'SELECTED APPROVED DESIGN OPTION:',
    JSON.stringify(
      {
        id: option.id,
        title: option.title,
        rationale: option.rationale,
        targetSelector: optionSpec?.targetSelector || '',
        replaceMode: optionSpec?.replaceMode || '',
        html: optionSpec?.html || '',
        css: optionSpec?.css || '',
        js: optionSpec?.js || '',
        implementationNotes: optionSpec?.implementationNotes || '',
      },
      null,
      2
    ),
    qaFeedback
      ? `\nPREVIOUS QA FEEDBACK TO FIX IN THIS REVISION:\n${qaFeedback}`
      : '',
    '',
    'After editing the repository source files, return strictly valid JSON matching the required schema.',
  ]
    .filter(Boolean)
    .join('\n');
}

export function buildQaPrompt({ finding, option, optionSpec = null, excludedSiblings = [], qaEvidence, brief }) {
  const spec = optionSpec || option?.spec || option || {};
  const targetSelector = finding?.targetSelector || spec?.targetSelector || '';
  const boundedExcluded = (Array.isArray(excludedSiblings) ? excludedSiblings : [])
    .filter((item) => item && item.id !== finding?.id)
    .slice(0, 12)
    .map((item) => ({
      id: item.id || '',
      section: item.section || '',
      issue: String(item.issue || '').slice(0, 180),
      targetSelector: item.targetSelector || '',
      decision: item.decision || item.status || 'keep',
    }));

  return [
    'You are an Independent Design & Frontend QA Verifier for Review Studio.',
    'MODE: READ-ONLY. Do not edit any files.',
    '',
    'Compare the attached screenshots carefully:',
    '1. Approved design option screenshots (desktop + mobile)',
    '2. Post-implementation LIVE-SERVED screenshots (desktop + mobile, plus secondary route if shared component)',
    '3. Original BEFORE screenshots (desktop + mobile)',
    '',
    'VERIFICATION CRITERIA (must ALL hold to pass):',
    '- SCOPE STRICTNESS: Review ONLY the named finding section/targetSelector and confirmed NEW regressions directly caused by this edit.',
    '- The approved finding target issue itself is genuinely resolved and the live-served component faithfully reproduces the selected approved design on desktop (1440px) and mobile (390px).',
    '- For shared components spanning multiple routes, the change is visibly applied and intact across all checked routes.',
    '- Real original copy and existing assets are preserved.',
    '- Zero NEW runtime regressions compared to baseline (no new HTTP errors, no new uncaught pageerrors, no new broken images, no new horizontal overflow).',
    '- Do NOT fail QA for unrelated preexisting baseline issues listed in `preexistingIssues` outside the approved section scope; report them separately if relevant and leave them untouched.',
    '- Ignore globally changing animation/flicker phases and incidental screenshot differences outside the approved targetSelector; NEVER fail solely on outside differences and NEVER ask to restyle or suppress any excluded/kept sibling listed in `excludedSiblings`.',
    '- Keyboard navigation, visible focus states, prefers-reduced-motion behavior, and forms/CTAs remain functional.',
    '',
    'If the approved target issue is not resolved, the served design within the approved target deviates meaningfully from the approved option, or a confirmed NEW regression was introduced by this edit, set `pass: false` and give concise, specific, actionable feedback scoped strictly to the approved target so the implementer can fix it in the next revision.',
    '',
    'FINDING & APPROVED OPTION:',
    JSON.stringify(
      {
        finding: {
          id: finding.id,
          section: finding.section,
          issue: finding.issue,
          routes: finding.routes,
          targetSelector,
        },
        option: {
          id: option.id,
          title: option.title,
          rationale: option.rationale,
          replaceMode: spec?.replaceMode || '',
          cssNotes: String(spec?.css || '').slice(0, 1200),
          htmlNotes: String(spec?.html || '').slice(0, 800),
        },
        excludedSiblings: boundedExcluded,
        brief: (brief || '').slice(0, 600),
      },
      null,
      2
    ),
    '',
    'DETERMINISTIC PLAYWRIGHT VERIFICATION EVIDENCE:',
    JSON.stringify(qaEvidence, null, 2),
    '',
    'Return strictly valid JSON matching the required schema.',
  ].join('\n');
}
