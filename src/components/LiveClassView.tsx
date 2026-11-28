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
//   anything else / no URL → a neutral placeholder with NO file details
//
// Drop-in compatible with the previous component: same two props
// (material, page), used by TrainerLiveClassroom and the trainee
// Classroom.
// ─────────────────────────────────────────────────────────────────────────────

import { useEffect, useState } from "react";
import type { ReactNode } from "react";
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
      open/download wording, per the live-classroom content contract. ── */
function Placeholder({ icon, message }: { icon: ReactNode; message: string }) {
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

export default function LiveClassView({
  material,
  page = 1,
}: {
  material?: CourseMaterial | null;
  page?: number;
}) {
  const m = material ?? null;
  const kind = classify(m);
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
      }}
    >
      <style>{`@keyframes lcvSlide { 0% { margin-left: -40%; } 100% { margin-left: 100%; } }`}</style>
      {kind === "pdf" && m && <PdfPane material={m} page={page} />}
      {kind === "image" && m && (
        <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden", padding: 12, minWidth: 0, minHeight: 0 }}>
          <img
            src={String(m.fileUrl ?? "")}
            alt="Page"
            style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain", borderRadius: 6 }}
          />
        </div>
      )}
      {kind === "video" && m && (
        <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", background: "#000000", minWidth: 0, minHeight: 0 }}>
          <video controls playsInline src={String(m.fileUrl ?? "")} style={{ maxWidth: "100%", maxHeight: "100%" }} />
        </div>
      )}
      {kind === "audio" && m && (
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
      )}
      {kind === "office" && m && <OfficePane material={m} />}
      {kind === "none" && (
        <Placeholder
          icon={<PageIcon />}
          message={m ? "This page type is not shown in the live view yet." : "Nothing is being presented right now."}
        />
      )}
    </div>
  );
}
