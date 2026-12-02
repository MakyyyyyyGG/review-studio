"use client";

import { useEffect, useState } from "react";
import { Maximize2, RotateCcw } from "lucide-react";
import { Button } from "./ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.js";
import { buildArtifactUrl } from "./studio-helpers.js";

function MediaTile({ label, url, rawPath, kind, isMobile, onZoom }) {
  const [failed, setFailed] = useState(false);
  const [retrySeed, setRetrySeed] = useState(0);

  useEffect(() => {
    setFailed(false);
  }, [url]);

  const src = url ? (retrySeed > 0 ? `${url}${url.includes("?") ? "&" : "?"}t=${retrySeed}` : url) : null;

  return (
    <div className="artifact-frame">
      <div className="artifact-caption">
        <span>{label}</span>
        {url && kind === "image" && !failed ? (
          <Button variant="ghost" size="sm" onClick={() => onZoom({ label, url: src })}>
            <Maximize2 className="ui-icon-xs" aria-hidden="true" />
            <span>Expand</span>
          </Button>
        ) : null}
      </div>

      <div className={`artifact-media-box ${isMobile && kind === "image" ? "is-mobile" : ""}`}>
        {!src ? (
          <div className="artifact-placeholder">
            <span>No {kind === "video" ? "motion capture" : "screenshot"} recorded for this slot.</span>
          </div>
        ) : failed ? (
          <div className="artifact-placeholder" role="status">
            <span>Could not load artifact.</span>
            {rawPath ? <span className="code-inline">{rawPath}</span> : null}
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setFailed(false);
                setRetrySeed((n) => n + 1);
              }}
            >
              <RotateCcw className="ui-icon-xs" aria-hidden="true" />
              <span>Retry load</span>
            </Button>
          </div>
        ) : kind === "video" ? (
          <video
            key={src}
            className="artifact-video"
            controls
            playsInline
            preload="metadata"
            src={src}
            onError={() => setFailed(true)}
          >
            Your browser does not support embedded video playback.
          </video>
        ) : (
          <button
            type="button"
            className="artifact-img-btn"
            onClick={() => onZoom({ label, url: src })}
            aria-label={`Open full-size ${label}`}
          >
            <img
              className="artifact-img"
              src={src}
              alt={label}
              loading="lazy"
              onError={() => setFailed(true)}
            />
          </button>
        )}
      </div>
    </div>
  );
}

export default function ArtifactCompare({ jobId, finding, activeOption, referenceOnly = false }) {
  const hasBeforeVideo = Boolean(finding?.before?.video);
  const hasOptionVideo = !referenceOnly && Boolean(activeOption?.video);
  const hasAnyVideo = hasBeforeVideo || hasOptionVideo;

  const [viewport, setViewport] = useState("desktop");
  const [layoutMode, setLayoutMode] = useState("split");
  const [lightbox, setLightbox] = useState(null);

  useEffect(() => {
    if (viewport === "motion" && !hasAnyVideo) {
      setViewport("desktop");
    }
  }, [viewport, hasAnyVideo]);

  const rev = typeof finding?.revisions === "number" ? finding.revisions : 0;
  const mediaKind = viewport === "motion" ? "video" : "image";
  const keyName = viewport === "motion" ? "video" : viewport;

  const beforePath = finding?.before?.[keyName] || null;
  const optionPath = activeOption?.[keyName] || null;

  const beforeUrl = buildArtifactUrl(jobId, beforePath, rev);
  const optionUrl = buildArtifactUrl(jobId, optionPath, rev);

  const optionLabel = activeOption?.title ? `Option: ${activeOption.title}` : "Proposed Option";
  const effectiveLayout = referenceOnly ? "before" : layoutMode;
  const showBefore = effectiveLayout === "split" || effectiveLayout === "before";
  const showOption = !referenceOnly && (effectiveLayout === "split" || effectiveLayout === "option");

  return (
    <div className="compare-shell">
      <div className="compare-toolbar">
        <div className="segmented" role="group" aria-label="Viewport and motion switcher">
          <button
            type="button"
            className="segmented-btn"
            aria-pressed={viewport === "desktop"}
            onClick={() => setViewport("desktop")}
          >
            Desktop
          </button>
          <button
            type="button"
            className="segmented-btn"
            aria-pressed={viewport === "mobile"}
            onClick={() => setViewport("mobile")}
          >
            Mobile
          </button>
          {hasAnyVideo ? (
            <button
              type="button"
              className="segmented-btn"
              aria-pressed={viewport === "motion"}
              onClick={() => setViewport("motion")}
            >
              Motion Video
            </button>
          ) : null}
        </div>

        {!referenceOnly ? (
          <div className="segmented" role="group" aria-label="Comparison layout">
            <button
              type="button"
              className="segmented-btn"
              aria-pressed={layoutMode === "split"}
              onClick={() => setLayoutMode("split")}
            >
              Side-by-Side
            </button>
            <button
              type="button"
              className="segmented-btn"
              aria-pressed={layoutMode === "before"}
              onClick={() => setLayoutMode("before")}
            >
              Before
            </button>
            <button
              type="button"
              className="segmented-btn"
              aria-pressed={layoutMode === "option"}
              onClick={() => setLayoutMode("option")}
            >
              Option
            </button>
          </div>
        ) : null}
      </div>

      <div className={`compare-stage ${effectiveLayout !== "split" ? "is-single" : ""}`}>
        {showBefore ? (
          <MediaTile
            label={`Before (${viewport})`}
            url={beforeUrl}
            rawPath={beforePath}
            kind={mediaKind}
            isMobile={viewport === "mobile"}
            onZoom={setLightbox}
          />
        ) : null}

        {showOption ? (
          <MediaTile
            label={`${optionLabel} (${viewport})`}
            url={optionUrl}
            rawPath={optionPath}
            kind={mediaKind}
            isMobile={viewport === "mobile"}
            onZoom={setLightbox}
          />
        ) : null}
      </div>

      <Dialog open={Boolean(lightbox)} onOpenChange={(open) => (!open ? setLightbox(null) : null)}>
        {lightbox ? (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{lightbox.label}</DialogTitle>
              <DialogDescription>Full-size captured screenshot preview. Press Escape to close.</DialogDescription>
            </DialogHeader>
            <div className="lightbox-stage">
              <img className="lightbox-img" src={lightbox.url} alt={lightbox.label} />
            </div>
          </DialogContent>
        ) : null}
      </Dialog>
    </div>
  );
}
