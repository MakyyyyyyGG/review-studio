"use client";

import { useMemo, useState } from "react";
import { parseUnifiedDiff } from "./studio-helpers.js";

function CopyButton({ text, label }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    if (!text || typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }

  return (
    <button type="button" className="btn btn-sm" onClick={handleCopy} disabled={!text}>
      {copied ? "Copied" : label}
    </button>
  );
}

export default function DiffPanel({ job }) {
  const parsed = useMemo(() => parseUnifiedDiff(job?.diff || ""), [job?.diff]);
  const [collapsed, setCollapsed] = useState({});

  function toggleFile(name) {
    setCollapsed((prev) => ({ ...prev, [name]: !prev[name] }));
  }

  return (
    <section aria-label="Reviewable diff and git checkout">
      <div className="checkout-strip">
        <div className="checkout-card">
          <div>
            <span className="checkout-label">Review Branch</span>
            <span className="checkout-value">{job?.branch || "Not created yet"}</span>
          </div>
          {job?.branch ? <CopyButton text={job.branch} label="Copy" /> : null}
        </div>

        <div className="checkout-card">
          <div>
            <span className="checkout-label">Checkout Location / Command</span>
            <span className="checkout-value">{job?.checkout || "Pending branch checkout"}</span>
          </div>
          {job?.checkout ? <CopyButton text={job.checkout} label="Copy" /> : null}
        </div>
      </div>

      <div className="panel panel-pad">
        <div className="section-heading">
          <h2>Unified Diff</h2>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            {parsed.files.length > 0 ? (
              <span className="diff-stats">
                <span>
                  {parsed.files.length} {parsed.files.length === 1 ? "file" : "files"}
                </span>
                <span className="diff-stat-add">+{parsed.additions}</span>
                <span className="diff-stat-del">-{parsed.deletions}</span>
              </span>
            ) : null}
            {job?.diff ? <CopyButton text={job.diff} label="Copy Full Diff" /> : null}
          </div>
        </div>

        {parsed.files.length === 0 ? (
          <p className="muted-empty">
            No diff is available yet. Once you approve options and Codex CLI applies and verifies them, the reviewable
            git patch will appear here.
          </p>
        ) : (
          <div className="diff-file-list">
            {parsed.files.map((file, fileIdx) => {
              const key = `${file.name}-${fileIdx}`;
              const isCollapsed = Boolean(collapsed[key]);
              return (
                <div key={key} className="diff-file">
                  <button
                    type="button"
                    className="diff-file-head"
                    aria-expanded={!isCollapsed}
                    onClick={() => toggleFile(key)}
                  >
                    <span className="diff-file-name">
                      {isCollapsed ? "▸" : "▾"} {file.name}
                    </span>
                    <span className="diff-stats">
                      <span className="diff-stat-add">+{file.additions}</span>
                      <span className="diff-stat-del">-{file.deletions}</span>
                    </span>
                  </button>

                  {!isCollapsed ? (
                    <pre className="diff-code">
                      {file.lines.map((line, lineIdx) => (
                        <span key={lineIdx} className={`diff-line diff-line-${line.kind}`}>
                          {line.text || " "}
                        </span>
                      ))}
                    </pre>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
