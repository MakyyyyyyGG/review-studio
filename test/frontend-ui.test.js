import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildArtifactUrl,
  canResumeJob,
  classifyReferenceUrl,
  deriveJobActivity,
  formatDuration,
  formatTimestamp,
  getFindingActionability,
  getFriendlyStageLabels,
  getPipelineStages,
  isFindingReadyForReview,
  isJobActive,
  mergeJobUpdate,
  parseUnifiedDiff,
  shortRepoName,
  summarizeJob,
  validateIntakeInput,
  validateReferenceUrls,
} from "../components/studio-helpers.js";
import { resolveStaticPath } from "../fixture/demo-client/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

test("buildArtifactUrl builds normalized, traversal-safe artifact URLs", () => {
  assert.equal(
    buildArtifactUrl("job_123", "screens\\home desktop.png"),
    "/api/jobs/job_123/artifacts/screens/home%20desktop.png",
  );
  assert.equal(
    buildArtifactUrl("job_123", "/before/mobile.png", 2),
    "/api/jobs/job_123/artifacts/before/mobile.png?rev=2",
  );
  assert.equal(buildArtifactUrl("job_123", "../secret.txt"), null);
  assert.equal(buildArtifactUrl("job_123", ""), null);
});

test("formatTimestamp and shortRepoName are deterministic for hydration safety", () => {
  assert.equal(formatTimestamp("2026-12-02T07:55:30.000Z"), "2026-12-02 07:55 UTC");
  assert.equal(formatTimestamp(""), "—");
  assert.equal(shortRepoName("C:\\temp\\harborline-demo-client\\"), "harborline-demo-client");
  assert.equal(shortRepoName("/home/dev/site"), "site");
});

test("validateIntakeInput accepts public live URLs and local fixture URLs without warnings", () => {
  assert.equal(validateIntakeInput({ repo: "", url: "https://example.com" }).valid, false);
  assert.equal(validateIntakeInput({ repo: "C:\\repo", url: "ftp://example.com" }).valid, false);
  assert.equal(validateIntakeInput({ repo: "C:\\repo", url: "not-a-url" }).valid, false);

  const publicOk = validateIntakeInput({
    repo: "https://github.com/org/marketing-site.git",
    url: "https://example.com",
  });
  assert.equal(publicOk.valid, true);
  assert.equal(publicOk.warning, undefined);

  const localOk = validateIntakeInput({ repo: "C:\\repo", url: "http://127.0.0.1:4173" });
  assert.equal(localOk.valid, true);
  assert.equal(localOk.warning, undefined);
});

test("job status helpers, summary counts, and pipeline stages map contract values", () => {
  assert.equal(isJobActive("queued"), true);
  assert.equal(isJobActive("running"), true);
  assert.equal(isJobActive("review"), false);
  assert.equal(canResumeJob("paused"), true);
  assert.equal(canResumeJob("error"), true);
  assert.equal(canResumeJob("complete"), false);

  const summary = summarizeJob({
    routes: [
      { path: "/", status: "captured" },
      { path: "/contact", status: "blocked", note: "Timeout" },
    ],
    findings: [
      { id: "f0", status: "pending", referenceOnly: true },
      { id: "f1", status: "pending" },
      { id: "f2", status: "escalated" },
      { id: "f3", status: "passed" },
    ],
  });
  assert.equal(summary.totalFindings, 4);
  assert.equal(summary.actionableFindings, 3);
  assert.equal(summary.referenceOnly, 1);
  assert.equal(summary.needsDecision, 2);
  assert.equal(summary.passed, 1);
  assert.equal(summary.blockedRoutes, 1);

  const stages = getPipelineStages({ status: "review", stage: "review" });
  const current = stages.find((s) => s.state === "current");
  assert.equal(current?.key, "review");

  const escalatedStages = getPipelineStages({ status: "review", stage: "escalated" });
  const escalatedStep = escalatedStages.find((s) => s.state === "error");
  assert.equal(escalatedStep?.key, "verify");
});

test("parseUnifiedDiff extracts file headers and line counts", () => {
  const sample = [
    "diff --git a/styles.css b/styles.css",
    "--- a/styles.css",
    "+++ b/styles.css",
    "@@ -10,2 +10,3 @@",
    "-color: #b8b5ae;",
    "+color: #ffffff;",
    "+background: #1a1816;",
  ].join("\n");

  const parsed = parseUnifiedDiff(sample);
  assert.equal(parsed.files.length, 1);
  assert.equal(parsed.files[0].name, "styles.css");
  assert.equal(parsed.additions, 2);
  assert.equal(parsed.deletions, 1);
});

test("synthetic demo-client fixture includes homepage, 3 inner pages, and seeded issues", () => {
  const fixtureDir = path.join(projectRoot, "fixture", "demo-client");
  const pages = ["index.html", "services.html", "work.html", "contact.html"];

  for (const page of pages) {
    const filePath = path.join(fixtureDir, page);
    assert.equal(fs.existsSync(filePath), true, `Missing fixture page: ${page}`);
    const html = fs.readFileSync(filePath, "utf8");
    assert.match(html, /weak-cta-btn/, `${page} should include the shared weak CTA`);
    assert.match(html, /Synthetic seed fixture/i, `${page} should be clearly labeled as a seed fixture`);
  }

  const css = fs.readFileSync(path.join(fixtureDir, "styles.css"), "utf8");
  assert.match(css, /@keyframes\s+jitter-banner/, "styles.css should seed the motion issue");
  assert.match(css, /min-width:\s*740px/, "styles.css should seed the mobile overflow issue");

  assert.equal(resolveStaticPath(fixtureDir, "/"), path.join(fixtureDir, "index.html"));
  assert.equal(resolveStaticPath(fixtureDir, "/services"), path.join(fixtureDir, "services.html"));
  assert.equal(resolveStaticPath(fixtureDir, "/../package.json"), null);
});

test("validateReferenceUrls and validateIntakeInput enforce max 3 allowed inspiration URLs and omit when empty", () => {
  const emptyCheck = validateIntakeInput({
    repo: "C:\\repo",
    url: "https://example.com",
    referenceUrls: ["", "   "],
  });
  assert.equal(emptyCheck.valid, true);
  assert.equal("referenceUrls" in emptyCheck, false);

  const validRefs = [
    "https://www.figma.com/design/abc123/Homepage-System",
    "https://www.framer.com/gallery/linear/",
    "https://www.awwwards.com/sites/studio-harbor",
  ];
  const okWithRefs = validateIntakeInput({
    repo: "C:\\repo",
    url: "https://example.com",
    referenceUrls: validRefs,
  });
  assert.equal(okWithRefs.valid, true);
  assert.equal(okWithRefs.referenceUrls.length, 3);

  assert.equal(classifyReferenceUrl("https://www.figma.com/community/file/998877/ui-kit").source, "Figma");
  assert.equal(classifyReferenceUrl("https://framer.com/gallery/acme").source, "Framer");
  assert.equal(classifyReferenceUrl("https://awwwards.com/sites/example").source, "Awwwards");

  assert.equal(validateReferenceUrls([...validRefs, "https://www.awwwards.com/sites/fourth"]).valid, false);
  assert.equal(validateReferenceUrls(["http://www.awwwards.com/sites/insecure"]).valid, false);
  assert.equal(validateReferenceUrls(["https://dribbble.com/shots/123"]).valid, false);
  assert.equal(validateReferenceUrls(["https://www.figma.com/pricing"]).valid, false);
  assert.equal(validateReferenceUrls(["https://www.framer.com/pricing"]).valid, false);
  assert.equal(validateReferenceUrls(["https://www.awwwards.com/websites/design/"]).valid, false);
});

test("frontend and backend reference URL contracts agree on canonicalization and rejection", async () => {
  const { parseTrustedReferenceUrl, validateReferenceUrlsInput } = await import("../lib/engine-stream.mjs");

  const acceptedCases = [
    {
      input: "https://www.framer.com/community/gallery/",
      canonical: "https://www.framer.com/community/gallery/",
      uiSource: "Framer",
      apiSource: "framer",
    },
    {
      input: "https://framer.com/community/gallery/categories/saas",
      canonical: "https://www.framer.com/community/gallery/categories/saas",
      uiSource: "Framer",
      apiSource: "framer",
    },
    {
      input: "https://framer.com/gallery/linear",
      canonical: "https://www.framer.com/community/gallery/linear",
      uiSource: "Framer",
      apiSource: "framer",
    },
    {
      input: "https://www.figma.com/design/abc123XYZ",
      canonical: "https://www.figma.com/design/abc123XYZ",
      uiSource: "Figma",
      apiSource: "figma",
    },
    {
      input: "https://www.figma.com/file/abc123XYZ/Design-System?node-id=1-2",
      canonical: "https://www.figma.com/design/abc123XYZ/Design-System?node-id=1-2",
      uiSource: "Figma",
      apiSource: "figma",
    },
    {
      input: "https://www.figma.com/community/file/1234567890/ui-kit",
      canonical: "https://www.figma.com/community/file/1234567890/ui-kit",
      uiSource: "Figma",
      apiSource: "figma",
    },
    {
      input: "https://awwwards.com/sites/studio-harbor",
      canonical: "https://www.awwwards.com/sites/studio-harbor",
      uiSource: "Awwwards",
      apiSource: "awwwards",
    },
  ];

  for (const tc of acceptedCases) {
    const ui = classifyReferenceUrl(tc.input);
    const api = parseTrustedReferenceUrl(tc.input);
    assert.equal(ui.valid, true, `UI should accept ${tc.input}`);
    assert.ok(api, `Backend should accept ${tc.input}`);
    assert.equal(ui.url, tc.canonical);
    assert.equal(api.url, tc.canonical);
    assert.equal(ui.source, tc.uiSource);
    assert.equal(api.source, tc.apiSource);
  }

  const dedupePair = [
    "https://framer.com/gallery/linear",
    "https://www.framer.com/community/gallery/linear",
  ];
  const uiList = validateReferenceUrls(dedupePair);
  const apiList = validateReferenceUrlsInput(dedupePair);
  assert.equal(uiList.valid, true);
  assert.deepEqual(uiList.urls, ["https://www.framer.com/community/gallery/linear"]);
  assert.deepEqual(apiList, uiList.urls);

  const rejectedCases = [
    "http://www.framer.com/community/gallery/",
    "https://user:pass@www.figma.com/design/abc123",
    "https://www.framer.com:8443/community/gallery/linear",
    "https://www.awwwards.com/sites/%2e%2e/admin",
    "https://www.figma.com/design/",
    "https://www.framer.com/pricing",
  ];

  for (const bad of rejectedCases) {
    assert.equal(classifyReferenceUrl(bad).valid, false, `UI should reject ${bad}`);
    assert.equal(parseTrustedReferenceUrl(bad), null, `Backend should reject ${bad}`);
  }
});

test("deriveJobActivity and stage helpers handle overlapping tasks and legacy fallback without faking agents", () => {
  const activeJob = {
    id: "job_overlap",
    status: "running",
    stage: "variants",
    tasks: [
      {
        id: "t1",
        role: "baseline",
        target: "/",
        status: "complete",
        startedAt: "2026-12-02T08:00:00.000Z",
        finishedAt: "2026-12-02T08:00:18.000Z",
      },
      {
        id: "t2",
        role: "variants",
        target: "Pricing Hero",
        findingId: "f2",
        status: "running",
        model: "o3",
        effort: "high",
        startedAt: "2026-12-02T08:01:00.000Z",
      },
      {
        id: "t3",
        role: "implement",
        target: "Primary CTA",
        findingId: "f3",
        status: "queued",
      },
    ],
    findings: [
      { id: "f1", section: "Header Nav", status: "pending", options: [{ id: "opt1", title: "Clean Nav" }] },
      { id: "f2", section: "Pricing Hero", status: "pending", options: [] },
      { id: "f3", section: "Primary CTA", status: "approved", selectedOptionId: "optA", options: [{ id: "optA" }] },
    ],
  };

  const activity = deriveJobActivity(activeJob);
  assert.equal(activity.source, "tasks");
  assert.equal(activity.runningCount, 1);
  assert.equal(activity.queuedCount, 1);
  assert.equal(activity.activeTasks[0].roleLabel, "Design Options");
  assert.equal(formatDuration(activity.tasks[0].startedAt, activity.tasks[0].finishedAt), "18s");
  assert.equal(formatDuration(null, "2026-12-02T08:00:18.000Z"), null);

  const stages = getPipelineStages(activeJob);
  const currentKeys = stages.filter((s) => s.state === "current").map((s) => s.key);
  assert.deepEqual(currentKeys, ["audit", "review", "verify"]);

  const friendly = getFriendlyStageLabels(activeJob).map((l) => l.label);
  assert.deepEqual(friendly, ["Generating Options", "1 Ready for Review", "Implementing Fix"]);

  // Per-ready-finding actionability while job is running
  assert.equal(isFindingReadyForReview(activeJob.findings[0], activeJob), true);
  assert.equal(getFindingActionability(activeJob.findings[0], activeJob).canApprove, true);
  assert.equal(getFindingActionability(activeJob.findings[1], activeJob).canDecide, false);
  assert.equal(getFindingActionability(activeJob.findings[1], activeJob).stateKind, "worker-active");
  assert.equal(getFindingActionability(activeJob.findings[2], activeJob).canDecide, false);

  // Legacy job without tasks never fakes active agents or timing
  const legacyJob = {
    id: "job_legacy",
    status: "review",
    stage: "review",
    routes: [{ path: "/", status: "captured" }],
    runs: [{ role: "audit", model: "o3", effort: "medium", status: "complete" }],
    findings: [{ id: "f1", status: "pending", options: [{ id: "o1" }] }],
  };
  const legacyActivity = deriveJobActivity(legacyJob);
  assert.equal(legacyActivity.source, "legacy");
  assert.equal(legacyActivity.activeTasks.length, 0);
  assert.equal(legacyActivity.tasks.length, 0);
});

test("mergeJobUpdate preserves prior options across transient empty polls unless revision advances", () => {
  const prev = {
    id: "job_1",
    status: "running",
    findings: [
      {
        id: "f1",
        status: "pending",
        revisions: 1,
        selectedOptionId: "opt-2",
        options: [
          { id: "opt-1", title: "A" },
          { id: "opt-2", title: "B" },
        ],
      },
    ],
  };

  const transientPoll = {
    id: "job_1",
    status: "running",
    findings: [{ id: "f1", status: "pending", revisions: 1, options: [] }],
  };
  const preserved = mergeJobUpdate(prev, transientPoll);
  assert.equal(preserved.findings[0].options.length, 2);
  assert.equal(preserved.findings[0].selectedOptionId, "opt-2");

  const nextRevPoll = {
    id: "job_1",
    status: "running",
    findings: [{ id: "f1", status: "pending", revisions: 2, options: [] }],
  };
  const advanced = mergeJobUpdate(prev, nextRevPoll);
  assert.equal(advanced.findings[0].options.length, 0);
});

test("shadcn/ui configuration and core UI primitives are present", () => {
  const configPath = path.join(projectRoot, "components.json");
  assert.equal(fs.existsSync(configPath), true, "Missing components.json");
  const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(cfg.aliases?.ui, "@/components/ui");
  assert.equal(cfg.aliases?.utils, "@/components/ui/utils");

  for (const rel of [
    "components/ui/utils.js",
    "components/ui/button.js",
    "components/ui/badge.js",
    "components/ui/card.js",
    "components/ui/tabs.js",
    "components/ui/dialog.js",
    "components/ui/sheet.js",
    "components/ui/collapsible.js",
    "components/ui/alert.js",
  ]) {
    assert.equal(fs.existsSync(path.join(projectRoot, rel)), true, `Missing shadcn primitive: ${rel}`);
  }
});
