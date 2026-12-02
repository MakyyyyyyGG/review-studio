"use client";

import { useMemo } from "react";
import { ExternalLink } from "lucide-react";
import { Badge } from "./ui/badge.js";
import { Card } from "./ui/card.js";
import {
  classifyReferenceUrl,
  deriveJobActivity,
  formatDuration,
  formatTimestamp,
  getJobStatusMeta,
  getTaskRoleLabel,
  isJobActive,
  safeExternalHref,
} from "./studio-helpers.js";

function routeTone(status) {
  const s = String(status || "").toLowerCase();
  if (s.includes("error") || s.includes("block") || s.includes("fail")) return "err";
  if (s.includes("skip") || s.includes("warn") || s.includes("partial")) return "warn";
  if (s.includes("ok") || s.includes("pass") || s.includes("captur") || s.includes("done") || s.includes("audit")) {
    return "ok";
  }
  return "info";
}

function runTone(status) {
  const s = String(status || "").toLowerCase();
  if (s.includes("error") || s.includes("fail")) return "err";
  if (s.includes("run") || s.includes("active") || s.includes("start")) return "info";
  if (s.includes("done") || s.includes("ok") || s.includes("complete") || s.includes("pass")) return "ok";
  if (s.includes("pause") || s.includes("cancel") || s.includes("warn")) return "warn";
  return "neutral";
}

export default function JobOverview({ job }) {
  const routes = Array.isArray(job?.routes) ? job.routes : [];
  const runs = Array.isArray(job?.runs) ? job.runs : [];
  const referenceUrls = Array.isArray(job?.referenceUrls) ? job.referenceUrls : [];
  const activity = useMemo(() => deriveJobActivity(job), [job]);
  const statusMeta = getJobStatusMeta(job?.status);
  const jobActive = isJobActive(job?.status);

  return (
    <div className="overview-grid">
      <Card className="panel-pad overview-full" role="region" aria-labelledby="brief-heading">
        <div className="section-heading">
          <h2 id="brief-heading">Review Brief</h2>
          <Badge variant={statusMeta.tone} pulsing={statusMeta.pulsing} dot={!statusMeta.pulsing}>
            {statusMeta.label}
          </Badge>
        </div>
        {job?.brief ? (
          <p className="brief-body">{job.brief}</p>
        ) : (
          <p className="muted-empty">
            {jobActive
              ? "Codex workers are inspecting the live site and drafting the project brief…"
              : "No brief has been recorded for this job yet."}
          </p>
        )}

        {referenceUrls.length > 0 ? (
          <ul className="rs-overview-refs" aria-label="Supplied inspiration links">
            {referenceUrls.map((refUrl, idx) => {
              const href = safeExternalHref(refUrl);
              const classified = classifyReferenceUrl(refUrl);
              return (
                <li key={`${refUrl}-${idx}`} className="rs-overview-ref-item">
                  {classified.valid ? <Badge variant="outline">{classified.source}</Badge> : null}
                  {href ? (
                    <a href={href} target="_blank" rel="noreferrer noopener" className="rs-ref-link job-meta-mono">
                      <span>{refUrl}</span>
                      <ExternalLink className="ui-icon-xs" aria-hidden="true" />
                    </a>
                  ) : (
                    <span className="job-meta-mono">{refUrl}</span>
                  )}
                </li>
              );
            })}
          </ul>
        ) : null}
      </Card>

      {activity.hasTasks ? (
        <Card className="panel-pad overview-full" role="region" aria-labelledby="tasks-heading">
          <div className="section-heading">
            <h2 id="tasks-heading">Worker Task Timeline</h2>
            <span className="section-meta rs-tabular">
              {activity.totalCount} {activity.totalCount === 1 ? "task" : "tasks"}
              {activity.runningCount > 0 ? ` · ${activity.runningCount} running` : ""}
              {activity.queuedCount > 0 ? ` · ${activity.queuedCount} queued` : ""}
            </span>
          </div>

          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Role</th>
                  <th scope="col">Target</th>
                  <th scope="col">State</th>
                  <th scope="col">Model / Effort</th>
                  <th scope="col">Timing</th>
                </tr>
              </thead>
              <tbody>
                {activity.tasks.map((task) => {
                  const duration = task.startedAt && task.finishedAt ? formatDuration(task.startedAt, task.finishedAt) : null;
                  const modelEffort = [task.model, task.effort].filter(Boolean).join(" · ");
                  return (
                    <tr key={task.id}>
                      <td>{task.roleLabel}</td>
                      <td className="job-meta-mono">{task.target}</td>
                      <td>
                        <Badge
                          variant={task.statusMeta.tone}
                          pulsing={task.statusMeta.pulsing}
                          dot={!task.statusMeta.pulsing}
                        >
                          {task.statusMeta.label}
                        </Badge>
                      </td>
                      <td className="job-meta-mono">{modelEffort || <span className="muted-empty">—</span>}</td>
                      <td className="job-meta-mono rs-tabular">
                        {duration ? (
                          duration
                        ) : task.startedAt ? (
                          formatTimestamp(task.startedAt)
                        ) : (
                          <span className="muted-empty">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      ) : null}

      <Card className="panel-pad" role="region" aria-labelledby="coverage-heading">
        <div className="section-heading">
          <h2 id="coverage-heading">Route Coverage</h2>
          <span className="section-meta rs-tabular">
            {routes.length} {routes.length === 1 ? "route" : "routes"}
          </span>
        </div>

        {routes.length === 0 ? (
          <p className="muted-empty">
            {jobActive
              ? "Waiting for route discovery and Playwright capture…"
              : "No routes recorded for this run."}
          </p>
        ) : (
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Route</th>
                  <th scope="col">Status</th>
                  <th scope="col">Notes / Preflight</th>
                </tr>
              </thead>
              <tbody>
                {routes.map((route, idx) => {
                  const tone = routeTone(route?.status);
                  return (
                    <tr key={`${route?.path || "route"}-${idx}`}>
                      <td className="job-meta-mono">{route?.path || "/"}</td>
                      <td>
                        <Badge variant={tone}>{route?.status || "unknown"}</Badge>
                      </td>
                      <td>{route?.note || <span className="muted-empty">—</span>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card className="panel-pad" role="region" aria-labelledby="runs-heading">
        <div className="section-heading">
          <h2 id="runs-heading">Codex CLI Worker Runs</h2>
          <span className="section-meta rs-tabular">
            {runs.length} {runs.length === 1 ? "run" : "runs"}
          </span>
        </div>

        {runs.length === 0 ? (
          <p className="muted-empty">
            No Codex worker runs recorded yet. Codex CLI orchestrates workers locally on this machine while model
            inference runs via your signed-in ChatGPT subscription.
          </p>
        ) : (
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Role</th>
                  <th scope="col">Configured Model</th>
                  <th scope="col">Configured Effort</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run, idx) => {
                  const tone = runTone(run?.status);
                  return (
                    <tr key={`${run?.role || "worker"}-${idx}`}>
                      <td>{getTaskRoleLabel(run?.role)}</td>
                      <td className="job-meta-mono">{run?.model || "—"}</td>
                      <td className="job-meta-mono">{run?.effort || "—"}</td>
                      <td>
                        <Badge variant={tone}>{run?.status || "unknown"}</Badge>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
