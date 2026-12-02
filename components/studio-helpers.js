import { normalizeTrustedReferenceUrl } from "../lib/reference-url.mjs";

export const JOB_STATUS_META = {
  queued: { label: "Queued", tone: "neutral", pulsing: true },
  running: { label: "Running", tone: "info", pulsing: true },
  review: { label: "In Review", tone: "warn", pulsing: false },
  paused: { label: "Paused", tone: "warn", pulsing: false },
  complete: { label: "Complete", tone: "ok", pulsing: false },
  error: { label: "Blocked / Error", tone: "err", pulsing: false },
};

export const FINDING_STATUS_META = {
  pending: { label: "Needs Review", tone: "warn" },
  approved: { label: "Approved", tone: "info" },
  kept: { label: "Kept Current", tone: "neutral" },
  passed: { label: "QA Passed", tone: "ok" },
  escalated: { label: "Escalated", tone: "err" },
};

export const TASK_ROLE_LABELS = {
  baseline: "Baseline Capture",
  capture: "Baseline Capture",
  analyze: "Site Audit",
  audit: "Site Audit",
  variants: "Design Options",
  options: "Design Options",
  implement: "Code Implementation",
  apply: "Code Implementation",
  qa: "QA Verification",
  verify: "QA Verification",
};

export const TASK_STATUS_META = {
  queued: { label: "Queued", tone: "neutral", pulsing: false },
  running: { label: "Running", tone: "info", pulsing: true },
  complete: { label: "Complete", tone: "ok", pulsing: false },
  error: { label: "Error", tone: "err", pulsing: false },
  interrupted: { label: "Interrupted", tone: "warn", pulsing: false },
};

export const MAX_REFERENCE_URLS = 3;

export function getTaskRoleLabel(role) {
  if (!role || typeof role !== "string") return "Worker";
  const key = role.trim().toLowerCase();
  if (TASK_ROLE_LABELS[key]) return TASK_ROLE_LABELS[key];
  return key
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function normalizeTaskStatus(status) {
  const s = String(status || "").trim().toLowerCase();
  if (s === "running" || s === "active" || s === "started") return "running";
  if (s === "queued" || s === "pending" || s === "waiting") return "queued";
  if (s === "complete" || s === "completed" || s === "done" || s === "ok" || s === "passed") return "complete";
  if (s === "error" || s === "failed" || s === "blocked") return "error";
  if (s === "interrupted" || s === "paused" || s === "cancelled" || s === "canceled") return "interrupted";
  return s || "queued";
}

export function getTaskStatusMeta(status) {
  const norm = normalizeTaskStatus(status);
  return TASK_STATUS_META[norm] || { label: status || "Unknown", tone: "neutral", pulsing: false };
}

export function isTaskActive(status) {
  const norm = normalizeTaskStatus(status);
  return norm === "running" || norm === "queued";
}

export function formatDuration(startedAt, endAtOrMs) {
  if (!startedAt || typeof startedAt !== "string") return null;
  const startMs = Date.parse(startedAt);
  if (Number.isNaN(startMs)) return null;
  const endMs =
    typeof endAtOrMs === "number"
      ? endAtOrMs
      : typeof endAtOrMs === "string"
        ? Date.parse(endAtOrMs)
        : Number.NaN;
  if (Number.isNaN(endMs)) return null;
  const totalSec = Math.max(0, Math.floor((endMs - startMs) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

export function getJobStatusMeta(status) {
  return JOB_STATUS_META[status] || { label: status || "Unknown", tone: "neutral", pulsing: false };
}

export function getFindingStatusMeta(status) {
  return FINDING_STATUS_META[status] || { label: status || "Unknown", tone: "neutral" };
}

export function isJobActive(status) {
  return status === "queued" || status === "running";
}

export function canResumeJob(status) {
  return status === "paused" || status === "error";
}

export function buildArtifactUrl(jobId, artifactPath, revision) {
  if (!jobId || !artifactPath || typeof artifactPath !== "string") {
    return null;
  }
  const trimmed = artifactPath.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith("/api/jobs/")) {
    return trimmed;
  }

  const normalized = trimmed.replace(/\\/g, "/").replace(/^\.?\//, "");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === "..")) {
    return null;
  }

  const encodedPath = segments.map((seg) => encodeURIComponent(seg)).join("/");
  const base = `/api/jobs/${encodeURIComponent(String(jobId))}/artifacts/${encodedPath}`;
  if (typeof revision === "number" && revision > 0) {
    return `${base}?rev=${encodeURIComponent(String(revision))}`;
  }
  return base;
}

export function formatTimestamp(isoString) {
  if (!isoString || typeof isoString !== "string") {
    return "—";
  }
  const match = isoString.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  if (match) {
    return `${match[1]} ${match[2]} UTC`;
  }
  return isoString;
}

export function shortRepoName(repoPath) {
  if (!repoPath || typeof repoPath !== "string") {
    return "Untitled repo";
  }
  const cleaned = repoPath.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : repoPath;
}

export function classifyReferenceUrl(rawUrl) {
  const result = normalizeTrustedReferenceUrl(rawUrl);
  if (!result.valid) {
    return { valid: false, error: result.error };
  }
  return { valid: true, url: result.url, source: result.sourceLabel };
}

export function validateReferenceUrls(input) {
  const rawList = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(/\r?\n/)
      : [];

  const cleaned = rawList.map((entry) => (typeof entry === "string" ? entry.trim() : "")).filter(Boolean);
  if (cleaned.length === 0) {
    return { valid: true, urls: [] };
  }

  if (cleaned.length > MAX_REFERENCE_URLS) {
    return {
      valid: false,
      error: `Include at most ${MAX_REFERENCE_URLS} inspiration links.`,
    };
  }

  const accepted = [];
  const seen = new Set();
  for (const item of cleaned) {
    const check = classifyReferenceUrl(item);
    if (!check.valid) {
      return { valid: false, error: check.error };
    }
    if (!seen.has(check.url)) {
      seen.add(check.url);
      accepted.push(check.url);
    }
  }

  return { valid: true, urls: accepted };
}

export function validateIntakeInput({ repo, url, referenceUrls }) {
  const cleanRepo = typeof repo === "string" ? repo.trim() : "";
  const cleanUrl = typeof url === "string" ? url.trim() : "";

  if (!cleanRepo) {
    return { valid: false, error: "Enter a git repository path or trusted HTTPS Git URL." };
  }
  if (!cleanUrl) {
    return {
      valid: false,
      error: "Enter a live http:// or https:// site URL to audit (for example https://example.com or http://127.0.0.1:4173).",
    };
  }

  let parsed;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    return { valid: false, error: "Enter a valid http:// or https:// URL." };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { valid: false, error: "URL must use http:// or https://." };
  }

  const refCheck = validateReferenceUrls(referenceUrls);
  if (!refCheck.valid) {
    return { valid: false, error: refCheck.error };
  }

  return {
    valid: true,
    repo: cleanRepo,
    url: cleanUrl,
    ...(refCheck.urls.length > 0 ? { referenceUrls: refCheck.urls } : {}),
  };
}

export function deriveJobActivity(job) {
  const rawTasks = Array.isArray(job?.tasks) ? job.tasks : [];
  const findings = Array.isArray(job?.findings) ? job.findings : [];
  const runs = Array.isArray(job?.runs) ? job.runs : [];

  const findingLabelById = new Map();
  for (const f of findings) {
    if (f?.id) {
      findingLabelById.set(f.id, f.section || f.id);
    }
  }

  if (rawTasks.length > 0) {
    const tasks = rawTasks.map((task, idx) => {
      const status = normalizeTaskStatus(task?.status);
      const findingId = task?.findingId || null;
      const fallbackTarget = findingId ? findingLabelById.get(findingId) : null;
      const target =
        typeof task?.target === "string" && task.target.trim()
          ? task.target.trim()
          : fallbackTarget || "Site workspace";
      const startedAt =
        typeof task?.startedAt === "string" && !Number.isNaN(Date.parse(task.startedAt))
          ? task.startedAt
          : null;
      const finishedAt =
        typeof task?.finishedAt === "string" && !Number.isNaN(Date.parse(task.finishedAt))
          ? task.finishedAt
          : null;
      return {
        id: task?.id || `task-${idx}`,
        role: String(task?.role || "worker").toLowerCase(),
        roleLabel: getTaskRoleLabel(task?.role),
        target,
        findingId,
        status,
        statusMeta: getTaskStatusMeta(status),
        startedAt,
        finishedAt,
        model: typeof task?.model === "string" && task.model.trim() ? task.model.trim() : null,
        effort: typeof task?.effort === "string" && task.effort.trim() ? task.effort.trim() : null,
      };
    });

    const runningTasks = tasks.filter((t) => t.status === "running");
    const queuedTasks = tasks.filter((t) => t.status === "queued");
    const activeTasks = [...runningTasks, ...queuedTasks];

    return {
      source: "tasks",
      hasTasks: true,
      tasks,
      activeTasks,
      runningCount: runningTasks.length,
      queuedCount: queuedTasks.length,
      completedCount: tasks.filter((t) => t.status === "complete").length,
      errorCount: tasks.filter((t) => t.status === "error").length,
      interruptedCount: tasks.filter((t) => t.status === "interrupted").length,
      totalCount: tasks.length,
      legacyRuns: runs,
    };
  }

  return {
    source: "legacy",
    hasTasks: false,
    tasks: [],
    activeTasks: [],
    runningCount: 0,
    queuedCount: 0,
    completedCount: 0,
    errorCount: 0,
    interruptedCount: 0,
    totalCount: 0,
    legacyRuns: runs,
  };
}

export function getActiveTaskForFinding(job, findingId) {
  if (!findingId || !Array.isArray(job?.tasks) || job.tasks.length === 0) {
    return null;
  }
  const activity = deriveJobActivity(job);
  return activity.activeTasks.find((t) => t.findingId === findingId) || null;
}

export function getFindingActionability(finding, job) {
  if (!finding) {
    return {
      canApprove: false,
      canKeep: false,
      canRequestAnother: false,
      canDecide: false,
      canReviseInReview: false,
      stateKind: "unknown",
      activeTask: null,
      reason: "",
    };
  }

  if (finding.referenceOnly) {
    return {
      canApprove: false,
      canKeep: false,
      canRequestAnother: false,
      canDecide: false,
      canReviseInReview: false,
      stateKind: "reference",
      activeTask: null,
      reason: "Homepage diagnosis-only reference record. Captured as evidence; no design action required.",
    };
  }

  const activeTask = getActiveTaskForFinding(job, finding.id);
  if (activeTask) {
    return {
      canApprove: false,
      canKeep: false,
      canRequestAnother: false,
      canDecide: false,
      canReviseInReview: false,
      stateKind: "worker-active",
      activeTask,
      reason: `${activeTask.roleLabel} is ${activeTask.statusMeta.label.toLowerCase()} for this finding.`,
    };
  }

  const hasOptions = Array.isArray(finding.options) && finding.options.length > 0;
  const jobActive = isJobActive(job?.status);

  if (finding.status === "pending") {
    if (hasOptions) {
      return {
        canApprove: true,
        canKeep: true,
        canRequestAnother: true,
        canDecide: true,
        canReviseInReview: false,
        stateKind: "ready",
        activeTask: null,
        reason: "",
      };
    }
    if (jobActive) {
      return {
        canApprove: false,
        canKeep: false,
        canRequestAnother: false,
        canDecide: false,
        canReviseInReview: false,
        stateKind: "awaiting-options",
        activeTask: null,
        reason: "Options are still being generated for this finding. Decisions unlock as soon as options arrive.",
      };
    }
    return {
      canApprove: false,
      canKeep: true,
      canRequestAnother: true,
      canDecide: true,
      canReviseInReview: false,
      stateKind: "pending-no-options",
      activeTask: null,
      reason: "No replacement options generated for this finding yet.",
    };
  }

  if (finding.status === "escalated") {
    if (jobActive) {
      return {
        canApprove: false,
        canKeep: false,
        canRequestAnother: false,
        canDecide: false,
        canReviseInReview: false,
        stateKind: "escalated-locked",
        activeTask: null,
        reason: "Revision controls for escalated findings unlock once active workers finish.",
      };
    }
    return {
      canApprove: false,
      canKeep: false,
      canRequestAnother: true,
      canDecide: true,
      canReviseInReview: false,
      stateKind: "escalated",
      activeTask: null,
      reason: "",
    };
  }

  const canReviseInReview =
    !jobActive && job?.status === "review" && (finding.status === "approved" || finding.status === "kept");

  return {
    canApprove: false,
    canKeep: false,
    canRequestAnother: false,
    canDecide: false,
    canReviseInReview,
    stateKind: finding.status || "resolved",
    activeTask: null,
    reason: "",
  };
}

export function isFindingReadyForReview(finding, job) {
  if (!finding || finding.referenceOnly) return false;
  const actionability = getFindingActionability(finding, job);
  return actionability.stateKind === "ready" || actionability.stateKind === "escalated";
}

export function summarizeJob(job) {
  const findings = Array.isArray(job?.findings) ? job.findings : [];
  const routes = Array.isArray(job?.routes) ? job.routes : [];
  const activity = deriveJobActivity(job);
  const counts = {
    totalFindings: findings.length,
    actionableFindings: 0,
    referenceOnly: 0,
    pending: 0,
    approved: 0,
    kept: 0,
    passed: 0,
    escalated: 0,
    needsDecision: 0,
    readyForReview: 0,
    awaitingOptions: 0,
    totalRoutes: routes.length,
    blockedRoutes: 0,
    runningTasks: activity.runningCount,
    queuedTasks: activity.queuedCount,
  };

  for (const finding of findings) {
    if (finding?.referenceOnly) {
      counts.referenceOnly += 1;
      continue;
    }
    counts.actionableFindings += 1;
    const st = finding?.status;
    if (st === "pending") counts.pending += 1;
    else if (st === "approved") counts.approved += 1;
    else if (st === "kept") counts.kept += 1;
    else if (st === "passed") counts.passed += 1;
    else if (st === "escalated") counts.escalated += 1;
    if (st === "pending" || st === "escalated") {
      counts.needsDecision += 1;
    }
    if (isFindingReadyForReview(finding, job)) {
      counts.readyForReview += 1;
    } else if (st === "pending" && (!Array.isArray(finding?.options) || finding.options.length === 0)) {
      counts.awaitingOptions += 1;
    }
  }

  for (const route of routes) {
    const st = String(route?.status || "").toLowerCase();
    if (st.includes("error") || st.includes("block") || st.includes("fail")) {
      counts.blockedRoutes += 1;
    }
  }

  return counts;
}

export function getPipelineStages(job) {
  const canonical = [
    { key: "preflight", label: "Preflight" },
    { key: "capture", label: "Capture" },
    { key: "audit", label: "Audit & Options" },
    { key: "review", label: "Human Review" },
    { key: "verify", label: "Apply & QA" },
    { key: "complete", label: "Complete" },
  ];

  const rawStage = String(job?.stage || "").toLowerCase();
  const status = String(job?.status || "").toLowerCase();
  const activity = deriveJobActivity(job);

  if (activity.hasTasks) {
    const tasks = activity.tasks;
    const findings = Array.isArray(job?.findings) ? job.findings : [];
    const actionable = findings.filter((f) => !f?.referenceOnly);
    const readyCount = actionable.filter((f) => isFindingReadyForReview(f, job)).length;
    const hasEscalated = actionable.some((f) => f?.status === "escalated") || rawStage.includes("escalat");
    const allResolved =
      actionable.length > 0 &&
      actionable.every((f) => f?.status === "approved" || f?.status === "kept" || f?.status === "passed");

    const baselineTasks = tasks.filter((t) => t.role === "baseline" || t.role === "capture");
    const auditTasks = tasks.filter((t) => t.role === "analyze" || t.role === "audit" || t.role === "variants" || t.role === "options");
    const verifyTasks = tasks.filter((t) => t.role === "implement" || t.role === "apply" || t.role === "qa" || t.role === "verify");

    const taskGroupState = (group, fallbackDone) => {
      if (status === "complete") return "done";
      if (group.some((t) => t.status === "running" || t.status === "queued")) return "current";
      if (group.some((t) => t.status === "error")) return "error";
      if (group.some((t) => t.status === "interrupted")) return "current";
      if (group.length > 0 && group.every((t) => t.status === "complete")) return "done";
      if (fallbackDone) return "done";
      return "upcoming";
    };

    const preflightState =
      status === "error" && rawStage.includes("preflight") ? "error" : "done";
    const captureState = taskGroupState(
      baselineTasks,
      auditTasks.length > 0 || verifyTasks.length > 0 || findings.length > 0,
    );
    const auditState = taskGroupState(
      auditTasks,
      verifyTasks.length > 0 || (findings.length > 0 && status === "review"),
    );

    let reviewState = "upcoming";
    if (status === "complete") {
      reviewState = "done";
    } else if (readyCount > 0) {
      reviewState = "current";
    } else if (allResolved) {
      reviewState = "done";
    } else if (status === "review" && !hasEscalated) {
      reviewState = "current";
    }

    let verifyState = taskGroupState(verifyTasks, false);
    if (status !== "complete" && hasEscalated && verifyState !== "current") {
      verifyState = "error";
    }

    const completeState = status === "complete" ? "done" : "upcoming";

    const stateByKey = {
      preflight: preflightState,
      capture: captureState,
      audit: auditState,
      review: reviewState,
      verify: verifyState,
      complete: completeState,
    };

    return canonical.map((step) => ({
      ...step,
      state: stateByKey[step.key] || "upcoming",
    }));
  }

  const isEscalatedStage = rawStage.includes("escalat");
  let activeIndex = 0;
  if (status === "complete" || rawStage.includes("complete") || rawStage.includes("done")) {
    activeIndex = 5;
  } else if (
    isEscalatedStage ||
    rawStage.includes("verify") ||
    rawStage.includes("qa") ||
    rawStage.includes("apply") ||
    rawStage.includes("implement")
  ) {
    activeIndex = 4;
  } else if (status === "review" || rawStage.includes("review")) {
    activeIndex = 3;
  } else if (
    rawStage.includes("audit") ||
    rawStage.includes("analy") ||
    rawStage.includes("option") ||
    rawStage.includes("propos") ||
    rawStage.includes("brief")
  ) {
    activeIndex = 2;
  } else if (rawStage.includes("capture") || rawStage.includes("crawl") || rawStage.includes("route")) {
    activeIndex = 1;
  } else {
    activeIndex = 0;
  }

  return canonical.map((step, index) => {
    let state = "upcoming";
    if (status === "complete") {
      state = "done";
    } else if (index < activeIndex) {
      state = "done";
    } else if (index === activeIndex) {
      state = status === "error" || isEscalatedStage ? "error" : "current";
    }
    return { ...step, state };
  });
}

export function getFriendlyStageLabels(job) {
  if (!job) return [];
  const status = String(job.status || "").toLowerCase();
  const rawStage = String(job.stage || "").toLowerCase();
  const activity = deriveJobActivity(job);
  const summary = summarizeJob(job);

  if (status === "complete") {
    return [{ key: "complete", label: "Review Complete", tone: "ok", active: false }];
  }

  const labels = [];
  const pushUnique = (entry) => {
    if (!labels.some((item) => item.key === entry.key)) {
      labels.push(entry);
    }
  };

  if (activity.hasTasks) {
    const activeRoles = new Set(activity.activeTasks.map((t) => t.role));
    if (activeRoles.has("baseline") || activeRoles.has("capture")) {
      pushUnique({ key: "baseline", label: "Capturing Baseline", tone: "info", active: true });
    }
    if (activeRoles.has("analyze") || activeRoles.has("audit")) {
      pushUnique({ key: "analyze", label: "Auditing Site", tone: "info", active: true });
    }
    if (activeRoles.has("variants") || activeRoles.has("options")) {
      pushUnique({ key: "variants", label: "Generating Options", tone: "info", active: true });
    }
    if (summary.readyForReview > 0) {
      pushUnique({
        key: "review",
        label: `${summary.readyForReview} Ready for Review`,
        tone: "warn",
        active: false,
      });
    }
    if (activeRoles.has("implement") || activeRoles.has("apply")) {
      pushUnique({ key: "implement", label: "Implementing Fix", tone: "info", active: true });
    }
    if (activeRoles.has("qa") || activeRoles.has("verify")) {
      pushUnique({ key: "qa", label: "Verifying in QA", tone: "info", active: true });
    }
    if (labels.length > 0) {
      return labels;
    }
  } else if (summary.readyForReview > 0 && status === "review") {
    return [
      {
        key: "review",
        label: `${summary.readyForReview} Ready for Review`,
        tone: "warn",
        active: false,
      },
    ];
  }

  if (status === "error") {
    return [
      {
        key: "error",
        label: rawStage.includes("preflight") ? "Preflight Blocked" : "Run Blocked",
        tone: "err",
        active: false,
      },
    ];
  }

  if (rawStage.includes("escalat") || summary.escalated > 0) {
    return [{ key: "escalated", label: "QA Escalated", tone: "err", active: false }];
  }

  if (status === "paused" || activity.interruptedCount > 0) {
    return [{ key: "paused", label: "Paused", tone: "warn", active: false }];
  }

  if (rawStage.includes("qa") || rawStage.includes("verify")) {
    return [{ key: "qa", label: "QA Verification", tone: "info", active: isJobActive(status) }];
  }
  if (rawStage.includes("implement") || rawStage.includes("apply")) {
    return [{ key: "implement", label: "Applying Approved Fixes", tone: "info", active: isJobActive(status) }];
  }
  if (status === "review" || rawStage.includes("review")) {
    return [{ key: "review", label: "Human Review", tone: "warn", active: false }];
  }
  if (rawStage.includes("variant") || rawStage.includes("option") || rawStage.includes("propos")) {
    return [{ key: "variants", label: "Generating Options", tone: "info", active: isJobActive(status) }];
  }
  if (rawStage.includes("audit") || rawStage.includes("analy") || rawStage.includes("brief")) {
    return [{ key: "analyze", label: "Auditing Site", tone: "info", active: isJobActive(status) }];
  }
  if (rawStage.includes("capture") || rawStage.includes("crawl") || rawStage.includes("baseline")) {
    return [{ key: "capture", label: "Capturing Baseline", tone: "info", active: isJobActive(status) }];
  }
  if (rawStage.includes("preflight")) {
    return [{ key: "preflight", label: "Preflight Check", tone: "neutral", active: isJobActive(status) }];
  }

  return [{ key: status || "queued", label: getJobStatusMeta(status).label, tone: getJobStatusMeta(status).tone, active: isJobActive(status) }];
}

export function mergeJobUpdate(prevJob, incomingJob) {
  if (!incomingJob) return prevJob || null;
  if (!prevJob || prevJob.id !== incomingJob.id) return incomingJob;

  const merged = { ...prevJob, ...incomingJob };

  if (Array.isArray(incomingJob.findings) && Array.isArray(prevJob.findings)) {
    const prevById = new Map();
    for (const f of prevJob.findings) {
      if (f?.id) prevById.set(f.id, f);
    }

    merged.findings = incomingJob.findings.map((nextFinding) => {
      const prevFinding = nextFinding?.id ? prevById.get(nextFinding.id) : null;
      if (!prevFinding) return nextFinding;

      const prevOpts = Array.isArray(prevFinding.options) ? prevFinding.options : [];
      const nextOpts = Array.isArray(nextFinding.options) ? nextFinding.options : [];
      const prevRev = typeof prevFinding.revisions === "number" ? prevFinding.revisions : 0;
      const nextRev = typeof nextFinding.revisions === "number" ? nextFinding.revisions : 0;
      const revisionAdvanced = nextRev > prevRev;

      if (nextOpts.length === 0 && prevOpts.length > 0 && !revisionAdvanced) {
        return {
          ...nextFinding,
          options: prevOpts,
          selectedOptionId: nextFinding.selectedOptionId || prevFinding.selectedOptionId,
        };
      }

      return nextFinding;
    });
  }

  return merged;
}

export function parseUnifiedDiff(diffText) {
  if (!diffText || typeof diffText !== "string" || !diffText.trim()) {
    return { files: [], additions: 0, deletions: 0 };
  }

  const lines = diffText.replace(/\r\n/g, "\n").split("\n");
  const files = [];
  let current = null;
  let totalAdd = 0;
  let totalDel = 0;

  const ensureFile = (name) => {
    const entry = {
      name: name || "Changes",
      additions: 0,
      deletions: 0,
      lines: [],
    };
    files.push(entry);
    current = entry;
    return entry;
  };

  for (const raw of lines) {
    if (raw.startsWith("diff --git ")) {
      const match = raw.match(/^diff --git a\/(.+?) b\/(.+)$/);
      ensureFile(match ? match[2] : raw.slice("diff --git ".length));
      current.lines.push({ kind: "meta", text: raw });
      continue;
    }

    if (!current) {
      ensureFile("Patch");
    }

    if (raw.startsWith("+++ ") || raw.startsWith("--- ") || raw.startsWith("index ") || raw.startsWith("new file") || raw.startsWith("deleted file")) {
      if (raw.startsWith("+++ b/") && current.name === "Patch") {
        current.name = raw.slice(6);
      }
      current.lines.push({ kind: "meta", text: raw });
    } else if (raw.startsWith("@@")) {
      current.lines.push({ kind: "hunk", text: raw });
    } else if (raw.startsWith("+")) {
      current.additions += 1;
      totalAdd += 1;
      current.lines.push({ kind: "add", text: raw });
    } else if (raw.startsWith("-")) {
      current.deletions += 1;
      totalDel += 1;
      current.lines.push({ kind: "del", text: raw });
    } else {
      current.lines.push({ kind: "context", text: raw });
    }
  }

  return { files, additions: totalAdd, deletions: totalDel };
}

export function safeExternalHref(urlString) {
  if (!urlString || typeof urlString !== "string") return null;
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}
