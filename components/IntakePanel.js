"use client";

import { useState } from "react";
import { AlertCircle, ChevronDown, Link2, Plus, Trash2 } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert.js";
import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui/collapsible.js";
import { Input } from "./ui/input.js";
import { Label } from "./ui/label.js";
import {
  MAX_REFERENCE_URLS,
  classifyReferenceUrl,
  validateIntakeInput,
} from "./studio-helpers.js";

export default function IntakePanel({ onCreated, onCancel, hasExistingJobs }) {
  const [repo, setRepo] = useState("");
  const [url, setUrl] = useState("");
  const [referenceInputs, setReferenceInputs] = useState([""]);
  const [setupOpen, setSetupOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  function handleReferenceChange(idx, nextValue) {
    setReferenceInputs((prev) => prev.map((val, i) => (i === idx ? nextValue : val)));
  }

  function handleAddReferenceSlot() {
    setReferenceInputs((prev) => (prev.length >= MAX_REFERENCE_URLS ? prev : [...prev, ""]));
  }

  function handleRemoveReferenceSlot(idx) {
    setReferenceInputs((prev) => {
      if (prev.length <= 1) return [""];
      return prev.filter((_, i) => i !== idx);
    });
  }

  async function handleSubmit(event) {
    event.preventDefault();
    setError("");

    const nonEmptyRefs = referenceInputs.map((v) => v.trim()).filter(Boolean);
    const check = validateIntakeInput({
      repo,
      url,
      ...(nonEmptyRefs.length > 0 ? { referenceUrls: nonEmptyRefs } : {}),
    });
    if (!check.valid) {
      setError(check.error);
      return;
    }

    const requestBody = {
      repo: check.repo,
      url: check.url,
      ...(Array.isArray(check.referenceUrls) && check.referenceUrls.length > 0
        ? { referenceUrls: check.referenceUrls }
        : {}),
    };

    setSubmitting(true);
    try {
      const response = await fetch("/api/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(payload?.error || `Could not start review job (HTTP ${response.status}).`);
        return;
      }

      if (!payload?.job) {
        setError("Server responded without a job record.");
        return;
      }

      setRepo("");
      setUrl("");
      setReferenceInputs([""]);
      onCreated(payload.job);
    } catch (err) {
      setError(err?.message || "Network error while contacting Review Studio backend.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section aria-labelledby="intake-heading" className="intake-layout">
      <Card className="panel-pad">
        <h1 id="intake-heading" className="intake-heading">
          Start a review
        </h1>
        <p className="intake-lead">
          Audit a live site and prepare reviewable fixes on an isolated git branch.
        </p>

        {error ? (
          <Alert variant="destructive" role="alert">
            <div className="ui-alert-body-wrap">
              <AlertCircle className="ui-icon-sm" aria-hidden="true" />
              <div>
                <AlertTitle>Preflight / intake blocked</AlertTitle>
                <AlertDescription>{error}</AlertDescription>
              </div>
            </div>
          </Alert>
        ) : null}

        <form onSubmit={handleSubmit} noValidate>
          <div className="field-group">
            <Label htmlFor="intake-repo">Repository</Label>
            <Input
              id="intake-repo"
              name="repo"
              type="text"
              className="field-input-mono"
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
              placeholder="https://github.com/org/site.git or C:\path\to\repo"
              autoComplete="off"
              disabled={submitting}
              required
            />
            <p className="field-hint">Local git path or trusted HTTPS Git URL.</p>
          </div>

          <div className="field-group">
            <Label htmlFor="intake-url">Live site URL</Label>
            <Input
              id="intake-url"
              name="url"
              type="url"
              className="field-input-mono"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://example.com or http://127.0.0.1:4173"
              autoComplete="off"
              disabled={submitting}
              required
            />
            <p className="field-hint">Public site baseline or local fixture URL.</p>
          </div>

          <div className="rs-inspiration-box">
            <div className="rs-inspiration-head">
              <Label htmlFor="intake-ref-0" style={{ marginBottom: 0 }}>
                <Link2
                  className="ui-icon-xs"
                  style={{ display: "inline", verticalAlign: "-2px", marginRight: 5 }}
                  aria-hidden="true"
                />
                Inspiration links
              </Label>
              <Badge variant="outline" className="rs-tabular">
                Optional · max {MAX_REFERENCE_URLS}
              </Badge>
            </div>
            <p className="field-hint" style={{ marginTop: 0 }}>
              Public Figma design/community files, official Framer gallery entries, or Awwwards /sites/ URLs.
            </p>

            <div className="rs-inspiration-rows">
              {referenceInputs.map((refVal, idx) => {
                const trimmed = refVal.trim();
                const classified = trimmed ? classifyReferenceUrl(trimmed) : null;
                return (
                  <div key={idx} className="rs-inspiration-row">
                    <div className="rs-inspiration-input-wrap">
                      <Input
                        id={`intake-ref-${idx}`}
                        name={`referenceUrl-${idx}`}
                        type="url"
                        className="field-input-mono"
                        value={refVal}
                        onChange={(e) => handleReferenceChange(idx, e.target.value)}
                        placeholder={
                          idx === 0
                            ? "https://www.awwwards.com/sites/... or figma.com/design/..."
                            : "https://www.framer.com/community/gallery/..."
                        }
                        aria-label={`Inspiration link ${idx + 1}`}
                        autoComplete="off"
                        disabled={submitting}
                      />
                    </div>
                    {classified?.valid ? <Badge variant="ok">{classified.source}</Badge> : null}
                    {referenceInputs.length > 1 || trimmed ? (
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => handleRemoveReferenceSlot(idx)}
                        disabled={submitting}
                        aria-label={`Remove inspiration link ${idx + 1}`}
                      >
                        <Trash2 className="ui-icon-xs" aria-hidden="true" />
                      </Button>
                    ) : null}
                  </div>
                );
              })}
            </div>

            {referenceInputs.length < MAX_REFERENCE_URLS ? (
              <div className="rs-inspiration-footer">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleAddReferenceSlot}
                  disabled={submitting}
                >
                  <Plus className="ui-icon-xs" aria-hidden="true" />
                  <span>
                    Add link ({referenceInputs.length}/{MAX_REFERENCE_URLS})
                  </span>
                </Button>
              </div>
            ) : null}
          </div>

          <div className="intake-actions">
            <Button type="submit" variant="primary" disabled={submitting}>
              {submitting ? "Starting review…" : "Launch Review Job"}
            </Button>
            {hasExistingJobs && onCancel ? (
              <Button variant="outline" onClick={onCancel} disabled={submitting}>
                Cancel
              </Button>
            ) : null}
          </div>
        </form>
      </Card>

      <Collapsible open={setupOpen} onOpenChange={setSetupOpen} className="rs-setup-card">
        <CollapsibleTrigger className="rs-setup-trigger">
          <span>Setup &amp; local fixture help</span>
          <ChevronDown className={`ui-icon-xs rs-chevron ${setupOpen ? "is-open" : ""}`} aria-hidden="true" />
        </CollapsibleTrigger>
        <CollapsibleContent className="rs-setup-content">
          <ul className="guide-list">
            <li>
              Sign in once with <span className="code-inline">codex login</span> (local CLI orchestration using your
              ChatGPT subscription; no API tokens stored).
            </li>
            <li>
              Optional acceptance target: copy <span className="code-inline">fixture/demo-client</span>, initialize git,
              and run <span className="code-inline">node server.mjs</span> (see{" "}
              <span className="code-inline">README.md</span>).
            </li>
          </ul>
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}
