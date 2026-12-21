
// src/components/LiveClassView.tsx
// ─────────────────────────────────────────────────────────────────────────────
// LIVE CLASS CONTENT VIEW
//
// Renders only the presented material.
//
// Supported:
//   PDF                       → Inline PDF viewer with synchronized page
//   Images                    → Responsive contained image
//   Video                     → Native video player
//   Audio                     → Native audio player
//   Word / PowerPoint / Excel → Microsoft Office web viewer
//   Unsupported files         → Screen-share fallback
//
// STABILITY IMPROVEMENTS:
//   - No moving loading bar.
//   - No pulsing screen-share indicator.
//   - No unnecessary component rerenders when material is unchanged.
//   - PDF viewer updates only when its material or page changes.
//   - Screen-share video remains contained within its pane.
//   - Video tracks are cloned for local display and cleaned up.
//
// BACKWARD COMPATIBILITY:
//   Existing material and page props remain unchanged.
//   Screen-share props remain optional.
// ─────────────────────────────────────────────────────────────────────────────

import { memo, useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type { CourseMaterial } from "../types";

// ─────────────────────────────────────────────────────────────────────────────
// MATERIAL DESIGN 3
// ─────────────────────────────────────────────────────────────────────────────

const C = {
  primary: "#0B57D0",
  primaryContainer: "#D3E3FD",
  onPrimaryContainer: "#041E49",
  surface: "#FFFFFF",
  onSurface: "#1F1F1F",
  onSurfaceVariant: "#444746",
  surfaceVariant: "#E9EEF6",
  outlineVariant: "#C4C7C5",
  error: "#B3261E",
};

const FONT =
  "'Google Sans', 'Roboto', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

// ─────────────────────────────────────────────────────────────────────────────
// FILE CLASSIFICATION
// ─────────────────────────────────────────────────────────────────────────────

const OFFICE_TYPE_RE =
  /(powerpoint|presentation|msword|wordprocessing|spreadsheet|excel|officedocument)/i;

const OFFICE_NAME_RE = /\.(pptx?|docx?|xlsx?)$/i;
const PDF_NAME_RE = /\.pdf$/i;
const IMAGE_NAME_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;
const VIDEO_NAME_RE = /\.(mp4|webm|ogg|mov|m4v)$/i;
const AUDIO_NAME_RE = /\.(mp3|wav|ogg|m4a|aac|flac|opus)$/i;

function isHttpUrl(u?: string | null): boolean {
  return !!u && /^https?:\/\//i.test(u);
}

function hasUrl(u?: string | null): boolean {
  return !!u && u.trim().length > 0;
}

type Kind =
  | "pdf"
  | "image"
  | "video"
  | "audio"
  | "office"
  | "none";

function classify(m: CourseMaterial | null): Kind {
  if (!m) return "none";

  const type = String(m.fileType ?? "").toLowerCase();
  const name = String(m.fileName ?? "").toLowerCase();

  if (type.includes("pdf") || PDF_NAME_RE.test(name)) {
    return "pdf";
  }

  if (type.startsWith("image/") || IMAGE_NAME_RE.test(name)) {
    return "image";
  }

  if (type.startsWith("video/") || VIDEO_NAME_RE.test(name)) {
    return "video";
  }

  if (type.startsWith("audio/") || AUDIO_NAME_RE.test(name)) {
    return "audio";
  }

  if (OFFICE_TYPE_RE.test(type) || OFFICE_NAME_RE.test(name)) {
    return "office";
  }

  return "none";
}

// ─────────────────────────────────────────────────────────────────────────────
// SHARED PLACEHOLDER
// ─────────────────────────────────────────────────────────────────────────────

function Placeholder({
  icon,
  message,
  shareAction,
}: {
  icon: ReactNode;
  message: string;
  shareAction?: {
    label: string;
    onClick: () => void;
    busy?: boolean;
  };
}) {
  return (
    <div
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 12,
        padding: 24,
        textAlign: "center",
        minWidth: 0,
        minHeight: 0,
        boxSizing: "border-box",
      }}
    >
      <div
        style={{
          width: 56,
          height: 56,
          borderRadius: 18,
          background: C.surfaceVariant,
          color: C.onSurfaceVariant,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        {icon}
      </div>

      <p
        style={{
          margin: 0,
          fontSize: 13.5,
          fontWeight: 500,
          color: C.onSurfaceVariant,
          maxWidth: 380,
          lineHeight: 1.55,
        }}
      >
        {message}
      </p>

      {shareAction && (
        <button
          type="button"
          onClick={shareAction.onClick}
          disabled={shareAction.busy}
          style={{
            marginTop: 4,
            display: "inline-flex",
            alignItems: "center",
            gap: 8,
            padding: "10px 18px",
            borderRadius: 999,
            border: "none",
            background: shareAction.busy
              ? C.surfaceVariant
              : C.primary,
            color: shareAction.busy
              ? C.onSurfaceVariant
              : "#FFFFFF",
            fontSize: 13.5,
            fontWeight: 600,
            cursor: shareAction.busy ? "default" : "pointer",
            boxShadow: shareAction.busy
              ? "none"
              : "0 1px 2px rgba(11,87,208,0.25), 0 2px 6px rgba(11,87,208,0.18)",
            opacity: shareAction.busy ? 0.7 : 1,
          }}
        >
          <ShareIcon />
          {shareAction.busy ? "Starting…" : shareAction.label}
        </button>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// STATIC LOADING INDICATOR
// ─────────────────────────────────────────────────────────────────────────────

function LinearProgress() {
  return (
    <div
      role="progressbar"
      aria-label="Loading material"
      style={{
        height: 3,
        background: C.surfaceVariant,
        borderRadius: 2,
        overflow: "hidden",
        flexShrink: 0,
      }}
    >
      <div
        style={{
          width: "40%",
          height: "100%",
          borderRadius: 2,
          background: C.primary,
        }}
      />
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// PDF PANE
// ─────────────────────────────────────────────────────────────────────────────

function PdfPane({
  material,
  page,
}: {
  material: CourseMaterial;
  page: number;
}) {
  const [src, setSrc] = useState("");
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    let objectUrl: string | null = null;

    const url = String(material.fileUrl ?? "");

    setSrc("");
    setFailed(false);
    setLoading(true);

    async function preparePdf() {
      if (!hasUrl(url)) {
        if (alive) {
          setLoading(false);
          setFailed(true);
        }
        return;
      }

      try {
        let base = url;

        if (url.startsWith("data:")) {
          const response = await fetch(url);

          if (!response.ok) {
            throw new Error("Unable to load embedded PDF");
          }

          const blob = await response.blob();

          if (!alive) return;

          objectUrl = URL.createObjectURL(blob);
          base = objectUrl;
        }

        if (!alive) return;

        const safePage = Math.max(
          1,
          Number.isFinite(page) ? Math.floor(page) : 1
        );

        setSrc(
          `${base}#page=${safePage}&toolbar=0&navpanes=0`
        );
      } catch (error) {
        console.error(
          "[LiveClassView] PDF preparation failed:",
          error
        );

        if (alive) {
          setLoading(false);
          setFailed(true);
        }
      }
    }

    preparePdf();

    return () => {
      alive = false;

      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [material.id, material.fileUrl, page]);

  if (failed) {
    return (
      <Placeholder
        icon={<PageIcon />}
        message="This page needs its online copy — reconnect to display it."
      />
    );
  }

  return (
    <div
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
        minHeight: 0,
        overflow: "hidden",
        position: "relative",
      }}
    >
      {loading && <LinearProgress />}

      {src && (
        <iframe
          key={`${material.id}-${page}`}
          src={src}
          title="Page"
          onLoad={() => setLoading(false)}
          style={{
            flex: 1,
            width: "100%",
            height: "100%",
            minWidth: 0,
            minHeight: 0,
            border: "none",
            display: "block",
            background: C.surface,
          }}
        />
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// OFFICE PANE
// ─────────────────────────────────────────────────────────────────────────────

function OfficePane({
  material,
}: {
  material: CourseMaterial;
}) {
  const src = String(material.fileUrl ?? "");

  if (!isHttpUrl(src)) {
    return (
      <Placeholder
        icon={<PageIcon />}
        message="This page needs its online copy — reconnect to display it."
      />
    );
  }

  const embed =
    `https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(src)}`;

  return (
    <iframe
      key={`${material.id}-${src}`}
      src={embed}
      title="Page"
      allowFullScreen
      referrerPolicy="no-referrer-when-downgrade"
      style={{
        flex: 1,
        width: "100%",
        height: "100%",
        minWidth: 0,
        minHeight: 0,
        border: "none",
        display: "block",
        background: C.surface,
      }}
    />
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SCREEN-SHARE PANE
// ─────────────────────────────────────────────────────────────────────────────

function ScreenSharePane({
  stream,
  isHost,
  onRequestShare,
  shareBusy,
}: {
  stream: MediaStream | null;
  isHost: boolean;
  onRequestShare?: () => void;
  shareBusy?: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const el = videoRef.current;

    if (!el) return;

    let clonedTracks: MediaStreamTrack[] = [];

    if (stream) {
      try {
        clonedTracks = stream
          .getVideoTracks()
          .map((track) => track.clone());

        const videoOnlyStream = new MediaStream(clonedTracks);

        el.srcObject = videoOnlyStream;

        el.play().catch((error) => {
          console.warn(
            "[LiveClassView] Screen-share autoplay:",
            error
          );
        });
      } catch (error) {
        console.error(
          "[LiveClassView] Screen-share binding failed:",
          error
        );
      }
    }

    return () => {
      if (el) {
        el.pause();
        el.srcObject = null;
      }

      clonedTracks.forEach((track) => track.stop());
    };
  }, [stream]);

  if (!stream) {
    return (
      <Placeholder
        icon={<ScreenIcon />}
        message={
          isHost
            ? "This file can’t open in LiveClass. Share your screen so the class can see it from its own app — like Microsoft Teams."
            : "The trainer is about to share their screen to show this file."
        }
        shareAction={
          isHost && onRequestShare
            ? {
                label: "Share screen",
                onClick: onRequestShare,
                busy: shareBusy,
              }
            : undefined
        }
      />
    );
  }

  return (
    <div
      className="lcv-screen-share"
      style={{
        position: "absolute",
        inset: 0,
        width: "100%",
        height: "100%",
        background: "#000000",
        overflow: "hidden",
        minWidth: 0,
        minHeight: 0,
      }}
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        data-screen-share="true"
        aria-label="Shared screen"
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          maxWidth: "100%",
          maxHeight: "100%",
          objectFit: "contain",
          objectPosition: "center",
          background: "#000000",
          border: "none",
          transform: "none",
        }}
      />

      {/* STATIC LIVE INDICATOR */}

      <div
        style={{
          position: "absolute",
          top: 10,
          left: 10,
          display: "inline-flex",
          alignItems: "center",
          gap: 7,
          padding: "5px 11px",
          borderRadius: 999,
          background: "rgba(0,0,0,0.65)",
          color: "#FFFFFF",
          fontSize: 12,
          fontWeight: 600,
          backdropFilter: "blur(6px)",
          WebkitBackdropFilter: "blur(6px)",
          zIndex: 2,
          pointerEvents: "none",
        }}
      >
        <span
          style={{
            width: 7,
            height: 7,
            borderRadius: "50%",
            background: "#34C759",
          }}
        />
        Screen share
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// ICONS
// ─────────────────────────────────────────────────────────────────────────────

function PageIcon() {
  return (
    <svg
      width="26"
      height="26"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </svg>
  );
}

function SlideIcon() {
  return (
    <svg
      width="26"
      height="26"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2" y="4" width="20" height="14" rx="2" />
      <line x1="8" y1="21" x2="16" y2="21" />
      <line x1="12" y1="18" x2="12" y2="21" />
    </svg>
  );
}

function ShareIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2" y="4" width="20" height="13" rx="2" />
      <path d="M8 21h8M12 17v4" />
    </svg>
  );
}

function ScreenIcon() {
  return (
    <svg
      width="26"
      height="26"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2" y="4" width="20" height="13" rx="2" />
      <path d="M8 21h8M12 17v4" />
    </svg>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// STOP-SHARING CONTROL
// ─────────────────────────────────────────────────────────────────────────────

const stopPillStyle: CSSProperties = {
  position: "absolute",
  top: 10,
  right: 10,
  display: "inline-flex",
  alignItems: "center",
  gap: 7,
  padding: "6px 12px",
  borderRadius: 999,
  background: "#FF3B30",
  color: "#FFFFFF",
  border: "none",
  fontSize: 12.5,
  fontWeight: 600,
  cursor: "pointer",
  boxShadow: "0 2px 8px rgba(255,59,48,0.35)",
  zIndex: 5,
};

// ─────────────────────────────────────────────────────────────────────────────
// MAIN COMPONENT
// ─────────────────────────────────────────────────────────────────────────────

function LiveClassView({
  material,
  page = 1,
  screenShareStream = null,
  isHost = false,
  shareBusy = false,
  onRequestShare,
  onStopShare,
}: {
  material?: CourseMaterial | null;
  page?: number;
  screenShareStream?: MediaStream | null;
  isHost?: boolean;
  shareBusy?: boolean;
  onRequestShare?: () => void;
  onStopShare?: () => void;
}) {
  const m = material ?? null;
  const kind = classify(m);

  // Inline-renderable content takes priority over screen sharing.
  const officeHasUrl =
    kind === "office" && isHttpUrl(m?.fileUrl);

  // Unsupported files and Office files without public URLs
  // use the screen-share fallback.
  const showScreenShare =
    kind === "none" ||
    (kind === "office" && !officeHasUrl);

  const fileUrl = String(m?.fileUrl ?? "");
  const mediaHasUrl = hasUrl(fileUrl);

  return (
    <div
      className="live-class-content"
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        background: C.surface,
        minWidth: 0,
        minHeight: 0,
        width: "100%",
        height: "100%",
        fontFamily: FONT,
        position: "relative",
        overflow: "hidden",
        isolation: "isolate",
        boxSizing: "border-box",
      }}
    >
      {/* CONTAINMENT SAFEGUARDS */}

      <style>
        {`
          .live-class-content {
            contain: layout paint;
          }

          .live-class-content iframe {
            max-width: 100%;
          }

          .lcv-screen-share {
            position: absolute !important;
            inset: 0 !important;
            width: 100% !important;
            height: 100% !important;
            overflow: hidden !important;
            max-width: 100% !important;
            max-height: 100% !important;
          }

          .lcv-screen-share video,
          .live-class-content video[data-screen-share="true"] {
            position: absolute !important;
            inset: 0 !important;
            width: 100% !important;
            height: 100% !important;
            max-width: 100% !important;
            max-height: 100% !important;
            object-fit: contain !important;
            transform: none !important;
            -webkit-transform: none !important;
          }

          .live-class-content img {
            display: block;
          }

          .live-class-content * {
            box-sizing: border-box;
          }
        `}
      </style>

      {/* SCREEN SHARE FALLBACK */}

      {showScreenShare ? (
        <ScreenSharePane
          stream={screenShareStream ?? null}
          isHost={isHost}
          onRequestShare={onRequestShare}
          shareBusy={shareBusy}
        />
      ) : kind === "pdf" && m ? (
        <PdfPane
          material={m}
          page={page}
        />
      ) : kind === "image" && m ? (
        mediaHasUrl ? (
          <div
            style={{
              flex: 1,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              overflow: "hidden",
              padding: 12,
              minWidth: 0,
              minHeight: 0,
              background: C.surface,
            }}
          >
            <img
              src={fileUrl}
              alt="Page"
              draggable={false}
              style={{
                width: "100%",
                height: "100%",
                maxWidth: "100%",
                maxHeight: "100%",
                objectFit: "contain",
                borderRadius: 6,
              }}
            />
          </div>
        ) : (
          <Placeholder
            icon={<PageIcon />}
            message="This image is currently unavailable."
          />
        )
      ) : kind === "video" && m ? (
        mediaHasUrl ? (
          <div
            style={{
              flex: 1,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              background: "#000000",
              overflow: "hidden",
              minWidth: 0,
              minHeight: 0,
            }}
          >
            <video
              controls
              playsInline
              preload="metadata"
              src={fileUrl}
              style={{
                width: "100%",
                height: "100%",
                maxWidth: "100%",
                maxHeight: "100%",
                objectFit: "contain",
                background: "#000000",
              }}
            />
          </div>
        ) : (
          <Placeholder
            icon={<PageIcon />}
            message="This video is currently unavailable."
          />
        )
      ) : kind === "audio" && m ? (
        mediaHasUrl ? (
          <div
            style={{
              flex: 1,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: 24,
              minWidth: 0,
              minHeight: 0,
              overflow: "hidden",
            }}
          >
            <div
              style={{
                background: C.surfaceVariant,
                borderRadius: 24,
                padding: "28px 32px",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 18,
                boxShadow:
                  "0 1px 2px 0 rgba(0,0,0,0.10), 0 2px 6px rgba(0,0,0,0.07)",
                maxWidth: "100%",
                width: 420,
              }}
            >
              <SlideIcon />

              <audio
                controls
                preload="metadata"
                src={fileUrl}
                style={{
                  width: "100%",
                  maxWidth: 360,
                }}
              />
            </div>
          </div>
        ) : (
          <Placeholder
            icon={<SlideIcon />}
            message="This audio is currently unavailable."
          />
        )
      ) : kind === "office" && m ? (
        <OfficePane material={m} />
      ) : (
        <Placeholder
          icon={<PageIcon />}
          message={
            m
              ? "This page type is not shown in the live view yet."
              : "Nothing is being presented right now."
          }
        />
      )}

      {/* HOST-ONLY STOP SHARING CONTROL */}

      {isHost &&
        showScreenShare &&
        screenShareStream &&
        onStopShare && (
          <button
            type="button"
            onClick={onStopShare}
            style={stopPillStyle}
            title="Stop screen share"
            aria-label="Stop screen sharing"
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="currentColor"
              aria-hidden="true"
            >
              <rect
                x="6"
                y="6"
                width="12"
                height="12"
                rx="2"
              />
            </svg>

            Stop sharing
          </button>
        )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// MEMOIZATION
// Ignore parent polling rerenders when displayed content is unchanged.
// ─────────────────────────────────────────────────────────────────────────────

export default memo(
  LiveClassView,
  (previous, next) => {
    const previousMaterial = previous.material;
    const nextMaterial = next.material;

    return (
      previous.page === next.page &&
      previousMaterial?.id === nextMaterial?.id &&
      previousMaterial?.fileUrl === nextMaterial?.fileUrl &&
      previousMaterial?.fileType === nextMaterial?.fileType &&
      previousMaterial?.fileName === nextMaterial?.fileName &&
      previous.screenShareStream === next.screenShareStream &&
      previous.isHost === next.isHost &&
      previous.shareBusy === next.shareBusy &&
      previous.onRequestShare === next.onRequestShare &&
      previous.onStopShare === next.onStopShare
    );
  }
);
