"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ExternalLink,
  GitBranch,
  Menu,
  Play,
  Plus,
  RefreshCw,
} from "lucide-react";
import DiffPanel from "./DiffPanel.js";
import FindingWorkspace from "./FindingWorkspace.js";
import IntakePanel from "./IntakePanel.js";
import JobOverview from "./JobOverview.js";
import WorkbenchActivity from "./WorkbenchActivity.js";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert.js";
import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "./ui/sheet.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs.js";
import {
  canResumeJob,
  deriveJobActivity,
  formatTimestamp,
  getFriendlyStageLabels,
  getJobStatusMeta,
  getPipelineStages,
  isFindingReadyForReview,
  isJobActive,
  mergeJobUpdate,
  safeExternalHref,
  shortRepoName,
  summarizeJob,
} from "./studio-helpers.js";

function sortJobsNewestFirst(list) {
  return [...list].sort((a, b) => {
    const ta = a?.createdAt ? Date.parse(a.createdAt) : 0;
    const tb = b?.createdAt ? Date.parse(b.createdAt) : 0;
    return tb - ta;
  });
}

function QueueListContent({ jobs, initialLoading, selectedJobId, showingIntake, onSelectJob }) {
  if (initialLoading) {
    return (
      <div className="queue-empty" role="status">
        <strong>Loading local jobs…</strong>
        Reading persisted review history from disk.
      </div>
    );
  }

  if (jobs.length === 0) {
    return (
      <div className="queue-empty">
        <strong>No review jobs yet</strong>
        Submit a repository path or HTTPS Git URL and a live site URL to run your first audit.
      </div>
    );
  }

  return (
    <ul className="queue-list">
      {jobs.map((job) => {
        const meta = getJobStatusMeta(job.status);
        const counts = summarizeJob(job);
        const isSelected = !showingIntake && job.id === selectedJobId;
        return (
          <li key={job.id}>
            <button
              type="button"
              className={`queue-item-btn ${isSelected ? "is-active" : ""}`}
              aria-current={isSelected ? "true" : undefined}
              onClick={() => onSelectJob(job)}
            >
              <div className="queue-item-top">
                <span className="queue-item-repo" title={job.repo}>
                  {shortRepoName(job.repo)}
                </span>
                <div className="queue-item-badges">
                  {counts.readyForReview > 0 && isJobActive(job.status) ? (
                    <Badge variant="warn" className="rs-tabular">
                      {counts.readyForReview} ready
                    </Badge>
                  ) : null}
                  <Badge variant={meta.tone} pulsing={meta.pulsing} dot={!meta.pulsing}>
                    {meta.label}
                  </Badge>
                </div>
              </div>
              <span className="queue-item-url" title={job.url}>
                {job.url || "No URL"}
              </span>
              <div className="queue-item-meta rs-tabular">
                <span>
                  {counts.actionableFindings} {counts.actionableFindings === 1 ? "finding" : "findings"}
                  {counts.readyForReview > 0
                    ? ` · ${counts.readyForReview} ready`
                    : counts.needsDecision > 0
                      ? ` · ${counts.needsDecision} open`
                      : ""}
                  {counts.runningTasks > 0 ? ` · ${counts.runningTasks} active` : ""}
                  {counts.actionableFindings === 0 && counts.referenceOnly > 0
                    ? ` · ${counts.referenceOnly} ref`
                    : ""}
                </span>
                <span>{formatTimestamp(job.createdAt)}</span>
              </div>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export default function ReviewStudio() {
  const [jobs, setJobs] = useState([]);
  const [selectedJobId, setSelectedJobId] = useState(null);
  const [selectedJob, setSelectedJob] = useState(null);
  const [showIntake, setShowIntake] = useState(false);
  const [activeTab, setActiveTab] = useState("findings");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [jumpTarget, setJumpTarget] = useState(null);

  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [listError, setListError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [resuming, setResuming] = useState(false);
  const [busyFindingIds, setBusyFindingIds] = useState([]);

  // Preserved per-finding selections & draft feedback across polls and tab switches
  const [pickedOptionsByKey, setPickedOptionsByKey] = useState({});
  const [feedbackByKey, setFeedbackByKey] = useState({});

  const detailReqSeq = useRef(0);
  const inFlightFindingsRef = useRef(new Set());

  const upsertJob = useCallback((job) => {
    if (!job?.id) return;
    setJobs((prev) => {
      const idx = prev.findIndex((item) => item.id === job.id);
      if (idx === -1) {
        return sortJobsNewestFirst([job, ...prev]);
      }
      const next = [...prev];
      next[idx] = mergeJobUpdate(next[idx], job);
      return sortJobsNewestFirst(next);
    });
  }, []);

  const fetchJobList = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setRefreshing(true);
    try {
      const response = await fetch("/api/jobs", { cache: "no-store" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload?.error || `Failed to load jobs (HTTP ${response.status}).`);
      }
      const incoming = Array.isArray(payload?.jobs) ? sortJobsNewestFirst(payload.jobs) : [];
      setJobs((prev) => {
        const prevById = new Map(prev.map((j) => [j.id, j]));
        return sortJobsNewestFirst(
          incoming.map((item) => (prevById.has(item.id) ? mergeJobUpdate(prevById.get(item.id), item) : item)),
        );
      });
      setListError("");
      return incoming;
    } catch (err) {
      if (!silent) {
        setListError(err?.message || "Could not load review jobs from local server.");
      }
      return null;
    } finally {
      setInitialLoading(false);
      if (!silent) setRefreshing(false);
    }
  }, []);

  const fetchJobDetail = useCallback(
    async (jobId, { silent = false } = {}) => {
      if (!jobId) return null;
      const reqId = ++detailReqSeq.current;
      try {
        const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, { cache: "no-store" });
        const payload = await response.json().catch(() => ({}));
        if (reqId !== detailReqSeq.current) return null;
        if (!response.ok) {
          throw new Error(payload?.error || `Failed to load job ${jobId} (HTTP ${response.status}).`);
        }
        if (payload?.job) {
          setSelectedJob((prev) => mergeJobUpdate(prev, payload.job));
          upsertJob(payload.job);
          setDetailError("");
          return payload.job;
        }
        return null;
      } catch (err) {
        if (reqId === detailReqSeq.current && !silent) {
          setDetailError(err?.message || "Could not refresh selected job.");
        }
        return null;
      }
    },
    [upsertJob],
  );

  // Initial load on mount
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const loaded = await fetchJobList();
      if (cancelled || !loaded) return;
      if (loaded.length > 0) {
        const params = new URLSearchParams(window.location.search);
        const requestedId = params.get("job");
        const initial = loaded.find((j) => j.id === requestedId) || loaded[0];
        setSelectedJobId(initial.id);
        setSelectedJob(initial);
        fetchJobDetail(initial.id);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [fetchJobList, fetchJobDetail]);

  // Poll while any job is active or has running/queued tasks
  const hasActiveJobs = useMemo(
    () =>
      jobs.some((j) => isJobActive(j?.status) || deriveJobActivity(j).activeTasks.length > 0) ||
      isJobActive(selectedJob?.status) ||
      deriveJobActivity(selectedJob).activeTasks.length > 0,
    [jobs, selectedJob],
  );

  useEffect(() => {
    if (!hasActiveJobs) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      fetchJobList({ silent: true });
      if (selectedJobId && inFlightFindingsRef.current.size === 0) {
        fetchJobDetail(selectedJobId, { silent: true });
      }
    }, 2500);
    return () => window.clearInterval(timer);
  }, [hasActiveJobs, selectedJobId, fetchJobList, fetchJobDetail]);

  function handleSelectJob(job) {
    setShowIntake(false);
    setSelectedJobId(job.id);
    setSelectedJob(job);
    setDetailError("");
    setDrawerOpen(false);
    setJumpTarget(null);
    if (Array.isArray(job.findings) && job.findings.length > 0) {
      setActiveTab("findings");
    } else {
      setActiveTab("overview");
    }
    fetchJobDetail(job.id);
  }

  function handleJobCreated(job) {
    upsertJob(job);
    setSelectedJobId(job.id);
    setSelectedJob(job);
    setShowIntake(false);
    setDetailError("");
    setJumpTarget(null);
    setActiveTab(Array.isArray(job.findings) && job.findings.length > 0 ? "findings" : "overview");
  }

  async function handleResume() {
    if (!selectedJob?.id || resuming) return;
    setResuming(true);
    setDetailError("");
    detailReqSeq.current += 1;
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(selectedJob.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resume" }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        setDetailError(payload?.error || `Resume failed (HTTP ${response.status}).`);
        return;
      }
      if (payload?.job) {
        detailReqSeq.current += 1;
        setSelectedJob((prev) => mergeJobUpdate(prev, payload.job));
        upsertJob(payload.job);
      }
    } catch (err) {
      setDetailError(err?.message || "Network error while resuming job.");
    } finally {
      setResuming(false);
    }
  }

  async function handleFindingAction(actionPayload) {
    if (!selectedJob?.id) return { error: "No active job selected." };
    const targetId = actionPayload?.findingId || "__job__";
    if (inFlightFindingsRef.current.has(targetId)) {
      return { ignored: true };
    }

    inFlightFindingsRef.current.add(targetId);
    setBusyFindingIds(Array.from(inFlightFindingsRef.current));
    setDetailError("");
    detailReqSeq.current += 1;

    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(selectedJob.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(actionPayload),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const msg = payload?.error || `Action failed (HTTP ${response.status}).`;
        return { error: msg };
      }
      if (payload?.job) {
        detailReqSeq.current += 1;
        setSelectedJob((prev) => mergeJobUpdate(prev, payload.job));
        upsertJob(payload.job);
      }
      return { ok: true };
    } catch (err) {
      return { error: err?.message || "Network error while submitting decision." };
    } finally {
      inFlightFindingsRef.current.delete(targetId);
      setBusyFindingIds(Array.from(inFlightFindingsRef.current));
    }
  }

  const handlePickOption = useCallback((jobId, findingId, optionId) => {
    if (!jobId || !findingId) return;
    const key = `${jobId}:${findingId}`;
    setPickedOptionsByKey((prev) => (prev[key] === optionId ? prev : { ...prev, [key]: optionId }));
  }, []);

  const handleFeedbackChange = useCallback((jobId, findingId, value) => {
    if (!jobId || !findingId) return;
    const key = `${jobId}:${findingId}`;
    setFeedbackByKey((prev) => ({ ...prev, [key]: value }));
  }, []);

  const currentJob = selectedJob || jobs.find((j) => j.id === selectedJobId) || null;
  const currentSummary = useMemo(() => summarizeJob(currentJob), [currentJob]);
  const actionableJobsCount = useMemo(
    () => jobs.filter((j) => summarizeJob(j).needsDecision > 0 || j?.status === "paused").length,
    [jobs],
  );
  const currentStatusMeta = getJobStatusMeta(currentJob?.status);
  const stages = useMemo(() => getPipelineStages(currentJob), [currentJob]);
  const stageLabels = useMemo(() => getFriendlyStageLabels(currentJob), [currentJob]);
  const externalUrl = safeExternalHref(currentJob?.url);
  const overviewCount = useMemo(() => {
    const activity = deriveJobActivity(currentJob);
    return activity.hasTasks ? activity.totalCount : currentSummary.totalRoutes;
  }, [currentJob, currentSummary.totalRoutes]);

  const showingIntake = showIntake || (!initialLoading && jobs.length === 0 && !currentJob);

  const handleJumpToFinding = useCallback((findingId) => {
    if (!findingId) return;
    setActiveTab("findings");
    setJumpTarget({ findingId, seq: Date.now() });
  }, []);

  const handleJumpToReady = useCallback(() => {
    if (!currentJob) return;
    const findings = Array.isArray(currentJob.findings) ? currentJob.findings : [];
    const nextReady = findings.find((f) => isFindingReadyForReview(f, currentJob));
    setActiveTab("findings");
    if (nextReady?.id) {
      setJumpTarget({ findingId: nextReady.id, seq: Date.now() });
    }
  }, [currentJob]);

  return (
    <div className="studio-shell">
      <header className="studio-topbar">
        <div className="topbar-left">
          <Button
            variant="outline"
            size="sm"
            className="rs-mobile-only"
            aria-expanded={drawerOpen}
            aria-controls="review-queue-sheet"
            onClick={() => setDrawerOpen(true)}
          >
            <Menu className="ui-icon-sm" aria-hidden="true" />
            <span>Queue ({jobs.length})</span>
          </Button>

          <div className="brand-mark">
            <span className="brand-emblem" aria-hidden="true">
              RS
            </span>
            <div>
              <p className="brand-title">Review Studio</p>
              <span className="brand-subtitle">Local Codex CLI Workbench</span>
            </div>
          </div>
        </div>

        <div className="topbar-right">
          <span className="loopback-pill" title="Dashboard serves only loopback (127.0.0.1) and local job artifacts">
            <span className="loopback-dot" aria-hidden="true" />
            Dashboard 127.0.0.1
          </span>
          {jobs.length > 0 || listError ? (
            <Button
              variant="ghost"
              size="sm"
              className="topbar-refresh-btn"
              disabled={refreshing}
              onClick={() => {
                fetchJobList();
                if (selectedJobId) fetchJobDetail(selectedJobId);
              }}
            >
              <RefreshCw className={`ui-icon-xs ${refreshing ? "ui-spin" : ""}`} aria-hidden="true" />
              <span>Refresh</span>
            </Button>
          ) : null}
          {!showingIntake ? (
            <Button
              variant="primary"
              size="sm"
              aria-label="New review"
              onClick={() => {
                setShowIntake(true);
                setDrawerOpen(false);
              }}
            >
              <Plus className="ui-icon-xs" aria-hidden="true" />
              <span>New</span>
            </Button>
          ) : null}
        </div>
      </header>

      <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
        <SheetContent id="review-queue-sheet" side="left">
          <SheetHeader>
            <SheetTitle>
              Review Queue ({jobs.length}
              {actionableJobsCount > 0 ? ` · ${actionableJobsCount} open` : ""})
            </SheetTitle>
            <SheetDescription>Select a saved review job or inspect live runs.</SheetDescription>
          </SheetHeader>
          <QueueListContent
            jobs={jobs}
            initialLoading={initialLoading}
            selectedJobId={selectedJobId}
            showingIntake={showingIntake}
            onSelectJob={handleSelectJob}
          />
        </SheetContent>
      </Sheet>

      <div className="studio-body">
        <aside
          id="review-queue-rail"
          className="queue-rail rs-desktop-queue"
          aria-label="Review jobs queue"
        >
          <div className="queue-rail-header">
            <h2 className="queue-rail-title rs-tabular">
              Review Queue ({jobs.length}
              {actionableJobsCount > 0 ? ` · ${actionableJobsCount} open` : ""})
            </h2>
            {jobs.length > 0 ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={refreshing}
                onClick={() => {
                  fetchJobList();
                  if (selectedJobId) fetchJobDetail(selectedJobId);
                }}
              >
                <RefreshCw className={`ui-icon-xs ${refreshing ? "ui-spin" : ""}`} aria-hidden="true" />
                <span>Refresh</span>
              </Button>
            ) : null}
          </div>

          <QueueListContent
            jobs={jobs}
            initialLoading={initialLoading}
            selectedJobId={selectedJobId}
            showingIntake={showingIntake}
            onSelectJob={handleSelectJob}
          />
        </aside>

        <main id="studio-main" className="studio-main">
          {listError ? (
            <Alert variant="destructive" role="alert">
              <div className="ui-alert-body-wrap">
                <AlertCircle className="ui-icon-sm" aria-hidden="true" />
                <div>
                  <AlertTitle>Could not reach Review Studio API</AlertTitle>
                  <AlertDescription>{listError}</AlertDescription>
                </div>
              </div>
              <Button variant="outline" size="sm" onClick={() => fetchJobList()}>
                Retry
              </Button>
            </Alert>
          ) : null}

          {showingIntake ? (
            <IntakePanel
              hasExistingJobs={jobs.length > 0}
              onCreated={handleJobCreated}
              onCancel={() => setShowIntake(false)}
            />
          ) : currentJob ? (
            <>
              <Card className="job-header" role="region" aria-label="Selected review job summary">
                <div className="job-header-top">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <h1 className="job-title">{shortRepoName(currentJob.repo)}</h1>
                    <div className="rs-header-url-row">
                      {externalUrl ? (
                        <a
                          href={externalUrl}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="job-meta-mono rs-ref-link"
                        >
                          <span>{currentJob.url}</span>
                          <ExternalLink className="ui-icon-xs" aria-hidden="true" />
                        </a>
                      ) : (
                        <span className="job-meta-mono">{currentJob.url}</span>
                      )}
                    </div>

                    {stageLabels.length > 0 ? (
                      <div className="rs-stage-summary-row" aria-label="Current stage summary">
                        <span className="rs-stage-summary-label">Stage</span>
                        {stageLabels.map((item) => (
                          <Badge
                            key={item.key}
                            variant={item.tone}
                            pulsing={item.active}
                            dot={!item.active}
                            className="rs-tabular"
                          >
                            {item.label}
                          </Badge>
                        ))}
                      </div>
                    ) : null}

                    <details className="rs-run-details">
                      <summary>Run details</summary>
                      <div className="rs-run-details-body">
                        <span className="job-meta-mono">{currentJob.repo}</span>
                        {currentJob.branch ? (
                          <span className="code-inline">
                            <GitBranch
                              className="ui-icon-xs"
                              style={{ display: "inline", verticalAlign: "-2px", marginRight: 4 }}
                              aria-hidden="true"
                            />
                            {currentJob.branch}
                          </span>
                        ) : null}
                        <span>{formatTimestamp(currentJob.createdAt)}</span>
                      </div>
                    </details>
                  </div>

                  {stageLabels.length === 0 || canResumeJob(currentJob.status) ? (
                    <div className="job-header-actions">
                      {stageLabels.length === 0 ? (
                        <Badge
                          variant={currentStatusMeta.tone}
                          pulsing={currentStatusMeta.pulsing}
                          dot={!currentStatusMeta.pulsing}
                        >
                          {currentStatusMeta.label}
                        </Badge>
                      ) : null}
                      {canResumeJob(currentJob.status) ? (
                        <Button variant="primary" size="sm" onClick={handleResume} disabled={resuming}>
                          <Play className="ui-icon-xs" aria-hidden="true" />
                          <span>{resuming ? "Resuming…" : "Resume Run"}</span>
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                <div className="stage-track" aria-label="Job pipeline stages">
                  {stages.map((step) => (
                    <span
                      key={step.key}
                      className={`stage-step ${
                        step.state === "done"
                          ? "is-done"
                          : step.state === "current"
                            ? "is-current"
                            : step.state === "error"
                              ? "is-error"
                              : ""
                      }`}
                    >
                      {step.state === "current" || step.state === "error" ? (
                        <span className="rs-stage-step-dot" aria-hidden="true" />
                      ) : null}
                      {step.label}
                    </span>
                  ))}
                </div>
              </Card>

              <WorkbenchActivity
                job={currentJob}
                onJumpToReady={handleJumpToReady}
                onJumpToFinding={handleJumpToFinding}
                onOpenOverview={() => setActiveTab("overview")}
              />

              {detailError ? (
                <Alert variant="destructive" role="alert">
                  <div className="ui-alert-body-wrap">
                    <AlertCircle className="ui-icon-sm" aria-hidden="true" />
                    <div>
                      <AlertTitle>Sync error</AlertTitle>
                      <AlertDescription>{detailError}</AlertDescription>
                    </div>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => fetchJobDetail(currentJob.id)}>
                    Retry
                  </Button>
                </Alert>
              ) : null}

              {currentJob.error ? (
                <Alert variant="destructive" role="alert">
                  <div className="ui-alert-body-wrap">
                    <AlertCircle className="ui-icon-sm" aria-hidden="true" />
                    <div>
                      <AlertTitle>
                        {currentJob.status === "error" ? "Run blocked / preflight failed" : "Job warning"}
                      </AlertTitle>
                      <AlertDescription>{currentJob.error}</AlertDescription>
                    </div>
                  </div>
                  {canResumeJob(currentJob.status) ? (
                    <Button variant="outline" size="sm" onClick={handleResume} disabled={resuming}>
                      {resuming ? "Resuming…" : "Resume"}
                    </Button>
                  ) : null}
                </Alert>
              ) : null}

              {currentJob.stage === "escalated" && !currentJob.error ? (
                <Alert variant="warning" role="status">
                  <div className="ui-alert-body-wrap">
                    <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
                    <div>
                      <AlertTitle>QA escalated for review</AlertTitle>
                      <AlertDescription>
                        One or more findings did not pass QA verification. Inspect the escalated feedback under Findings
                        and request another revision to generate new options.
                      </AlertDescription>
                    </div>
                  </div>
                </Alert>
              ) : null}

              {currentJob.status === "paused" && !currentJob.error ? (
                <Alert variant="warning" role="status">
                  <div className="ui-alert-body-wrap">
                    <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
                    <div>
                      <AlertTitle>Run paused or interrupted</AlertTitle>
                      <AlertDescription>
                        This job stopped before completion. Resume to continue from saved local state.
                      </AlertDescription>
                    </div>
                  </div>
                  <Button variant="primary" size="sm" onClick={handleResume} disabled={resuming}>
                    {resuming ? "Resuming…" : "Resume Interrupted Run"}
                  </Button>
                </Alert>
              ) : null}

              <Tabs value={activeTab} onValueChange={setActiveTab}>
                <TabsList aria-label="Job workspace sections">
                  <TabsTrigger value="findings" id="tab-findings">
                    <span>Findings</span>
                    <span className="tab-count rs-tabular">{currentSummary.actionableFindings}</span>
                    {currentSummary.readyForReview > 0 ? (
                      <Badge variant="warn" className="rs-tabular rs-tab-ready-badge">
                        {currentSummary.readyForReview} ready
                      </Badge>
                    ) : null}
                  </TabsTrigger>
                  <TabsTrigger value="overview" id="tab-overview">
                    <span className="rs-tab-label-full">Overview &amp; Workers</span>
                    <span className="rs-tab-label-short" aria-hidden="true">
                      Workers
                    </span>
                    <span className="tab-count rs-tabular">{overviewCount}</span>
                  </TabsTrigger>
                  <TabsTrigger value="diff" id="tab-diff">
                    <span className="rs-tab-label-full">Diff &amp; Checkout</span>
                    <span className="rs-tab-label-short" aria-hidden="true">
                      Diff
                    </span>
                    {currentJob.diff ? <span className="tab-count">Ready</span> : null}
                  </TabsTrigger>
                </TabsList>

                <TabsContent value="findings" id="panel-findings">
                  <FindingWorkspace
                    job={currentJob}
                    busyFindingIds={busyFindingIds}
                    pickedOptionsByKey={pickedOptionsByKey}
                    feedbackByKey={feedbackByKey}
                    jumpTarget={jumpTarget}
                    onPickOption={handlePickOption}
                    onFeedbackChange={handleFeedbackChange}
                    onAction={handleFindingAction}
                  />
                </TabsContent>

                <TabsContent value="overview" id="panel-overview">
                  <JobOverview job={currentJob} />
                </TabsContent>

                <TabsContent value="diff" id="panel-diff">
                  <DiffPanel job={currentJob} />
                </TabsContent>
              </Tabs>
            </>
          ) : (
            <Card className="panel-pad" role="status">
              <p className="muted-empty">Select a review job from the queue or start a new review.</p>
            </Card>
          )}
        </main>
      </div>
    </div>
  );
}
