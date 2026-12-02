"use client";

import { useEffect, useMemo, useState } from "react";
import { ArrowDownRight, ChevronDown, Clock, Cpu, Sparkles } from "lucide-react";
import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui/collapsible.js";
import {
  deriveJobActivity,
  formatDuration,
  formatTimestamp,
  isJobActive,
  summarizeJob,
} from "./studio-helpers.js";

function formatTaskTiming(task, nowMs) {
  if (!task?.startedAt) return null;
  if (task.finishedAt) {
    const dur = formatDuration(task.startedAt, task.finishedAt);
    return dur ? { text: dur, title: `Started ${formatTimestamp(task.startedAt)}` } : null;
  }
  if (task.status === "running" && nowMs !== null) {
    const elapsed = formatDuration(task.startedAt, nowMs);
    if (elapsed) {
      return { text: elapsed, title: `Started ${formatTimestamp(task.startedAt)}` };
    }
  }
  const started = formatTimestamp(task.startedAt);
  return started !== "—" ? { text: started, title: `Started ${started}` } : null;
}

function TaskItemRow({ task, nowMs, canJumpFinding, onJumpFinding }) {
  const timing = formatTaskTiming(task, nowMs);
  const modelParts = [task.model, task.effort].filter(Boolean);

  return (
    <div className={`rs-task-item rs-task-item--${task.statusMeta.tone}`}>
      <div className="rs-task-main">
        <div className="rs-task-title-row">
          <span className="rs-task-role">{task.roleLabel}</span>
          <Badge variant={task.statusMeta.tone} pulsing={task.statusMeta.pulsing} dot={!task.statusMeta.pulsing}>
            {task.statusMeta.label}
          </Badge>
        </div>

        <div className="rs-task-target-row">
          {canJumpFinding && task.findingId ? (
            <button
              type="button"
              className="rs-task-target-link"
              onClick={() => onJumpFinding(task.findingId)}
            >
              <span>{task.target}</span>
              <ArrowDownRight className="ui-icon-xs" aria-hidden="true" />
            </button>
          ) : (
            <span className="rs-task-target">{task.target}</span>
          )}
        </div>
      </div>

      {modelParts.length > 0 || timing ? (
        <div className="rs-task-meta">
          {modelParts.length > 0 ? (
            <span className="rs-task-meta-chip" title="Configured model and effort">
              <Cpu className="ui-icon-xs" aria-hidden="true" />
              {modelParts.join(" · ")}
            </span>
          ) : null}
          {timing ? (
            <span className="rs-task-meta-chip rs-tabular" title={timing.title}>
              <Clock className="ui-icon-xs" aria-hidden="true" />
              {timing.text}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export default function WorkbenchActivity({ job, onJumpToReady, onJumpToFinding, onOpenOverview }) {
  const [showOtherTasks, setShowOtherTasks] = useState(false);
  const activity = useMemo(() => deriveJobActivity(job), [job]);
  const summary = useMemo(() => summarizeJob(job), [job]);
  const jobActive = isJobActive(job?.status);

  const findingIds = useMemo(() => {
    const ids = new Set();
    for (const f of Array.isArray(job?.findings) ? job.findings : []) {
      if (f?.id) ids.add(f.id);
    }
    return ids;
  }, [job?.findings]);

  const hasLiveTimer = useMemo(
    () => activity.tasks.some((t) => t.status === "running" && Boolean(t.startedAt) && !t.finishedAt),
    [activity.tasks],
  );

  const [nowMs, setNowMs] = useState(null);

  useEffect(() => {
    if (!hasLiveTimer) {
      setNowMs(null);
      return;
    }
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasLiveTimer]);

  const hasReady = summary.readyForReview > 0;
  const visibleActiveTasks = activity.activeTasks;
  const attentionTasks = useMemo(
    () => activity.tasks.filter((t) => t.status === "error" || t.status === "interrupted"),
    [activity.tasks],
  );
  const completedTasks = useMemo(
    () => activity.tasks.filter((t) => t.status === "complete"),
    [activity.tasks],
  );

  const showTasksPanel =
    activity.source === "tasks" && (visibleActiveTasks.length > 0 || attentionTasks.length > 0);
  const showLegacyActiveNotice = activity.source === "legacy" && jobActive;

  if (!hasReady && !showTasksPanel && !showLegacyActiveNotice) {
    return null;
  }

  return (
    <section className="rs-activity-region" aria-label="Live workbench activity and ready decisions">
      {hasReady ? (
        <div className="rs-ready-bar" role="region" aria-label="Findings ready for review">
          <div className="rs-ready-copy">
            <span className="rs-ready-icon" aria-hidden="true">
              <Sparkles className="ui-icon-sm" />
            </span>
            <div>
              <p className="rs-ready-title rs-tabular">
                {summary.readyForReview}{" "}
                {summary.readyForReview === 1 ? "finding ready for review" : "findings ready for review"}
              </p>
              <p className="rs-ready-sub">
                {jobActive
                  ? "Approve, keep, or request another revision now while unrelated workers continue."
                  : "Review options and record your decision for each open finding."}
              </p>
            </div>
          </div>

          <Button variant="primary" size="sm" onClick={onJumpToReady} className="rs-ready-cta">
            <span>Review next ready</span>
            <ArrowDownRight className="ui-icon-sm" aria-hidden="true" />
          </Button>
        </div>
      ) : null}

      {showTasksPanel ? (
        <Card className="rs-activity-card">
          <div className="rs-activity-head">
            <div className="rs-activity-title-group">
              <h2 className="rs-activity-title">Worker Activity</h2>
              <div className="rs-activity-counts rs-tabular">
                {activity.runningCount > 0 ? (
                  <Badge variant="info" pulsing>
                    {activity.runningCount} running
                  </Badge>
                ) : null}
                {activity.queuedCount > 0 ? (
                  <Badge variant="neutral" dot>
                    {activity.queuedCount} queued
                  </Badge>
                ) : null}
                {activity.errorCount > 0 ? (
                  <Badge variant="err">{activity.errorCount} failed</Badge>
                ) : null}
                {activity.interruptedCount > 0 ? (
                  <Badge variant="warn">{activity.interruptedCount} interrupted</Badge>
                ) : null}
                {activity.completedCount > 0 ? (
                  <span className="rs-activity-done-meta">
                    {activity.completedCount}/{activity.totalCount} done
                  </span>
                ) : null}
              </div>
            </div>

            {onOpenOverview ? (
              <Button variant="ghost" size="sm" onClick={onOpenOverview}>
                All workers
              </Button>
            ) : null}
          </div>

          {visibleActiveTasks.length > 0 ? (
            <div className="rs-task-grid" role="list" aria-label="Active and queued workers">
              {visibleActiveTasks.map((task) => (
                <div key={task.id} role="listitem">
                  <TaskItemRow
                    task={task}
                    nowMs={nowMs}
                    canJumpFinding={Boolean(task.findingId && findingIds.has(task.findingId))}
                    onJumpFinding={onJumpToFinding}
                  />
                </div>
              ))}
            </div>
          ) : null}

          {attentionTasks.length > 0 ? (
            <div className="rs-task-grid rs-task-grid--attention" role="list" aria-label="Tasks needing attention">
              {attentionTasks.map((task) => (
                <div key={task.id} role="listitem">
                  <TaskItemRow
                    task={task}
                    nowMs={nowMs}
                    canJumpFinding={Boolean(task.findingId && findingIds.has(task.findingId))}
                    onJumpFinding={onJumpToFinding}
                  />
                </div>
              ))}
            </div>
          ) : null}

          {completedTasks.length > 0 ? (
            <Collapsible open={showOtherTasks} onOpenChange={setShowOtherTasks} className="rs-completed-collapse">
              <CollapsibleTrigger className="rs-completed-trigger">
                <ChevronDown
                  className={`ui-icon-xs rs-chevron ${showOtherTasks ? "is-open" : ""}`}
                  aria-hidden="true"
                />
                <span>
                  {showOtherTasks ? "Hide" : "Show"} completed tasks ({completedTasks.length})
                </span>
              </CollapsibleTrigger>
              <CollapsibleContent className="rs-completed-content">
                <div className="rs-task-grid" role="list" aria-label="Completed tasks">
                  {completedTasks.map((task) => (
                    <div key={task.id} role="listitem">
                      <TaskItemRow
                        task={task}
                        nowMs={nowMs}
                        canJumpFinding={Boolean(task.findingId && findingIds.has(task.findingId))}
                        onJumpFinding={onJumpToFinding}
                      />
                    </div>
                  ))}
                </div>
              </CollapsibleContent>
            </Collapsible>
          ) : null}
        </Card>
      ) : null}

      {showLegacyActiveNotice ? (
        <Card className="rs-activity-card rs-activity-card--legacy">
          <div className="rs-activity-head">
            <div className="rs-activity-title-group">
              <Badge variant="info" pulsing>
                Worker Run Active
              </Badge>
              <span className="rs-legacy-summary">
                {summary.totalRoutes > 0
                  ? `${summary.totalRoutes} ${summary.totalRoutes === 1 ? "route" : "routes"} recorded`
                  : "Waiting for route capture and audit output"}
                {activity.legacyRuns.length > 0
                  ? ` · ${activity.legacyRuns.length} ${activity.legacyRuns.length === 1 ? "worker run" : "worker runs"}`
                  : ""}
              </span>
            </div>
            {onOpenOverview ? (
              <Button variant="ghost" size="sm" onClick={onOpenOverview}>
                Inspect overview
              </Button>
            ) : null}
          </div>
        </Card>
      ) : null}
    </section>
  );
}
