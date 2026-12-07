// src/components/LiveClassView.tsx
// ─────────────────────────────────────────────────────────────────────────────
// The live-class CONTENT window. Renders ONLY the material itself — by
// design it shows NO material/document title and NO "Open PDF / Open PPT"-
// style links or buttons anywhere: the classroom chrome (app bar, page
// pill) already says where you are, and the viewer's own file-name header
// is hidden where the browser allows it (Chrome's built-in PDF viewer
// honors #toolbar=0, which is what kept displaying the document name
// inside the classroom).
//
// Rendering map:
//   PDF    → inline viewer, jumps to props.page (#page=N) so trainer and
//            trainees all sit on the same page (the trainer's stepper
//            pushes live_presentations.current_page)
//   image / video / audio → native elements, contained
//   Word / PowerPoint / Excel → Microsoft's Office web viewer (needs the
//            file's public http URL; embedded base64 copies cannot be
//            fetched by that service)
//   anything else / no URL → SCREEN-SHARE FALLBACK (Teams-style):
//            when the host is sharing their screen (props.screenShareStream),
//            the live screen track is shown in place of the file; otherwise
//            a neutral placeholder invites the host to start a screen share
//            so the file can be shown from its native app. This is how files
//            that LiveClass can't open (.psd, .fig, .dwg, .zip, …) are shown
//            to the class — just like Microsoft Teams.
//
// IMPORTANT — containment: every pane (pdf / image / video / audio / office
// / screen-share) is strictly clipped to this component's box. The shared
// screen is pinned with position:absolute + overflow:hidden so its intrinsic
// resolution (often 1920×1080+) can never push the flex layout and break out
// over the classroom chrome (app bar, sidebar, chat, AV bar). It behaves
// exactly like the uploaded materials — it lives inside the content area
// only.
//
// Drop-in compatible with the previous component: the two original props
// (material, page) are unchanged; screenShareStream and onRequestShare are
// optional and only consumed by the host classroom.
// ─────────────────────────────────────────────────────────────────────────────

import { useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type { CourseMaterial } from "../types";

/* Material Design 3 (Material You) light scheme — same tokens as
   CourseManagement, so the whole app reads as one system. */
const C = {
  primary: "#0B57D0",
  primaryContainer: "#D3E3FD",
  onPrimaryContainer: "#041E49",
  surface: "#FFFFFF",
  onSurface: "#1F1F1F",
  onSurfaceVariant: "#444746",
  surfaceVariant: "#E9EEF6",
  outlineVariant: "#C4C7C5",
};
const FONT =
  "'Google Sans', 'Roboto', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

const OFFICE_TYPE_RE =
  /(powerpoint|presentation|msword|wordprocessing|spreadsheet|excel|officedocument)/i;
const OFFICE_NAME_RE = /\.(pptx?|docx?|xlsx?)$/i;
const PDF_NAME_RE = /\.pdf$/i;

function isHttpUrl(u?: string | null): boolean {
  return !!u && /^https?:\/\//i.test(u);
}

type Kind = "pdf" | "image" | "video" | "audio" | "office" | "none";

function classify(m: CourseMaterial | null): Kind {
  if (!m) return "none";
  const type = String(m.fileType ?? "").toLowerCase();
  const name = String(m.fileName ?? "").toLowerCase();
  if (type.includes("pdf") || PDF_NAME_RE.test(name)) return "pdf";
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("video/")) return "video";
  if (type.startsWith("audio/")) return "audio";
  if (OFFICE_TYPE_RE.test(type) || OFFICE_NAME_RE.test(name)) return "office";
  return "none";
}

/* ── Neutral placeholder — deliberately shows NO file name / title and no
      open/download wording, per the live-classroom content contract.
      When `shareAction` is supplied (host side) it becomes a Teams-style
      "Share screen" CTA so a file LiveClass can't render can still be
      shown to everyone from its native app. ── */
function Placeholder({
  icon,
  message,
  shareAction,
}: {
  icon: ReactNode;
  message: string;
  shareAction?: { label: string; onClick: () => void; busy?: boolean };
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
      <p style={{ margin: 0, fontSize: 13.5, fontWeight: 500, color: C.onSurfaceVariant, maxWidth: 380, lineHeight: 1.55 }}>
        {message}
      </p>
      {shareAction && (
        <button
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
            background: shareAction.busy ? C.surfaceVariant : C.primary,
            color: shareAction.busy ? C.onSurfaceVariant : "#FFFFFF",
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

/* MD3 linear active indicator (indeterminate). */
function LinearProgress() {
  return (
    <div style={{ height: 4, background: C.surfaceVariant, borderRadius: 2, overflow: "hidden", flexShrink: 0 }}>
      <div
        style={{
          width: "40%",
          height: "100%",
          borderRadius: 2,
          background: C.primary,
          animation: "lcvSlide 1.1s cubic-bezier(0.4, 0, 0.2, 1) infinite",
        }}
      />
    </div>
  );
}

/* ── PDF pane ── the #page fragment syncs everyone to the same page and
      toolbar=0 / navpanes=0 hide the built-in header (which would display
      the FILE NAME inside the classroom). Chrome's viewer honors the
      fragment on http(s) and blob URLs; a data: URL (offline embedded
      copy) is converted to a blob URL first so the fragment works. ── */
function PdfPane({ material, page }: { material: CourseMaterial; page: number }) {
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
    (async () => {
      if (!url) {
        if (alive) {
          setLoading(false);
          setFailed(true);
        }
        return;
      }
      try {
        let base = url;
        if (url.startsWith("data:")) {
          const blob = await (await fetch(url)).blob();
          if (!alive) return;
          objectUrl = URL.createObjectURL(blob);
          base = objectUrl;
        }
        if (!alive) return;
        setSrc(`${base}#page=${Math.max(1, page || 1)}&toolbar=0&navpanes=0`);
      } catch {
        if (!alive) return;
        setLoading(false);
        setFailed(true);
      }
    })();
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [material.id, material.fileUrl, page]);

  if (failed || (!loading && !src)) {
    return (
      <Placeholder
        icon={<PageIcon />}
        message="This page needs its online copy — reconnect to display it."
      />
    );
  }
  return (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0 }}>
      {loading && <LinearProgress />}
      {src && (
        <iframe
          key={`${material.id}-${page}`}
          src={src}
          title="Page"
          onLoad={() => setLoading(false)}
          style={{ flex: 1, width: "100%", border: "none", background: C.surface }}
        />
      )}
    </div>
  );
}

/* ── Office pane ── Word / PowerPoint / Excel render through the Office
      web viewer, which needs the file's public http URL. NO title bar and
      NO "Open original"/"Download file" links — just the document. ── */
function OfficePane({ material }: { material: CourseMaterial }) {
  const src = String(material.fileUrl ?? "");
  if (isHttpUrl(src)) {
    const embed = `https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(src)}`;
    return (
      <iframe
        key={material.id}
        src={embed}
        title="Page"
        style={{ flex: 1, width: "100%", border: "none", background: C.surface }}
        allowFullScreen
      />
    );
  }
  return (
    <Placeholder
      icon={<PageIcon />}
      message="This page needs its online copy — reconnect to display it."
    />
  );
}

/* ── Screen-share pane (Teams-style fallback) ── shown when the current
      material can't be rendered inline. The host's screen track is bound
      to a <video> here; trainees receive the same track over Daily and
      their own LiveClassView binds the remote track the same way.

      CONTAINMENT: BOTH the pane AND the <video> are position:absolute /
      inset:0 — the pane is pinned to the LiveClassView root (position:
      relative), and the video is pinned to the pane. The pane is NOT
      flex-sized: a flex:1 pane can, in some parent layouts, fail to
      receive a definite box and then grow to the screen track's intrinsic
      resolution (often 1920×1080+), which is how the shared screen was
      spilling over the AV bar and chat. Pinning the pane absolutely makes
      it EXACTLY the root's box; overflow:hidden on the pane then clips the
      video so it can never paint outside the content area — it behaves
      like the uploaded PDF / image / video panes. data-screen-share and
      the lcv-screen-share class let the classroom's no-mirror CSS apply
      (a mirrored share reverses text). ── */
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

  /* Bind the live MediaStream once per stream. Re-assigning srcObject on
     every render restarts the element — guard with an effect.

     VIDEO-ONLY BINDING: a screen-share MediaStream can carry a system-audio
     track when the host's getDisplayMedia() requested audio (Daily's
     startScreenShare() does this by default, and Chrome's picker shows a
     "Share tab/system audio" checkbox). We deliberately bind ONLY the
     video tracks to this <video>: the element is also muted, so the host
     never hears their own screen audio locally, and we avoid any chance of
     double playback. This does NOT stop Daily from broadcasting a captured
     audio track to participants — that must be suppressed at the source by
     calling daily.startScreenShare({ audio: false }) in the parent
     classroom (see onRequestShare). This is a local-display safeguard only. */
  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (stream) {
      /* Clone only video tracks so the display element holds no audio track. */
      const videoOnly = new MediaStream(stream.getVideoTracks());
      el.srcObject = videoOnly;
      el.play().catch(() => {});
    }
    return () => {
      if (el) el.srcObject = null;
    };
  }, [stream]);

  if (stream) {
    return (
      /* The pane itself is pinned with position:absolute / inset:0 against
         the LiveClassView root (which is position:relative). We do NOT use
         flex:1 here: a flex-sized pane can, in some parent layouts, fail to
         receive a definite cross-axis box and then grow to the video's
         intrinsic resolution — which is exactly how the shared screen was
         spilling over the AV bar and chat. Pinning the pane absolutely
         makes it EXACTLY the root's box, full stop. overflow:hidden then
         guarantees the live screen track can never paint outside the
         content area — it behaves like the uploaded PDF / image panes. */
      <div
        className="lcv-screen-share"
        style={{
          position: "absolute",
          inset: 0,
          background: "#000000",
          overflow: "hidden",
        }}
      >
        {/* inset:0 alone sizes the video to the pane (no width/height, which
            would over-constrain against top/right/bottom/left). object-fit:
            contain letterboxes the share inside it. data-screen-share +
            the lcv-screen-share class let the classroom's no-mirror CSS
            apply (a mirrored share reverses text). */}
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted /* host hears themselves via Daily audio; trainees hear via DailyAudio */
          data-screen-share="true"
          style={{
            position: "absolute",
            inset: 0,
            objectFit: "contain",
            background: "#000000",
          }}
        />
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
            background: "rgba(0,0,0,0.6)",
            color: "#FFFFFF",
            fontSize: 12,
            fontWeight: 600,
            backdropFilter: "blur(6px)",
            WebkitBackdropFilter: "blur(6px)",
            zIndex: 2,
          }}
        >
          <span style={{ width: 7, height: 7, borderRadius: "50%", background: "#34C759", animation: "lcvPulse 1.6s ease infinite" }} />
          Screen share
        </div>
      </div>
    );
  }

  /* No stream yet — invite the host to start one. Trainees simply wait. */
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
          ? { label: "Share screen", onClick: onRequestShare, busy: shareBusy }
          : undefined
      }
    />
  );
}

/* MD3 outline icons. */
function PageIcon() {
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </svg>
  );
}
function SlideIcon() {
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="4" width="20" height="14" rx="2" />
      <line x1="8" y1="21" x2="16" y2="21" />
      <line x1="12" y1="18" x2="12" y2="21" />
    </svg>
  );
}
function ShareIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="4" width="20" height="13" rx="2" />
      <path d="M8 21h8M12 17v4" />
    </svg>
  );
}
function ScreenIcon() {
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="4" width="20" height="13" rx="2" />
      <path d="M8 21h8M12 17v4" />
    </svg>
  );
}

/* Style for the host-side "Stop sharing" pill — only present while a screen
   share is live, so trainees never see it. */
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

export default function LiveClassView({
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
  /* Teams-style screen-share fallback: when set, the live screen track is
     shown INSTEAD of any non-renderable material. Inline-renderable kinds
     (pdf/image/video/audio/office-with-url) still render normally even if
     a share is active — only the "none"/failed kinds fall back to it. */
  screenShareStream?: MediaStream | null;
  isHost?: boolean;
  shareBusy?: boolean;
  onRequestShare?: () => void;
  onStopShare?: () => void;
}) {
  const m = material ?? null;
  const kind = classify(m);

  /* A material that LiveClass CAN render inline always wins — the screen
     share only fills in for the "none" (unknown/unsupported) and failed
     cases, exactly the Teams behavior. */
  const useScreenShare = kind === "none" || kind === "office";
  /* Office with a public URL renders fine; only Office WITHOUT a URL (e.g.
     base64 / offline copy) falls back to screen share. */
  const officeHasUrl = kind === "office" && isHttpUrl(m?.fileUrl);
  const showScreenShare = useScreenShare && !officeHasUrl;

  return (
    <div
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        background: C.surface,
        minWidth: 0,
        minHeight: 0,
        fontFamily: FONT,
        position: "relative",
        /* Defensive containment: clip any descendant that ever tries to
           overflow the content area (e.g. a screen-share video whose
           intrinsic resolution would otherwise push the flex layout). The
           host "Stop sharing" pill sits at top:10/right:10 — well inside
           the box — so it is not clipped. This keeps the shared screen
           strictly inside the LiveClassView pane, never over the app bar,
           sidebar, chat or AV bar. */
        overflow: "hidden",
      }}
    >
      <style>{`@keyframes lcvSlide { 0% { margin-left: -40%; } 100% { margin-left: 100%; } } @keyframes lcvPulse { 0%,100% { opacity: 1; } 50% { opacity: 0.35; } }
/* Safety net: force the screen-share pane + video to stay inside the
   LiveClassView box regardless of how inline styles resolve in any
   parent layout. The shared screen must never expand over the app bar,
   sidebar, chat or AV bar — it lives in the content area only, exactly
   like the uploaded materials. */
.lcv-screen-share { position: absolute !important; inset: 0 !important; overflow: hidden !important; }
.lcv-screen-share video, video[data-screen-share="true"] { position: absolute !important; inset: 0 !important; max-width: 100% !important; max-height: 100% !important; width: 100% !important; height: 100% !important; object-fit: contain !important; transform: none !important; -webkit-transform: none !important; }`}</style>

      {showScreenShare ? (
        <ScreenSharePane
          stream={screenShareStream ?? null}
          isHost={isHost}
          onRequestShare={onRequestShare}
          shareBusy={shareBusy}
        />
      ) : kind === "pdf" && m ? (
        <PdfPane material={m} page={page} />
      ) : kind === "image" && m ? (
        <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden", padding: 12, minWidth: 0, minHeight: 0 }}>
          <img
            src={String(m.fileUrl ?? "")}
            alt="Page"
            style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain", borderRadius: 6 }}
          />
        </div>
      ) : kind === "video" && m ? (
        <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", background: "#000000", overflow: "hidden", minWidth: 0, minHeight: 0 }}>
          <video controls playsInline src={String(m.fileUrl ?? "")} style={{ maxWidth: "100%", maxHeight: "100%" }} />
        </div>
      ) : kind === "audio" && m ? (
        <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", padding: 24, minWidth: 0, minHeight: 0 }}>
          <div
            style={{
              background: C.surfaceVariant,
              borderRadius: 24,
              padding: "28px 32px",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 18,
              boxShadow: "0 1px 2px 0 rgba(0,0,0,0.10), 0 1px 3px 1px rgba(0,0,0,0.07)",
              maxWidth: "100%",
            }}
          >
            <SlideIcon />
            <audio controls src={String(m.fileUrl ?? "")} style={{ width: 300, maxWidth: "70vw" }} />
          </div>
        </div>
      ) : kind === "office" && m ? (
        <OfficePane material={m} />
      ) : (
        <Placeholder
          icon={<PageIcon />}
          message={m ? "This page type is not shown in the live view yet." : "Nothing is being presented right now."}
        />
      )}

      {/* Host-only "Stop sharing" pill — sits over the screen-share pane
          while a share is live, so the trainer can end it in one tap. */}
      {isHost && showScreenShare && screenShareStream && onStopShare && (
        <button onClick={onStopShare} style={stopPillStyle} title="Stop screen share">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <rect x="6" y="6" width="12" height="12" rx="2" />
          </svg>
          Stop sharing
        </button>
      )}
    </div>
  );
}
