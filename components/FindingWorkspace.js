"use client";

import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  Link2,
  Loader2,
  RotateCcw,
} from "lucide-react";
import ArtifactCompare from "./ArtifactCompare.js";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert.js";
import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui/collapsible.js";
import { Label } from "./ui/label.js";
import { Textarea } from "./ui/textarea.js";
import {
  formatTimestamp,
  getFindingActionability,
  getFindingStatusMeta,
  isFindingReadyForReview,
  isJobActive,
  safeExternalHref,
} from "./studio-helpers.js";

function OptionReferencesSection({ option }) {
  const refs = Array.isArray(option?.references)
    ? option.references.filter((r) => r && (r.title || r.url || r.insight))
    : [];
  if (refs.length === 0) return null;

  return (
    <section
      className="rs-references"
      aria-label={`Design references for ${option.title || option.id}`}
    >
      <div className="rs-references-head">
        <span className="narrative-label" style={{ marginBottom: 0 }}>
          Design References ({refs.length})
        </span>
      </div>
      <ul className="rs-references-list">
        {refs.map((refItem, idx) => {
          const href = safeExternalHref(refItem?.url);
          const title = refItem?.title || refItem?.url || `Reference ${idx + 1}`;
          return (
            <li key={`${refItem?.url || title}-${idx}`} className="rs-ref-card">
              <div className="rs-ref-top">
                {href ? (
                  <a
                    href={href}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="rs-ref-link"
                  >
                    <span>{title}</span>
                    <ExternalLink className="ui-icon-xs" aria-hidden="true" />
                    <span className="sr-only"> (opens in new tab)</span>
                  </a>
                ) : (
                  <span className="rs-ref-title">{title}</span>
                )}
                {refItem?.source ? <Badge variant="outline">{refItem.source}</Badge> : null}
              </div>
              {refItem?.insight ? <p className="rs-ref-insight">{refItem.insight}</p> : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function FindingCard({
  job,
  finding,
  index,
  isBusy,
  isHighlighted,
  pickedOptionId,
  feedback,
  onPickOption,
  onFeedbackChange,
  onAction,
}) {
  const [localError, setLocalError] = useState("");
  const [reviseOpen, setReviseOpen] = useState(false);

  const options = Array.isArray(finding?.options) ? finding.options : [];

  const effectiveOptionId = useMemo(() => {
    if (pickedOptionId && options.some((opt) => opt.id === pickedOptionId)) {
      return pickedOptionId;
    }
    if (finding?.selectedOptionId && options.some((opt) => opt.id === finding.selectedOptionId)) {
      return finding.selectedOptionId;
    }
    return options[0]?.id || "";
  }, [options, pickedOptionId, finding?.selectedOptionId]);

  const activeOption = options.find((opt) => opt.id === effectiveOptionId) || null;
  const committedOption = options.find((opt) => opt.id === finding?.selectedOptionId) || null;
  const isReferenceOnly = Boolean(finding?.referenceOnly);
  const isEscalated = !isReferenceOnly && finding?.status === "escalated";
  const actionability = useMemo(() => getFindingActionability(finding, job), [finding, job]);
  const statusMeta = getFindingStatusMeta(finding?.status);
  const routes = Array.isArray(finding?.routes) ? finding.routes : [];
  const revisions = typeof finding?.revisions === "number" ? finding.revisions : 0;
  const historyList = Array.isArray(finding?.history)
    ? finding.history
    : Array.isArray(finding?.revisionHistory)
      ? finding.revisionHistory
      : [];

  const jobActive = isJobActive(job?.status);

  function handleOptionKeyDown(event, idx) {
    if (options.length <= 1) return;
    let nextIdx = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIdx = (idx + 1) % options.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIdx = (idx - 1 + options.length) % options.length;
    }
    if (nextIdx !== null) {
      event.preventDefault();
      onPickOption(job.id, finding.id, options[nextIdx].id);
    }
  }

  async function trigger(action) {
    if (isBusy) return;
    setLocalError("");
    if (action === "approve" && !effectiveOptionId) {
      setLocalError("Select a proposed option before approving.");
      return;
    }
    const trimmedFeedback = (feedback || "").trim();
    const payload = {
      action,
      findingId: finding.id,
      ...(effectiveOptionId && action !== "keep" ? { optionId: effectiveOptionId } : {}),
      ...(trimmedFeedback ? { feedback: trimmedFeedback } : {}),
    };
    const result = await onAction(payload);
    if (result?.ignored) return;
    if (result?.error) {
      setLocalError(result.error);
    } else if (action === "another") {
      onFeedbackChange(job.id, finding.id, "");
      setReviseOpen(false);
    } else {
      setReviseOpen(false);
    }
  }

  return (
    <Card
      id={`finding-card-${finding.id}`}
      className={`finding-card ${isHighlighted ? "is-jump-highlight" : ""}`}
      role="article"
      aria-labelledby={`finding-title-${finding.id}`}
    >
      <header className="finding-card-head">
        <div className="finding-head-top">
          <div style={{ minWidth: 0 }}>
            <h2 id={`finding-title-${finding.id}`} tabIndex={-1} className="finding-title">
              {index + 1}. {finding.section || finding.id}
            </h2>
            {routes.length > 0 ? (
              <div className="route-chips" aria-label="Affected routes">
                {routes.map((routePath) => (
                  <span key={routePath} className="route-chip">
                    {routePath}
                  </span>
                ))}
              </div>
            ) : null}
          </div>

          <div className="finding-badges">
            {actionability.activeTask ? (
              <Badge
                variant={actionability.activeTask.statusMeta.tone}
                pulsing={actionability.activeTask.statusMeta.pulsing}
                dot={!actionability.activeTask.statusMeta.pulsing}
              >
                {actionability.activeTask.roleLabel}: {actionability.activeTask.statusMeta.label}
              </Badge>
            ) : null}
            {!isReferenceOnly && revisions > 0 ? (
              <Badge variant="neutral" className="rs-tabular">
                {revisions} {revisions === 1 ? "revision" : "revisions"}
              </Badge>
            ) : null}
            {isReferenceOnly ? (
              <Badge variant="info">Reference Only</Badge>
            ) : (
              <Badge variant={statusMeta.tone}>{statusMeta.label}</Badge>
            )}
          </div>
        </div>
      </header>

      <div className="finding-narrative">
        <div>
          <span className="narrative-label">Observed Issue</span>
          <p className="narrative-text">{finding.issue || "No issue description provided."}</p>
        </div>
        <div>
          <span className="narrative-label">User &amp; Conversion Impact</span>
          <p className="narrative-text">{finding.impact || "No impact summary provided."}</p>
        </div>
      </div>

      <div className="finding-body">
        {!isReferenceOnly && (finding.qa || finding.status === "passed" || isEscalated || historyList.length > 0) ? (
          <section
            className={`qa-box ${finding.status === "passed" ? "is-passed" : ""} ${isEscalated ? "is-escalated" : ""}`}
            aria-label="QA and revision history"
          >
            <div className="qa-head">
              <span>
                {isEscalated ? "Escalated QA Feedback" : "QA & Revision History"}
                {finding.selectedOptionId ? ` · Selected option: ${committedOption?.title || finding.selectedOptionId}` : ""}
              </span>
              <span className="section-meta rs-tabular">Rev #{revisions}</span>
            </div>
            {finding.qa ? (
              <p className="qa-text">
                {typeof finding.qa === "string" ? finding.qa : JSON.stringify(finding.qa, null, 2)}
              </p>
            ) : (
              <p className="qa-text">
                {finding.status === "passed"
                  ? "QA checks passed after applying the selected option."
                  : isEscalated
                    ? "Escalated during QA. Review the feedback and request another revision to generate new options."
                    : "Revision history recorded."}
              </p>
            )}
            {historyList.length > 0 ? (
              <ul className="guide-list">
                {historyList.map((entry, idx) => {
                  if (typeof entry === "string") {
                    return <li key={idx}>{entry}</li>;
                  }
                  const parts = [
                    entry?.revision != null ? `Rev #${entry.revision}` : null,
                    entry?.status || entry?.action || null,
                    entry?.feedback || entry?.qa || null,
                    entry?.createdAt ? formatTimestamp(entry.createdAt) : null,
                  ].filter(Boolean);
                  return <li key={idx}>{parts.join(" — ")}</li>;
                })}
              </ul>
            ) : null}
          </section>
        ) : null}

        {!isReferenceOnly ? (
          options.length > 0 ? (
            <div>
              <span className="narrative-label">Proposed Options ({options.length})</span>
              <div
                className="options-grid"
                role="radiogroup"
                aria-label={`Options for ${finding.section || finding.id}`}
              >
                {options.map((opt, optIdx) => {
                  const isSelected = opt.id === effectiveOptionId;
                  const isCommitted = opt.id === finding.selectedOptionId;
                  const refCount = Array.isArray(opt.references) ? opt.references.length : 0;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      className={`option-card ${isSelected ? "is-selected" : ""}`}
                      onClick={() => onPickOption(job.id, finding.id, opt.id)}
                      onKeyDown={(e) => handleOptionKeyDown(e, optIdx)}
                    >
                      <div className="option-card-top">
                        <span className="option-card-title">{opt.title || opt.id}</span>
                        {isCommitted ? <Badge variant="ok">Committed</Badge> : null}
                      </div>
                      <p className="option-card-rationale">{opt.rationale || "No rationale provided."}</p>
                      {refCount > 0 ? (
                        <span className="rs-option-meta">
                          <Link2 className="ui-icon-xs" aria-hidden="true" />
                          <span>
                            {refCount} {refCount === 1 ? "reference" : "references"}
                          </span>
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <p className="muted-empty">
              {jobActive
                ? "Workers are preparing replacement options for this finding…"
                : "No replacement options generated for this finding yet."}
            </p>
          )
        ) : null}

        {!isReferenceOnly && activeOption ? <OptionReferencesSection option={activeOption} /> : null}

        <ArtifactCompare
          jobId={job.id}
          finding={finding}
          activeOption={isReferenceOnly ? null : activeOption}
          referenceOnly={isReferenceOnly}
        />

        {isReferenceOnly ? (
          <p className="muted-empty">{actionability.reason}</p>
        ) : actionability.canDecide ? (
          <div className="decision-dock">
            {localError ? (
              <Alert variant="destructive" role="alert">
                <div className="ui-alert-body-wrap">
                  <AlertCircle className="ui-icon-sm" aria-hidden="true" />
                  <div>
                    <AlertTitle>Could not apply decision</AlertTitle>
                    <AlertDescription>{localError}</AlertDescription>
                  </div>
                </div>
              </Alert>
            ) : null}

            {jobActive && actionability.stateKind === "ready" ? (
              <p className="muted-empty" role="status">
                Ready for review now — you can decide on this finding while unrelated workers finish.
              </p>
            ) : null}

            <div>
              <Label htmlFor={`feedback-${finding.id}`}>
                {isEscalated ? "Feedback for new options" : "Reviewer note / revision feedback"}
              </Label>
              <Textarea
                id={`feedback-${finding.id}`}
                rows={2}
                value={feedback || ""}
                onChange={(e) => onFeedbackChange(job.id, finding.id, e.target.value)}
                placeholder={
                  isEscalated
                    ? "Describe what the next revision should fix based on the escalated QA feedback…"
                    : "Optional guidance when approving, keeping, or requesting another revision…"
                }
                disabled={isBusy}
              />
            </div>

            <div className="decision-buttons">
              {actionability.canApprove ? (
                <Button
                  variant="success"
                  disabled={isBusy || !effectiveOptionId}
                  onClick={() => trigger("approve")}
                >
                  {isBusy ? (
                    <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                  ) : (
                    <Check className="ui-icon-xs" aria-hidden="true" />
                  )}
                  <span>
                    {isBusy
                      ? "Submitting…"
                      : `Approve${activeOption?.title ? `: ${activeOption.title}` : " Option"}`}
                  </span>
                </Button>
              ) : null}
              {actionability.canRequestAnother ? (
                <Button variant="primary" disabled={isBusy} onClick={() => trigger("another")}>
                  {isBusy ? (
                    <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                  ) : (
                    <RotateCcw className="ui-icon-xs" aria-hidden="true" />
                  )}
                  <span>{isBusy ? "Submitting…" : "Request Another"}</span>
                </Button>
              ) : null}
              {actionability.canKeep ? (
                <Button variant="outline" disabled={isBusy} onClick={() => trigger("keep")}>
                  Keep Current
                </Button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="decision-dock">
            {localError ? (
              <Alert variant="destructive" role="alert">
                <div className="ui-alert-body-wrap">
                  <AlertCircle className="ui-icon-sm" aria-hidden="true" />
                  <div>
                    <AlertTitle>Could not apply decision</AlertTitle>
                    <AlertDescription>{localError}</AlertDescription>
                  </div>
                </div>
              </Alert>
            ) : null}

            <div className="rs-decision-status" role="status">
              <div className="rs-decision-status-copy">
                {finding.status === "passed" || finding.status === "approved" || finding.status === "kept" ? (
                  <CheckCircle2 className="ui-icon-sm" aria-hidden="true" />
                ) : null}
                <span>
                  {actionability.reason ||
                    (finding.status === "approved"
                      ? `Approved${committedOption?.title ? `: ${committedOption.title}` : ""}.`
                      : finding.status === "kept"
                        ? "Decision recorded: keeping current implementation."
                        : finding.status === "passed"
                          ? "Approved option verified and passed QA."
                          : "Decision controls are currently paused for this finding.")}
                </span>
              </div>
              <Badge variant={statusMeta.tone}>{statusMeta.label}</Badge>
            </div>

            {actionability.canReviseInReview ? (
              <Collapsible open={reviseOpen} onOpenChange={setReviseOpen} className="rs-revise-collapse">
                <CollapsibleTrigger className="rs-revise-trigger">
                  <ChevronDown
                    className={`ui-icon-xs rs-chevron ${reviseOpen ? "is-open" : ""}`}
                    aria-hidden="true"
                  />
                  <span>Change decision before completion</span>
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <div>
                      <Label htmlFor={`feedback-revise-${finding.id}`}>Revision feedback (optional)</Label>
                      <Textarea
                        id={`feedback-revise-${finding.id}`}
                        rows={2}
                        value={feedback || ""}
                        onChange={(e) => onFeedbackChange(job.id, finding.id, e.target.value)}
                        placeholder="Optional note for changing your decision or requesting another option…"
                        disabled={isBusy}
                      />
                    </div>
                    <div className="decision-buttons">
                      {options.length > 0 ? (
                        <Button
                          variant="success"
                          size="sm"
                          disabled={isBusy || !effectiveOptionId}
                          onClick={() => trigger("approve")}
                        >
                          {isBusy
                            ? "Submitting…"
                            : `Approve${activeOption?.title ? `: ${activeOption.title}` : " Option"}`}
                        </Button>
                      ) : null}
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={isBusy}
                        onClick={() => trigger("another")}
                      >
                        {isBusy ? "Submitting…" : "Request Another"}
                      </Button>
                      <Button variant="outline" size="sm" disabled={isBusy} onClick={() => trigger("keep")}>
                        Keep Current
                      </Button>
                    </div>
                  </div>
                </CollapsibleContent>
              </Collapsible>
            ) : null}
          </div>
        )}
      </div>
    </Card>
  );
}

export default function FindingWorkspace({
  job,
  busyFindingIds = [],
  pickedOptionsByKey = {},
  feedbackByKey = {},
  jumpTarget = null,
  onPickOption,
  onFeedbackChange,
  onAction,
}) {
  const [filter, setFilter] = useState("all");
  const [highlightedFindingId, setHighlightedFindingId] = useState(null);
  const findings = Array.isArray(job?.findings) ? job.findings : [];

  const readyCount = useMemo(
    () => findings.filter((f) => isFindingReadyForReview(f, job)).length,
    [findings, job],
  );
  const needsDecisionCount = useMemo(
    () => findings.filter((f) => !f?.referenceOnly && (f?.status === "pending" || f?.status === "escalated")).length,
    [findings],
  );
  const resolvedCount = useMemo(
    () =>
      findings.filter(
        (f) => !f?.referenceOnly && (f?.status === "approved" || f?.status === "kept" || f?.status === "passed"),
      ).length,
    [findings],
  );

  const showDistinctReadyFilter = readyCount > 0 && readyCount !== needsDecisionCount;
  const effectiveFilter = filter === "ready" && !showDistinctReadyFilter ? "needs-decision" : filter;

  const filtered = useMemo(() => {
    if (effectiveFilter === "ready") {
      return findings.filter((f) => isFindingReadyForReview(f, job));
    }
    if (effectiveFilter === "needs-decision") {
      return findings.filter((f) => !f?.referenceOnly && (f?.status === "pending" || f?.status === "escalated"));
    }
    if (effectiveFilter === "resolved") {
      return findings.filter(
        (f) => !f?.referenceOnly && (f?.status === "approved" || f?.status === "kept" || f?.status === "passed"),
      );
    }
    return findings;
  }, [findings, effectiveFilter, job]);

  // Handle explicit one-click jump without ever hijacking scroll on routine polls
  useEffect(() => {
    if (!jumpTarget?.findingId) return;
    const targetId = jumpTarget.findingId;
    const isVisible = filtered.some((f) => f?.id === targetId);
    if (!isVisible && filter !== "all") {
      setFilter("all");
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      const cardEl = document.getElementById(`finding-card-${targetId}`);
      const headingEl = document.getElementById(`finding-title-${targetId}`);
      if (cardEl) {
        const reduced =
          typeof window.matchMedia === "function" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        cardEl.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
      }
      if (headingEl) {
        headingEl.focus({ preventScroll: true });
      }
      setHighlightedFindingId(targetId);
    });

    const clearTimer = window.setTimeout(() => {
      setHighlightedFindingId((prev) => (prev === targetId ? null : prev));
    }, 1800);

    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(clearTimer);
    };
  }, [jumpTarget, filter, filtered]);

  if (findings.length === 0) {
    return (
      <Card className="panel-pad">
        <h2 style={{ marginTop: 0, fontSize: 17 }}>Findings Queue</h2>
        <p className="muted-empty">
          {isJobActive(job?.status)
            ? "Codex workers are capturing views and preparing findings with before/after options…"
            : "No findings are attached to this job yet."}
        </p>
      </Card>
    );
  }

  return (
    <section aria-label="Findings review queue">
      <div className="findings-toolbar">
        <div className="filter-pills" role="group" aria-label="Filter findings">
          <button
            type="button"
            className="filter-btn rs-tabular"
            aria-pressed={effectiveFilter === "all"}
            onClick={() => setFilter("all")}
          >
            All ({findings.length})
          </button>
          {showDistinctReadyFilter ? (
            <button
              type="button"
              className="filter-btn rs-tabular"
              aria-pressed={effectiveFilter === "ready"}
              onClick={() => setFilter("ready")}
            >
              Ready Now ({readyCount})
            </button>
          ) : null}
          <button
            type="button"
            className="filter-btn rs-tabular"
            aria-pressed={effectiveFilter === "needs-decision"}
            onClick={() => setFilter("needs-decision")}
          >
            Needs Decision ({needsDecisionCount})
          </button>
          <button
            type="button"
            className="filter-btn rs-tabular"
            aria-pressed={effectiveFilter === "resolved"}
            onClick={() => setFilter("resolved")}
          >
            Resolved ({resolvedCount})
          </button>
        </div>
        <span className="section-meta rs-tabular">
          Showing {filtered.length} of {findings.length}
        </span>
      </div>

      {filtered.length === 0 ? (
        <Card className="panel-pad">
          <p className="muted-empty">No findings match the current filter.</p>
        </Card>
      ) : (
        <div className="findings-stack">
          {filtered.map((finding, idx) => {
            const key = `${job.id}:${finding.id}`;
            return (
              <FindingCard
                key={finding.id || idx}
                job={job}
                finding={finding}
                index={idx}
                isBusy={busyFindingIds.includes(finding.id)}
                isHighlighted={highlightedFindingId === finding.id}
                pickedOptionId={pickedOptionsByKey[key] || ""}
                feedback={feedbackByKey[key] || ""}
                onPickOption={onPickOption}
                onFeedbackChange={onFeedbackChange}
                onAction={onAction}
              />
            );
          })}
        </div>
      )}
    </section>
  );
}
