// src/trainer/AssignmentBuilder.tsx
// Builds/edits a training module: title & details, unlock rule, and slides of
// text / media / question blocks.
//
// NEW — auto-marking: every question now carries an answer key ("answer") and
// an autoMark flag the trainer controls per question:
//   autoMark = true  -> the system marks it automatically (MCQ by correct
//                       option; short/essay by keyword/phrase matching);
//   autoMark = false -> the trainer marks it by hand in the submissions view.
// The key lives inside content.slides[].blocks[].question.answer, so no schema
// change is needed. TrainerSubmissions.tsx contains the matching engine.
import React, { useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { supabase } from "../auth/supabase";

/* ============================== design tokens ============================= */

const C = {
  bg: "#F2F2F7",
  card: "#FFFFFF",
  text: "#1C1C1E",
  sub: "#8E8E93",
  sep: "#E5E5EA",
  blue: "#007AFF",
  green: "#34C759",
  orange: "#FF9F0A",
  red: "#FF3B30",
  purple: "#AF52DE",
};

const FONT =
  '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

const TS = {
  title: { fontSize: 20, fontWeight: 700, letterSpacing: -0.3 } as React.CSSProperties,
  headline: { fontSize: 16, fontWeight: 600 } as React.CSSProperties,
  body: { fontSize: 15, fontWeight: 400 } as React.CSSProperties,
  caption: { fontSize: 13, fontWeight: 500 } as React.CSSProperties,
  micro: {
    fontSize: 11,
    fontWeight: 700,
    letterSpacing: 0.8,
    textTransform: "uppercase" as const,
  } as React.CSSProperties,
};

const SHADOW = "0 1px 2px rgba(0,0,0,0.04), 0 12px 32px rgba(0,0,0,0.06)";
const CARD: React.CSSProperties = {
  background: C.card,
  border: `1px solid ${C.sep}`,
  borderRadius: 16,
  boxShadow: SHADOW,
  width: "100%",
  boxSizing: "border-box",
};

/* Container for each block (text / media / question) inside a slide. */
const BLOCK_BOX: React.CSSProperties = {
  background: C.bg,
  border: `1px solid ${C.sep}`,
  borderRadius: 12,
  padding: 14,
};

const MEDIA_BUCKET = "assignment-media";

/* Markup markers for the bold/italic/underline toolbar. */
const MARKERS: Record<"bold" | "italic" | "underline", string> = {
  bold: "**",
  italic: "*",
  underline: "__",
};

/* ================================= types ================================== */

type Align = "left" | "center" | "right" | "justify";
type MediaKind = "image" | "video" | "audio" | "pdf" | "file";
type QuestionKind = "short" | "long" | "single" | "multi";
type TextLevel = "body" | "h1" | "h2" | "h3";
type CalloutVariant = "info" | "tip" | "warning" | "success";

/* How a text answer is compared with the accepted answers. */
type TextMatchMode = "exact" | "contains" | "keywords";

/* The trainer's answer key for ONE question (stored in block.answer). */
interface AnswerKeyEntry {
  /** kind "single": the exact option text that is correct. */
  singleCorrect?: string;
  /** kind "multi": the exact option texts that are correct. */
  multiCorrect?: string[];
  /** kind "short"/"long": accepted answers / key terms (one per entry). */
  accepted?: string[];
  /** Comparison strategy for text answers. Default "keywords". */
  matchMode?: TextMatchMode;
  /** "keywords": minimum number of accepted terms the answer must contain. */
  minKeywords?: number;
  /** Model answer / marking note — shown to the trainer while marking. */
  feedback?: string;
}

interface TextBlock {
  type: "text";
  id: string;
  text: string;
  align: Align;
  /* Design controls for rich training material — all optional, backward
     compatible. A plain text block from an older module normalizes to
     level "body" with no colour/size overrides. */
  level?: TextLevel;
  color?: string;
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
}

interface MediaBlock {
  type: "media";
  id: string;
  path: string;
  name: string;
  mime: string;
  size: number;
  kind: MediaKind;
}

interface QuestionBlock {
  type: "question";
  id: string;
  prompt: string;
  kind: QuestionKind;
  options: string[];
  required: boolean;
  /** Trainer's choice: true = system auto-marks; false = trainer marks. */
  autoMark: boolean;
  /** Marks this question is worth (weighting). Default 1. */
  marks: number;
  /** Answer key (never rendered for trainees in this app). */
  answer?: AnswerKeyEntry;
}

interface CalloutBlock {
  type: "callout";
  id: string;
  variant: CalloutVariant;
  title: string;
  body: string;
  align: Align;
}

interface TableBlock {
  type: "table";
  id: string;
  headers: string[];
  rows: string[][];
  striped: boolean;
  align: Align;
}

interface DividerBlock {
  type: "divider";
  id: string;
}

type Block = TextBlock | CalloutBlock | TableBlock | DividerBlock | MediaBlock | QuestionBlock;

/* Heading presets mirror the trainee's render (see AssignmentTaker) so the
   builder preview matches what the trainee sees. Trainer colour/size
   overrides apply on top. */
const HEADING_PRESETS: Record<TextLevel, Record<string, string | number>> = {
  body: { fontSize: 15.5, lineHeight: 1.55 },
  h1: { fontSize: 22, fontWeight: 700, color: "#1a5276", borderBottom: "1px solid #7fb3d5", paddingBottom: 8, marginBottom: 14, lineHeight: 1.25 },
  h2: { fontSize: 17, fontWeight: 700, color: "#1a2a3a", marginTop: 6, marginBottom: 8, lineHeight: 1.3 },
  h3: { fontSize: 14, fontWeight: 700, color: "#2e6da4", textTransform: "uppercase", letterSpacing: 0.6, marginBottom: 6, lineHeight: 1.3 },
};

const CALLOUT_PRESETS = {
  info:    { bg: "#eaf1f8", border: "#4a90c4", title: "#1a5276" },
  tip:     { bg: "#eaf6ec", border: "#34a853", title: "#1a6b3a" },
  warning: { bg: "#fdf3e3", border: "#e8a33d", title: "#8a5a00" },
  success: { bg: "#e8f5ec", border: "#34c759", title: "#1e6b3a" },
} as const;

interface Slide {
  id: string;
  title: string;
  blocks: Block[];
}

interface AssignmentContent {
  slides: Slide[];
  unlockNext?: "completed" | "any";
}

interface BusinessInfo {
  name: string;
  phone: string;
  logo: string | null;
}

/* ================================ helpers ================================= */

/* Always a valid uuid — safe to use for database id columns (even when the
   table has no default on "id") and for local block/slide ids alike. */
function uid(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    /* fall through */
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    const v = ch === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function kindOf(mime: string): MediaKind {
  if (mime === "application/pdf" || mime === "application/x-pdf") return "pdf";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("image/")) return "image";
  return "file";
}

function formatBytes(n: number): string {
  if (!n && n !== 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function mediaUrl(path: string): string {
  return supabase.storage.from(MEDIA_BUCKET).getPublicUrl(path).data.publicUrl;
}

/* Inline text formatting: **bold**  *italic*  __underline__.
   Rendered with React nodes (no innerHTML), so it is XSS-safe by construction. */
const MARKUP_RE = /(\*\*([^*]+)\*\*)|(__([^_]+)__)|(\*([^*]+)\*)/g;

function renderFormatted(text: string): React.ReactNode[] {
  if (!text) return [];
  const nodes: React.ReactNode[] = [];
  let last = 0;
  let key = 0;
  MARKUP_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MARKUP_RE.exec(text)) !== null) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    if (m[1]) nodes.push(<b key={key++}>{m[2]}</b>);
    else if (m[3]) nodes.push(<u key={key++}>{m[4]}</u>);
    else nodes.push(<i key={key++}>{m[6]}</i>);
    last = m.index + m[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function normalizeAnswerKey(raw: any): AnswerKeyEntry | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: AnswerKeyEntry = {};
  if (typeof raw.singleCorrect === "string" && raw.singleCorrect) out.singleCorrect = raw.singleCorrect;
  if (Array.isArray(raw.multiCorrect)) {
    const list = raw.multiCorrect.map(String).filter(Boolean);
    if (list.length) out.multiCorrect = list;
  }
  if (Array.isArray(raw.accepted)) {
    const list = raw.accepted.map(String).filter(Boolean);
    if (list.length) out.accepted = list;
  }
  if (raw.matchMode === "exact" || raw.matchMode === "contains" || raw.matchMode === "keywords") {
    out.matchMode = raw.matchMode;
  }
  if (typeof raw.minKeywords === "number" && raw.minKeywords > 0) out.minKeywords = raw.minKeywords;
  if (typeof raw.feedback === "string" && raw.feedback) out.feedback = raw.feedback;
  return Object.keys(out).length ? out : undefined;
}

function normalizeBlock(raw: any): Block | null {
  if (!raw || typeof raw !== "object") return null;
  if (raw.type === "text") {
    return {
      type: "text",
      id: typeof raw.id === "string" ? raw.id : uid(),
      text: typeof raw.text === "string" ? raw.text : "",
      align: raw.align === "center" || raw.align === "right" || raw.align === "justify" ? raw.align : "left",
      level: raw.level === "h1" || raw.level === "h2" || raw.level === "h3" ? raw.level : "body",
      color: typeof raw.color === "string" && raw.color ? raw.color : undefined,
      fontSize: typeof raw.fontSize === "number" && raw.fontSize > 0 ? raw.fontSize : undefined,
      bold: raw.bold === true,
      italic: raw.italic === true,
    };
  }
  if (raw.type === "callout") {
    return {
      type: "callout",
      id: typeof raw.id === "string" ? raw.id : uid(),
      variant: (["info", "tip", "warning", "success"] as CalloutVariant[]).includes(raw.variant) ? raw.variant : "info",
      title: typeof raw.title === "string" ? raw.title : "",
      body: typeof raw.body === "string" ? raw.body : "",
      align: raw.align === "center" || raw.align === "right" || raw.align === "justify" ? raw.align : "left",
    };
  }
  if (raw.type === "table") {
    const headers = Array.isArray(raw.headers) ? raw.headers.map(String) : [];
    const rows = Array.isArray(raw.rows)
      ? raw.rows.map((r: any) => (Array.isArray(r) ? r.map(String) : []))
      : [];
    return {
      type: "table",
      id: typeof raw.id === "string" ? raw.id : uid(),
      headers,
      rows,
      striped: raw.striped === true,
      align: raw.align === "center" || raw.align === "right" || raw.align === "justify" ? raw.align : "left",
    };
  }
  if (raw.type === "divider") {
    return { type: "divider", id: typeof raw.id === "string" ? raw.id : uid() };
  }
  if (raw.type === "media") {
    if (typeof raw.path !== "string" || !raw.path) return null;
    return {
      type: "media",
      id: typeof raw.id === "string" ? raw.id : uid(),
      path: raw.path,
      name: typeof raw.name === "string" ? raw.name : "Media",
      mime: typeof raw.mime === "string" ? raw.mime : "application/octet-stream",
      size: typeof raw.size === "number" ? raw.size : 0,
      // PDFs uploaded before inline PDF support stored kind "file" — the
      // kindOf fallback re-derives it from the mime so they embed too.
      // Re-saving the module persists the healed kind.
      kind: (["image", "video", "audio", "pdf"] as MediaKind[]).includes(raw.kind)
        ? raw.kind
        : kindOf(raw.mime ?? ""),
    };
  }
  if (raw.type === "question") {
    const kind: QuestionKind = (["short", "long", "single", "multi"] as QuestionKind[]).includes(raw.kind)
      ? raw.kind
      : "long";
    return {
      type: "question",
      id: typeof raw.id === "string" ? raw.id : uid(),
      prompt: typeof raw.prompt === "string" ? raw.prompt : "",
      kind,
      options: Array.isArray(raw.options) ? raw.options.map(String) : [],
      required: raw.required !== false,
      // Sensible defaults: MCQ auto-marks; short/essay default to the trainer.
      autoMark: typeof raw.autoMark === "boolean" ? raw.autoMark : kind === "single" || kind === "multi",
      marks: typeof raw.marks === "number" && raw.marks > 0 ? raw.marks : 1,
      answer: normalizeAnswerKey(raw.answer),
    };
  }
  return null;
}

function parseContent(raw: any): AssignmentContent {
  if (raw && Array.isArray(raw.slides)) {
    return {
      slides: raw.slides.map((s: any, i: number) => ({
        id: typeof s?.id === "string" ? s.id : uid(),
        title: typeof s?.title === "string" ? s.title : `Slide ${i + 1}`,
        blocks: Array.isArray(s?.blocks) ? (s.blocks.map(normalizeBlock).filter(Boolean) as Block[]) : [],
      })),
      unlockNext: raw.unlockNext === "any" ? "any" : "completed",
    };
  }
  return { slides: [] };
}

function readLocalBusiness(): BusinessInfo | null {
  try {
    const raw = localStorage.getItem("localBusinessSettings");
    if (!raw) return null;
    const o = JSON.parse(raw);
    return { name: o.businessName ?? o.business_name ?? "", phone: o.phone ?? "", logo: o.logo ?? null };
  } catch {
    return null;
  }
}

/* ================================= icons ================================== */

const IconChevronLeft = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M15 18l-6-6 6-6" />
  </svg>
);

const IconTrash = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 6h18" />
    <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
  </svg>
);

const IconArrowUp = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 19V5" />
    <path d="M5 12l7-7 7 7" />
  </svg>
);

const IconArrowDown = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 5v14" />
    <path d="M19 12l-7 7-7-7" />
  </svg>
);

const IconImage = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <circle cx="8.5" cy="9.5" r="1.6" />
    <path d="M21 15.5l-4.5-4.5L7 20.5" />
  </svg>
);

const IconVideo = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="2.5" y="5" width="14" height="14" rx="2.5" />
    <path d="M22 8l-5.5 4L22 16z" />
  </svg>
);

const IconAudio = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M9 18V5l11-2v13" />
    <circle cx="6" cy="18" r="3" />
    <circle cx="17" cy="16" r="3" />
  </svg>
);

const IconFile = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7z" />
    <path d="M14 2v5h5" />
  </svg>
);

const IconUpload = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 16V4" />
    <path d="M7 9l5-5 5 5" />
    <path d="M4 20h16" />
  </svg>
);

const IconCheck = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M20 6L9 17l-5-5" />
  </svg>
);

const AlignGlyph = ({ kind }: { kind: Align }) => {
  const short =
    kind === "left" ? { x1: 3, x2: 12 } : kind === "center" ? { x1: 5.5, x2: 14.5 } : kind === "right" ? { x1: 8, x2: 17 } : { x1: 3, x2: 17 };
  return (
    <svg width="15" height="15" viewBox="0 0 20 20" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
      <line x1="3" y1="4.5" x2="17" y2="4.5" />
      <line x1={short.x1} y1="10" x2={short.x2} y2="10" />
      <line x1="3" y1="15.5" x2="13" y2="15.5" />
    </svg>
  );
};

/* ============================== small controls ============================= */

const inputStyle: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  background: C.bg,
  border: `1px solid ${C.sep}`,
  borderRadius: 10,
  padding: "12px 14px",
  fontSize: 15,
  fontFamily: FONT,
  color: C.text,
  outline: "none",
};

function focusBorder(on: boolean, e: React.FocusEvent<HTMLElement>) {
  e.currentTarget.style.borderColor = on ? C.blue : C.sep;
}

function FieldLabel({ children, hint }: { children: React.ReactNode; hint?: string }) {
  return (
    <div style={{ marginBottom: 6 }}>
      <div style={{ ...TS.caption, color: C.sub, marginBottom: hint ? 2 : 6, fontWeight: 600 }}>{children}</div>
      {hint && <div style={{ fontSize: 12, color: C.sub, marginBottom: 6 }}>{hint}</div>}
    </div>
  );
}

/* Selectable card for the "next module unlocks" setting */
function unlockOptionStyle(active: boolean): React.CSSProperties {
  return {
    background: active ? "rgba(0,122,255,0.06)" : C.card,
    border: active ? "2px solid rgba(0,122,255,0.55)" : `1.5px solid ${C.sep}`,
    borderRadius: 12,
    padding: "12px 14px",
    cursor: "pointer",
    fontFamily: FONT,
    textAlign: "left",
  };
}

function MiniIconBtn({
  onClick,
  disabled,
  danger,
  title,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      style={{
        width: 32,
        height: 32,
        borderRadius: 9,
        border: `1px solid ${C.sep}`,
        background: C.card,
        color: danger ? C.red : C.sub,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        cursor: disabled ? "default" : "pointer",
        opacity: disabled ? 0.4 : 1,
      }}
    >
      {children}
    </button>
  );
}

function Toggle({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      onClick={() => onChange(!on)}
      style={{
        width: 46,
        height: 28,
        borderRadius: 14,
        background: on ? C.green : "#D1D1D6",
        border: "none",
        position: "relative",
        cursor: "pointer",
        transition: "background .2s",
        flexShrink: 0,
      }}
      aria-pressed={on}
    >
      <span
        style={{
          position: "absolute",
          top: 2,
          left: on ? 20 : 2,
          width: 24,
          height: 24,
          borderRadius: 999,
          background: "#fff",
          boxShadow: "0 1px 3px rgba(0,0,0,0.25)",
          transition: "left .2s",
          display: "block",
        }}
      />
    </button>
  );
}

function AlignPicker({ value, onChange }: { value: Align; onChange: (a: Align) => void }) {
  const opts: { key: Align; label: string }[] = [
    { key: "left", label: "Left" },
    { key: "center", label: "Centre" },
    { key: "right", label: "Right" },
    { key: "justify", label: "Justify" },
  ];
  return (
    <div style={{ display: "inline-flex", background: C.bg, border: `1px solid ${C.sep}`, borderRadius: 10, padding: 3, gap: 2 }}>
      {opts.map((o) => {
        const active = value === o.key;
        return (
          <button
            key={o.key}
            type="button"
            onClick={() => onChange(o.key)}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "6px 11px",
              borderRadius: 8,
              border: "none",
              cursor: "pointer",
              fontSize: 12.5,
              fontWeight: 600,
              fontFamily: FONT,
              background: active ? C.card : "transparent",
              color: active ? C.blue : C.sub,
              boxShadow: active ? "0 1px 3px rgba(0,0,0,0.12)" : "none",
            }}
          >
            <AlignGlyph kind={o.key} />
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

function FormatBar({ onFormat }: { onFormat: (format: "bold" | "italic" | "underline") => void }) {
  const items: { key: "bold" | "italic" | "underline"; label: string; title: string; style: React.CSSProperties }[] = [
    { key: "bold", label: "B", title: "Bold \u2014 **text** (Ctrl+B)", style: { fontWeight: 800 } },
    { key: "italic", label: "I", title: "Italic \u2014 *text* (Ctrl+I)", style: { fontStyle: "italic", fontFamily: "Georgia, 'Times New Roman', serif" } },
    { key: "underline", label: "U", title: "Underline \u2014 __text__ (Ctrl+U)", style: { textDecoration: "underline" } },
  ];
  return (
    <div style={{ display: "inline-flex", gap: 4, marginBottom: 8, background: C.bg, border: `1px solid ${C.sep}`, borderRadius: 10, padding: 3 }}>
      {items.map((it) => (
        <button
          key={it.key}
          type="button"
          title={it.title}
          onClick={() => onFormat(it.key)}
          style={{
            width: 34,
            height: 28,
            borderRadius: 8,
            border: "none",
            background: "transparent",
            color: C.text,
            fontSize: 14,
            cursor: "pointer",
            fontFamily: FONT,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            ...it.style,
          }}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}

/* StyleBar — the design toolbar for a text block: heading level, text colour,
   font size, and whole-block bold/italic. These are block-level styles on top
   of the inline bold/italic markup the FormatBar already applies. */
function StyleBar({ block, onChange }: { block: TextBlock; onChange: (patch: Record<string, unknown>) => void }) {
  const levels: { key: TextLevel; label: string }[] = [
    { key: "body", label: "Body" },
    { key: "h1", label: "H1" },
    { key: "h2", label: "H2" },
    { key: "h3", label: "H3" },
  ];
  const cur = block.level ?? "body";
  const seg = (active: boolean): React.CSSProperties => ({
    padding: "5px 10px",
    borderRadius: 8,
    border: "none",
    cursor: "pointer",
    fontSize: 12,
    fontWeight: 600,
    fontFamily: FONT,
    background: active ? C.card : "transparent",
    color: active ? C.blue : C.sub,
    boxShadow: active ? "0 1px 3px rgba(0,0,0,0.12)" : "none",
  });
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
      <div style={{ display: "inline-flex", background: C.bg, border: `1px solid ${C.sep}`, borderRadius: 10, padding: 3, gap: 2 }}>
        {levels.map((l) => (
          <button key={l.key} type="button" onClick={() => onChange({ level: l.key })} style={seg(cur === l.key)}>
            {l.label}
          </button>
        ))}
      </div>
      <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, color: C.sub, fontWeight: 600, background: C.bg, border: `1px solid ${C.sep}`, borderRadius: 10, padding: "3px 8px" }}>
        Colour
        <input type="color" value={block.color ?? "#1C1C1E"} onChange={(e) => onChange({ color: e.target.value })} style={{ width: 24, height: 24, border: "none", background: "transparent", cursor: "pointer", padding: 0 }} />
        {block.color && (
          <button type="button" title="Clear colour" onClick={() => onChange({ color: undefined })} style={{ border: "none", background: "transparent", color: C.sub, cursor: "pointer", fontSize: 15, padding: 0, lineHeight: 1 }}>×</button>
        )}
      </label>
      <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, color: C.sub, fontWeight: 600, background: C.bg, border: `1px solid ${C.sep}`, borderRadius: 10, padding: "3px 8px" }}>
        Size
        <input type="number" min={8} max={80} value={block.fontSize ?? ""} placeholder="auto" onChange={(e) => { const n = parseInt(e.target.value, 10); onChange({ fontSize: Number.isFinite(n) && n > 0 ? n : undefined }); }} style={{ width: 44, border: "none", background: "transparent", fontSize: 12, fontFamily: FONT, color: C.text, padding: 0 }} />
        px
      </label>
      <button type="button" title="Bold whole block" onClick={() => onChange({ bold: !block.bold })} style={{ width: 30, height: 28, borderRadius: 8, border: `1px solid ${block.bold ? C.blue : C.sep}`, background: block.bold ? "rgba(0,122,255,0.10)" : C.bg, color: block.bold ? C.blue : C.text, fontWeight: 800, fontSize: 14, cursor: "pointer", fontFamily: FONT }}>B</button>
      <button type="button" title="Italic whole block" onClick={() => onChange({ italic: !block.italic })} style={{ width: 30, height: 28, borderRadius: 8, border: `1px solid ${block.italic ? C.blue : C.sep}`, background: block.italic ? "rgba(0,122,255,0.10)" : C.bg, color: block.italic ? C.blue : C.text, fontStyle: "italic", fontFamily: "Georgia, 'Times New Roman', serif", fontSize: 14, cursor: "pointer" }}>I</button>
    </div>
  );
}

/* Callout editor — the "AT A GLANCE"-style notice box from the mockup. Variant
   sets the colour scheme; title is the uppercase header; body supports
   **bold** markup so labels like **Audience:** render bold. */
function CalloutEditor({ block, onChange, onRemove }: { block: CalloutBlock; onChange: (patch: Record<string, unknown>) => void; onRemove: () => void }) {
  const p = CALLOUT_PRESETS[block.variant];
  const variants: CalloutVariant[] = ["info", "tip", "warning", "success"];
  return (
    <div style={BLOCK_BOX}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10, flexWrap: "wrap" }}>
        <BlockTag tone="blue">Callout</BlockTag>
        <div style={{ flex: 1 }} />
        <div style={{ display: "inline-flex", background: C.bg, border: `1px solid ${C.sep}`, borderRadius: 10, padding: 3, gap: 2 }}>
          {variants.map((v) => {
            const active = block.variant === v;
            return (
              <button key={v} type="button" onClick={() => onChange({ variant: v })} style={{ padding: "5px 9px", borderRadius: 8, border: "none", cursor: "pointer", fontSize: 11.5, fontWeight: 600, fontFamily: FONT, background: active ? C.card : "transparent", color: active ? CALLOUT_PRESETS[v].title : C.sub, boxShadow: active ? "0 1px 3px rgba(0,0,0,0.12)" : "none", textTransform: "capitalize" }}>
                {v}
              </button>
            );
          })}
        </div>
        <AlignPicker value={block.align} onChange={(al) => onChange({ align: al })} />
        <MiniIconBtn title="Remove callout" danger onClick={onRemove}>
          <IconTrash />
        </MiniIconBtn>
      </div>
      <input value={block.title} onChange={(e) => onChange({ title: e.target.value })} placeholder="Callout title (e.g. AT A GLANCE)" style={{ ...inputStyle, marginBottom: 8 }} onFocus={(e) => focusBorder(true, e)} onBlur={(e) => focusBorder(false, e)} />
      <textarea value={block.body} onChange={(e) => onChange({ body: e.target.value })} rows={4} placeholder="Callout body — one item per line. Use **bold** for labels, e.g. **Audience:** trainees" style={{ ...inputStyle, background: C.card, resize: "vertical" }} onFocus={(e) => focusBorder(true, e)} onBlur={(e) => focusBorder(false, e)} />
      {(block.title || block.body) && (
        <div style={{ marginTop: 8, background: p.bg, border: `1px solid ${p.border}`, borderRadius: 6, padding: "13px 16px", textAlign: block.align }}>
          {block.title && <div style={{ fontSize: 13, fontWeight: 700, color: p.title, textTransform: "uppercase", letterSpacing: 0.6, marginBottom: 7 }}>{block.title}</div>}
          <div style={{ fontSize: 14, lineHeight: 1.6, color: "#1a2a3a", whiteSpace: "pre-wrap" }}>{renderFormatted(block.body)}</div>
        </div>
      )}
    </div>
  );
}

/* Table editor — editable header row + body cells, add/remove rows & columns,
   striped toggle. Renders a live preview using the same styling the trainee
   sees. */
function TableEditor({ block, onChange, onRemove }: { block: TableBlock; onChange: (patch: Record<string, unknown>) => void; onRemove: () => void }) {
  const cols = Math.max(block.headers.length, ...block.rows.map((r) => r.length), 1);
  const setHeader = (i: number, v: string) => {
    const headers = block.headers.slice();
    while (headers.length <= i) headers.push("");
    headers[i] = v;
    onChange({ headers });
  };
  const setCell = (ri: number, ci: number, v: string) => {
    const rows = block.rows.map((r, j) => {
      if (j !== ri) return r;
      const next = r.slice();
      while (next.length <= ci) next.push("");
      next[ci] = v;
      return next;
    });
    onChange({ rows });
  };
  const addRow = () => onChange({ rows: [...block.rows, Array.from({ length: cols }, () => "")] });
  const removeRow = (ri: number) => onChange({ rows: block.rows.filter((_, j) => j !== ri) });
  const addCol = () => onChange({ headers: [...block.headers, ""], rows: block.rows.map((r) => [...r, ""]) });
  const removeCol = (i: number) => {
    if (cols <= 1) return;
    onChange({ headers: block.headers.filter((_, j) => j !== i), rows: block.rows.map((r) => r.filter((_, j) => j !== i)) });
  };
  const btn: React.CSSProperties = { background: C.bg, color: C.text, border: `1px solid ${C.sep}`, borderRadius: 8, padding: "6px 11px", fontSize: 12.5, fontWeight: 600, fontFamily: FONT, cursor: "pointer" };
  const cellInput: React.CSSProperties = { width: "100%", boxSizing: "border-box", border: `1px solid ${C.sep}`, borderRadius: 6, padding: "6px 8px", fontSize: 13, fontFamily: FONT, color: C.text };
  return (
    <div style={BLOCK_BOX}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10, flexWrap: "wrap" }}>
        <BlockTag tone="blue">Table</BlockTag>
        <div style={{ flex: 1 }} />
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: C.sub, fontWeight: 600, cursor: "pointer" }}>
          <input type="checkbox" checked={block.striped} onChange={(e) => onChange({ striped: e.target.checked })} /> Striped
        </label>
        <AlignPicker value={block.align} onChange={(al) => onChange({ align: al })} />
        <MiniIconBtn title="Remove table" danger onClick={onRemove}>
          <IconTrash />
        </MiniIconBtn>
      </div>
      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
          <thead>
            <tr>
              {Array.from({ length: cols }).map((_, i) => (
                <th key={i} style={{ padding: 4, border: `1px solid ${C.sep}`, background: C.bg }}>
                  <input value={block.headers[i] ?? ""} onChange={(e) => setHeader(i, e.target.value)} placeholder={`Column ${i + 1}`} style={{ ...cellInput, fontWeight: 600 }} />
                </th>
              ))}
              <th style={{ width: 34, padding: 4 }} />
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, ri) => (
              <tr key={ri}>
                {Array.from({ length: cols }).map((_, ci) => (
                  <td key={ci} style={{ padding: 4, border: `1px solid ${C.sep}`, background: block.striped && ri % 2 === 1 ? "#fafbfc" : "#fff" }}>
                    <input value={row[ci] ?? ""} onChange={(e) => setCell(ri, ci, e.target.value)} placeholder="…" style={cellInput} />
                  </td>
                ))}
                <td style={{ padding: 4, verticalAlign: "middle", textAlign: "center" }}>
                  <button type="button" onClick={() => removeRow(ri)} title="Remove row" style={{ border: "none", background: "transparent", color: C.red, cursor: "pointer", fontSize: 16, padding: 4, lineHeight: 1 }}>×</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
        <button type="button" onClick={addCol} style={btn}>+ Column</button>
        <button type="button" onClick={() => removeCol(cols - 1)} style={btn}>- Column</button>
        <button type="button" onClick={addRow} style={btn}>+ Row</button>
      </div>
    </div>
  );
}

function BlockTag({ tone, children }: { tone: "blue" | "purple" | "green"; children: React.ReactNode }) {
  const map = {
    blue: { bg: "rgba(0,122,255,0.10)", fg: C.blue },
    purple: { bg: "rgba(175,82,222,0.12)", fg: C.purple },
    green: { bg: "rgba(52,199,89,0.14)", fg: "#1E8E4A" },
  }[tone];
  return (
    <span
      style={{
        ...TS.micro,
        color: map.fg,
        background: map.bg,
        padding: "4px 9px",
        borderRadius: 7,
        whiteSpace: "nowrap",
      }}
    >
      {children}
    </span>
  );
}

/* Segmented control: who grades this question. */
function GraderPicker({
  auto,
  onChange,
}: {
  auto: boolean;
  onChange: (v: boolean) => void;
}) {
  const opts: { key: boolean; label: string; color: string }[] = [
    { key: true, label: "Auto-mark", color: C.green },
    { key: false, label: "I'll mark", color: C.blue },
  ];
  return (
    <div style={{ display: "inline-flex", background: C.bg, border: `1px solid ${C.sep}`, borderRadius: 10, padding: 3, gap: 2 }}>
      {opts.map((o) => {
        const active = auto === o.key;
        return (
          <button
            key={String(o.key)}
            type="button"
            onClick={() => onChange(o.key)}
            style={{
              padding: "6px 12px",
              borderRadius: 8,
              border: "none",
              cursor: "pointer",
              fontSize: 12.5,
              fontWeight: 700,
              fontFamily: FONT,
              background: active ? C.card : "transparent",
              color: active ? o.color : C.sub,
              boxShadow: active ? "0 1px 3px rgba(0,0,0,0.12)" : "none",
            }}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/* Small number input for the question's weight. */
function MarksInput({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  return (
    <label
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        background: C.card,
        border: `1px solid ${C.sep}`,
        borderRadius: 10,
        padding: "5px 10px",
        fontSize: 12.5,
        fontWeight: 600,
        color: C.sub,
        fontFamily: FONT,
      }}
      title="Marks this question is worth (weighting)"
    >
      Marks
      <input
        type="number"
        min={1}
        max={100}
        value={value}
        onChange={(e) => onChange(Math.max(1, Math.min(100, Number(e.target.value) || 1)))}
        style={{
          width: 48,
          border: "none",
          background: "transparent",
          fontSize: 13,
          fontWeight: 700,
          color: C.text,
          fontFamily: FONT,
          outline: "none",
          padding: 0,
        }}
      />
    </label>
  );
}

/* Correct-answer selector shown beside each MCQ option. */
function CorrectGlyph({
  kind,
  on,
  onClick,
}: {
  /* Accepts the full QuestionKind so the narrowed kind doesn't have to
     survive into the options.map callback (TS drops property narrowing
     inside closures). Only rendered for single/multi questions. */
  kind: QuestionKind;
  on: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={kind === "single" ? "Mark as the correct answer" : "Mark as a correct answer"}
      onClick={onClick}
      style={{
        width: 24,
        height: 24,
        borderRadius: kind === "single" ? 12 : 6,
        border: `2px solid ${on ? C.green : C.sep}`,
        background: on ? C.green : "transparent",
        color: "#fff",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        cursor: "pointer",
        flexShrink: 0,
      }}
    >
      {on && <IconCheck />}
    </button>
  );
}

/* ================================== page =================================== */

export default function AssignmentBuilder() {
  const navigate = useNavigate();
  // Accept any common route-param name so a mismatch in App.tsx routes can't break loading.
  const params = useParams<{
    courseId?: string;
    assignmentId?: string;
    id?: string;
    moduleId?: string;
  }>();
  const courseId = params.courseId;
  const assignmentId = params.assignmentId ?? params.id ?? params.moduleId;

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [passmark, setPassmark] = useState("50");
  const [status, setStatus] = useState("published");
  /* Trainer's choice for WHEN the next module unlocks:
     "completed" (default) = after the trainee submits everything and every
     question is graded (auto-marked ones grade instantly, the rest when the
     trainer marks them); "any" = as soon as the trainee submits, even with
     skipped questions. Stored in content jsonb as unlockNext. */
  const [unlockNext, setUnlockNext] = useState<"completed" | "any">("completed");
  const [slides, setSlides] = useState<Slide[]>([]);
  const [activeSlideIndex, setActiveSlideIndex] = useState(0);

  const [loading, setLoading] = useState(Boolean(assignmentId));
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [business, setBusiness] = useState<BusinessInfo>(
    () => readLocalBusiness() ?? { name: "", phone: "", logo: null }
  );

  const fileRef = useRef<HTMLInputElement | null>(null);
  const targetSlideRef = useRef<number>(0);
  const taRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  // Raw `data` doc of the module being edited — spread back on save so keys
  // this page does not edit (e.g. createdAt) survive an update.
  const loadedDocRef = useRef<any>(null);

  /* ------------------------------ data loading ----------------------------- */

  useEffect(() => {
    const raw = localStorage.getItem("currentUser");
    if (!raw) {
      navigate("/");
      return;
    }
    let user: any = null;
    try {
      user = JSON.parse(raw);
    } catch {
      navigate("/");
      return;
    }
    if (!user?.tenantId || !courseId) {
      setLoadErr("No course selected.");
      setLoading(false);
      return;
    }

    let cancelled = false;

    (async () => {
      try {
        const { data: bs } = await supabase
          .from("business_settings")
          .select("business_name, phone, logo")
          .eq("tenant_id", user.tenantId)
          .maybeSingle();
        if (cancelled) return;
        if (bs) {
          const mapped: BusinessInfo = { name: bs.business_name ?? "", phone: bs.phone ?? "", logo: bs.logo ?? null };
          setBusiness(mapped);
          try {
            localStorage.setItem("localBusinessSettings", JSON.stringify(mapped));
          } catch {
            /* ignore */
          }
        }

        if (assignmentId) {
          // Assignments use the JSONB document schema:
          // id, tenant_id, course_id, assignment_id, data, updated_at.
          // Everything this page edits (title, passmark, content, ...) lives
          // INSIDE the data doc — same schema the list & submissions pages read.
          const { data: row, error } = await supabase
            .from("assignments")
            .select("id, data, updated_at")
            .eq("id", assignmentId)
            .eq("tenant_id", user.tenantId)
            .maybeSingle();
          if (cancelled) return;
          if (error) throw error;
          if (!row) {
            setLoadErr("Module not found.");
          } else {
            const doc = row.data && typeof row.data === "object" ? row.data : {};
            loadedDocRef.current = doc;
            const rawContent = (doc.content ?? {}) as any;
            setTitle(typeof doc.title === "string" ? doc.title : "");
            setDescription(typeof doc.description === "string" ? doc.description : "");
            setPassmark(doc.passmark != null ? String(doc.passmark) : "0");
            setStatus(typeof doc.status === "string" ? doc.status : "published");
            setSlides(parseContent(rawContent).slides);
            setUnlockNext(rawContent.unlockNext === "any" ? "any" : "completed");
          }
        }
      } catch (e: any) {
        if (!cancelled) {
          setLoadErr(String(e?.message ?? "Failed to load the module."));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [courseId, assignmentId, navigate]);

  /* ------------------------------ slide helpers ----------------------------- */

  const setSlide = (idx: number, fn: (s: Slide) => Slide) =>
    setSlides((prev) => prev.map((s, i) => (i === idx ? fn(s) : s)));

  const addSlide = () => {
    const nextIndex = slides.length;
    setSlides((prev) => [...prev, { id: uid(), title: "", blocks: [] }]);
    setActiveSlideIndex(nextIndex);
  };

  const removeSlide = (idx: number) => {
    setSlides((prev) => prev.filter((_, i) => i !== idx));
    setActiveSlideIndex((current) => Math.max(0, current > idx ? current - 1 : current === idx ? Math.min(idx, slides.length - 2) : current));
  };

  const addSidebarBlock = (kind: "text" | "heading" | "callout" | "table" | "divider" | "media" | "question") => {
    const slideIndex = Math.min(activeSlideIndex, Math.max(0, slides.length - 1));
    if (!slides.length) {
      addSlide();
      return;
    }
    const block: Block | null = {
      text: { type: "text", id: uid(), text: "", align: "left" },
      heading: { type: "text", id: uid(), text: "", align: "left", level: "h2" },
      callout: { type: "callout", id: uid(), variant: "info", title: "", body: "", align: "left" },
      table: { type: "table", id: uid(), headers: ["", ""], rows: [["", ""]], striped: true, align: "left" },
      divider: { type: "divider", id: uid() },
      question: { type: "question", id: uid(), prompt: "", kind: "long", options: [], required: true, autoMark: false, marks: 1 },
      media: null,
    }[kind] as Block | null;
    if (kind === "media") {
      if (!uploading) {
        targetSlideRef.current = slideIndex;
        fileRef.current?.click();
      }
      return;
    }
    if (block) addBlock(slideIndex, block);
    document.getElementById(`assignment-slide-${slideIndex}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const moveSlide = (idx: number, dir: -1 | 1) =>
    setSlides((prev) => {
      const next = [...prev];
      const j = idx + dir;
      if (j < 0 || j >= next.length) return prev;
      const tmp = next[idx];
      next[idx] = next[j];
      next[j] = tmp;
      return next;
    });

  const addBlock = (slideIdx: number, block: Block) =>
    setSlide(slideIdx, (s) => ({ ...s, blocks: [...s.blocks, block] }));

  const updateBlock = (slideIdx: number, blockId: string, patch: Record<string, unknown>) =>
    setSlide(slideIdx, (s) => ({
      ...s,
      blocks: s.blocks.map((b) => (b.id === blockId ? ({ ...b, ...patch } as Block) : b)),
    }));

  const removeBlock = (slideIdx: number, blockId: string) => {
    const slide = slides[slideIdx];
    const block = slide?.blocks.find((b) => b.id === blockId);
    if (block && block.type === "media") {
      // Best-effort cleanup of the storage object; ignore failures.
      supabase.storage.from(MEDIA_BUCKET).remove([block.path]).then(() => undefined, () => undefined);
    }
    setSlide(slideIdx, (s) => ({ ...s, blocks: s.blocks.filter((b) => b.id !== blockId) }));
  };

  /* --------------------------- answer-key helpers -------------------------- */

  const setAnswer = (si: number, block: QuestionBlock, patch: Partial<AnswerKeyEntry>) =>
    updateBlock(si, block.id, { answer: { ...(block.answer ?? {}), ...patch } });

  const toggleCorrect = (si: number, block: QuestionBlock, opt: string) => {
    const cur = block.answer ?? {};
    if (block.kind === "single") {
      updateBlock(si, block.id, { answer: { ...cur, singleCorrect: opt } });
    } else {
      const list = Array.isArray(cur.multiCorrect) ? cur.multiCorrect : [];
      const next = list.includes(opt) ? list.filter((c) => c !== opt) : [...list, opt];
      updateBlock(si, block.id, { answer: { ...cur, multiCorrect: next } });
    }
  };

  /** Edit an option's wording and carry the correct-answer marker along so it
   *  never silently detaches from the option it was set on. */
  const editOption = (si: number, block: QuestionBlock, oi: number, val: string) => {
    const old = block.options[oi];
    const patch: Record<string, unknown> = {
      options: block.options.map((o, k) => (k === oi ? val : o)),
    };
    const cur = block.answer;
    if (cur) {
      const answer: any = { ...cur };
      if (cur.singleCorrect === old) answer.singleCorrect = val;
      if (Array.isArray(cur.multiCorrect)) {
        answer.multiCorrect = cur.multiCorrect.map((c) => (c === old ? val : c));
      }
      patch.answer = answer;
    }
    updateBlock(si, block.id, patch);
  };

  const removeOption = (si: number, block: QuestionBlock, oi: number) => {
    const removed = block.options[oi];
    const patch: Record<string, unknown> = {
      options: block.options.filter((_, k) => k !== oi),
    };
    const cur = block.answer;
    if (cur) {
      const answer: any = { ...cur };
      if (cur.singleCorrect === removed) answer.singleCorrect = undefined;
      if (Array.isArray(cur.multiCorrect)) {
        const list = cur.multiCorrect.filter((c) => c !== removed);
        answer.multiCorrect = list.length ? list : undefined;
      }
      patch.answer = answer;
    }
    updateBlock(si, block.id, patch);
  };

  /** When the answer type changes, drop answer-key fields that no longer apply. */
  const changeKind = (si: number, block: QuestionBlock, kind: QuestionKind) => {
    const patch: Record<string, unknown> = { kind };
    const cur = block.answer;
    if (cur) {
      const answer: any = { ...cur };
      if (kind === "single" || kind === "multi") {
        delete answer.accepted;
        delete answer.matchMode;
        delete answer.minKeywords;
      } else {
        delete answer.singleCorrect;
        delete answer.multiCorrect;
      }
      patch.answer = answer;
    }
    updateBlock(si, block.id, patch);
  };

  /* ----------------------------- text formatting ---------------------------- */

  const applyMarkup = (
    si: number,
    blockId: string,
    format: "bold" | "italic" | "underline",
    field: "text" | "prompt" = "text"
  ) => {
    const marker = MARKERS[format];
    const ta = taRefs.current[blockId];
    if (!ta) return;
    const value = ta.value;
    const s = ta.selectionStart ?? value.length;
    const e = ta.selectionEnd ?? value.length;
    const sel = value.slice(s, e);
    const before = value.slice(Math.max(0, s - marker.length), s);
    const after = value.slice(e, e + marker.length);

    let newValue: string;
    let selStart: number;
    let selEnd: number;

    if (before === marker && after === marker) {
      // Already wrapped just outside the selection — unwrap (toggle off).
      newValue = value.slice(0, s - marker.length) + sel + value.slice(e + marker.length);
      selStart = s - marker.length;
      selEnd = e - marker.length;
    } else if (sel.startsWith(marker) && sel.endsWith(marker) && sel.length >= marker.length * 2) {
      // Selection itself is wrapped — unwrap.
      const inner = sel.slice(marker.length, sel.length - marker.length);
      newValue = value.slice(0, s) + inner + value.slice(e);
      selStart = s;
      selEnd = s + inner.length;
    } else {
      // Wrap the selection (or insert sample text if empty).
      const base = sel || "text";
      newValue = value.slice(0, s) + marker + base + marker + value.slice(e);
      selStart = s + marker.length;
      selEnd = selStart + base.length;
    }

    updateBlock(si, blockId, { [field]: newValue });
    requestAnimationFrame(() => {
      const el = taRefs.current[blockId];
      if (el) {
        el.focus();
        el.setSelectionRange(selStart, selEnd);
      }
    });
  };

  const handleFormatShortcut = (
    e: React.KeyboardEvent<HTMLTextAreaElement>,
    si: number,
    blockId: string,
    field: "text" | "prompt"
  ) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === "b" || k === "i" || k === "u") {
        e.preventDefault();
        applyMarkup(si, blockId, k === "b" ? "bold" : k === "i" ? "italic" : "underline", field);
      }
    }
  };

  /* ------------------------------- media upload ----------------------------- */

  const handleUpload = async (file: File) => {
    const raw = localStorage.getItem("currentUser");
    const user = raw ? JSON.parse(raw) : null;
    if (!user?.tenantId || !courseId) {
      setSaveErr("Cannot upload media: missing course or account context.");
      return;
    }
    setUploading(true);
    setSaveErr(null);
    try {
      const path = `${user.tenantId}/${courseId}/${uid()}-${file.name}`;
      const { error } = await supabase.storage
        .from(MEDIA_BUCKET)
        .upload(path, file, {
          contentType: file.type || "application/octet-stream",
          cacheControl: "3600",
          upsert: false,
        });
      if (error) throw error;
      const block: MediaBlock = {
        type: "media",
        id: uid(),
        path,
        name: file.name,
        mime: file.type || "application/octet-stream",
        size: file.size,
        kind: kindOf(file.type || ""),
      };
      addBlock(targetSlideRef.current, block);
    } catch (e: any) {
      setSaveErr(
        String(e?.message ?? "Upload failed.").toLowerCase().includes("bucket")
          ? `Upload failed: storage bucket "${MEDIA_BUCKET}" not found — run the included SQL setup first.`
          : String(e?.message ?? "Upload failed.")
      );
    } finally {
      setUploading(false);
    }
  };

  /* ---------------------------------- save ---------------------------------- */

  const allQuestions = slides.flatMap((s) =>
    s.blocks.filter((b): b is QuestionBlock => b.type === "question")
  );
  const questionCount = allQuestions.length;
  const autoCount = allQuestions.filter((q) => q.autoMark).length;
  const manualCount = questionCount - autoCount;
  const autoMissingKey = allQuestions.filter(
    (q) =>
      q.autoMark &&
      (q.kind === "single"
        ? !q.answer?.singleCorrect
        : q.kind === "multi"
        ? !q.answer?.multiCorrect?.length
        : !q.answer?.accepted?.filter((a) => a.trim()).length)
  ).length;

  const handleSave = async () => {
    const raw = localStorage.getItem("currentUser");
    const user = raw ? JSON.parse(raw) : null;
    if (!user?.tenantId || !courseId) {
      setSaveErr("Missing course or account context.");
      return;
    }
    if (!title.trim()) {
      setSaveErr("Please give the module a title before saving.");
      return;
    }
    setSaving(true);
    setSaveErr(null);
    try {
      // The whole module is stored inside the `data` JSONB doc (same schema
      // the list & submissions pages read). Spread the loaded doc so keys we
      // do not edit survive an update.
      const doc = {
        ...loadedDocRef.current,
        title: title.trim(),
        description: description.trim(),
        passmark: Number(passmark) || 0,
        status,
        // Question blocks carry their own answer key ("answer") + autoMark.
        content: { slides, unlockNext },
      };
      let error: any = null;
      if (assignmentId) {
        const r = await supabase
          .from("assignments")
          .update({ data: doc, updated_at: new Date().toISOString() })
          .eq("id", assignmentId)
          .eq("tenant_id", user.tenantId);
        error = r.error;
      } else {
        // Creating: a fresh row in the document schema. createdAt goes inside
        // the doc so the list page can show it without extra columns.
        const created = {
          id: uid(),
          tenant_id: user.tenantId,
          course_id: courseId,
          data: { ...doc, createdAt: new Date().toISOString() },
        };
        const r = await supabase.from("assignments").insert(created);
        error = r.error;
      }
      if (error) throw error;
      navigate(`/trainer/assignments/${courseId}`);
    } catch (e: any) {
      const msg = String(e?.message ?? "Could not save the module.");
      setSaveErr(msg);
    } finally {
      setSaving(false);
    }
  };

  /* --------------------------------- render --------------------------------- */

  const logoInitial = (business.name || "B").trim().charAt(0).toUpperCase();

  return (
    <div style={{ width: "100%", minHeight: "100vh", background: C.bg, fontFamily: FONT, color: C.text }}>
      {/* ------------------------------- App bar ------------------------------ */}
      <div
        style={{
          position: "sticky",
          top: 0,
          zIndex: 50,
          background: "rgba(255,255,255,0.86)",
          backdropFilter: "saturate(180%) blur(20px)",
          WebkitBackdropFilter: "saturate(180%) blur(20px)",
          borderBottom: `1px solid ${C.sep}`,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 20px", width: "100%", boxSizing: "border-box" }}>
          <button
            onClick={() => navigate(`/trainer/assignments/${courseId}`)}
            title="Back to modules"
            style={{
              width: 36,
              height: 36,
              borderRadius: 10,
              border: "none",
              background: "transparent",
              color: C.blue,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
            }}
          >
            <IconChevronLeft />
          </button>
          {business.logo ? (
            <img src={business.logo} alt="" style={{ width: 38, height: 38, borderRadius: 10, objectFit: "cover" }} />
          ) : (
            <div
              style={{
                width: 38,
                height: 38,
                borderRadius: 10,
                background: `linear-gradient(135deg, ${C.blue}, #5856D6)`,
                color: "#fff",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: 16,
                fontWeight: 700,
                flexShrink: 0,
              }}
            >
              {logoInitial}
            </div>
          )}
          <div style={{ minWidth: 0 }}>
            <div style={{ ...TS.headline, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {business.name || "Business"}
            </div>
            <div style={{ ...TS.caption, color: C.sub }}>Assignment builder</div>
          </div>
          <div style={{ flex: 1 }} />
          {uploading && (
            <span style={{ ...TS.caption, color: C.orange, fontWeight: 700 }}>Uploading media…</span>
          )}
          <button
            onClick={handleSave}
            disabled={saving || uploading}
            style={{
              background: C.blue,
              color: "#fff",
              border: "none",
              borderRadius: 12,
              padding: "10px 20px",
              fontSize: 14,
              fontWeight: 700,
              fontFamily: FONT,
              cursor: saving || uploading ? "default" : "pointer",
              opacity: saving || uploading ? 0.6 : 1,
              boxShadow: "0 4px 14px rgba(0,122,255,0.28)",
              whiteSpace: "nowrap",
            }}
          >
            {saving ? "Saving…" : assignmentId ? "Save changes" : "Create module"}
          </button>
        </div>
      </div>

      {/* -------------------------- Body: full width --------------------------- */}
      <div style={{ display: "flex", alignItems: "flex-start", gap: 0, minHeight: "calc(100vh - 60px)" }}>
        <aside
          aria-label="Slide and content controls"
          style={{
            width: 252,
            flex: "0 0 252px",
            alignSelf: "stretch",
            position: "sticky",
            top: 61,
            height: "calc(100vh - 61px)",
            overflowY: "auto",
            boxSizing: "border-box",
            padding: "22px 14px 28px",
            background: "#FFFFFF",
            borderRight: `1px solid ${C.sep}`,
          }}
        >
          <div style={{ ...TS.micro, color: C.sub, padding: "0 8px", marginBottom: 10 }}>Presentation</div>
          <button
            type="button"
            onClick={addSlide}
            style={{
              width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 8,
              border: "none", borderRadius: 11, padding: "11px 12px", background: C.blue,
              color: "#fff", font: `700 13px ${FONT}`, cursor: "pointer",
              boxShadow: "0 4px 12px rgba(0,122,255,.18)",
            }}
          >
            <span style={{ fontSize: 18, lineHeight: 1 }}>＋</span> Create new slide
          </button>

          <div style={{ ...TS.micro, color: C.sub, padding: "0 8px", margin: "22px 0 9px" }}>
            Slides · {slides.length}
          </div>
          {slides.length === 0 ? (
            <div style={{ padding: "12px 9px", color: C.sub, fontSize: 12, lineHeight: 1.5 }}>
              Your slide list will appear here. Create a slide to begin.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
              {slides.map((slide, si) => {
                const active = activeSlideIndex === si;
                return (
                  <button
                    key={slide.id}
                    type="button"
                    onClick={() => {
                      setActiveSlideIndex(si);
                      document.getElementById(`assignment-slide-${si}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
                    }}
                    style={{
                      display: "flex", alignItems: "center", gap: 10, width: "100%", textAlign: "left",
                      border: `1px solid ${active ? "rgba(0,122,255,.28)" : "transparent"}`,
                      borderRadius: 10, padding: "10px 9px", cursor: "pointer",
                      background: active ? "rgba(0,122,255,.08)" : "transparent",
                      color: active ? C.blue : C.text, fontFamily: FONT,
                    }}
                  >
                    <span style={{
                      width: 27, height: 27, flex: "0 0 27px", display: "grid", placeItems: "center",
                      borderRadius: 8, background: active ? C.blue : C.bg, color: active ? "#fff" : C.sub,
                      fontSize: 12, fontWeight: 800,
                    }}>{si + 1}</span>
                    <span style={{ minWidth: 0, flex: 1 }}>
                      <span style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 12.5, fontWeight: 700 }}>
                        {slide.title.trim() || `Untitled slide ${si + 1}`}
                      </span>
                      <span style={{ display: "block", color: C.sub, fontSize: 11, marginTop: 2 }}>
                        {slide.blocks.length} content item{slide.blocks.length === 1 ? "" : "s"}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          <div style={{ borderTop: `1px solid ${C.sep}`, margin: "20px 2px 17px" }} />
          <div style={{ ...TS.micro, color: C.sub, padding: "0 8px", marginBottom: 5 }}>Add to selected slide</div>
          <div style={{ padding: "0 8px", color: C.sub, fontSize: 11.5, lineHeight: 1.45, marginBottom: 11 }}>
            {slides.length ? `Slide ${Math.min(activeSlideIndex + 1, slides.length)} is selected.` : "Create a slide first to add content."}
          </div>
          {([
            ["text", "＋", "Text block"],
            ["heading", "H", "Heading"],
            ["callout", "▤", "Callout"],
            ["table", "▦", "Table"],
            ["divider", "—", "Divider"],
            ["media", "↑", uploading ? "Uploading…" : "Image / media / PDF"],
            ["question", "?", "Question"],
          ] as const).map(([kind, glyph, label]) => (
            <button
              key={kind}
              type="button"
              disabled={!slides.length || (kind === "media" && uploading)}
              onClick={() => addSidebarBlock(kind)}
              style={{
                display: "flex", alignItems: "center", gap: 10, width: "100%", textAlign: "left",
                border: `1px solid ${C.sep}`, borderRadius: 9, padding: "9px 10px", marginBottom: 7,
                background: C.card, color: !slides.length ? C.sub : C.text, font: `600 12.5px ${FONT}`,
                cursor: !slides.length ? "not-allowed" : "pointer", opacity: !slides.length ? .5 : 1,
              }}
            >
              <span style={{ width: 23, height: 23, display: "grid", placeItems: "center", borderRadius: 7, background: "rgba(0,122,255,.09)", color: C.blue, fontWeight: 800 }}>
                {glyph}
              </span>
              {label}
            </button>
          ))}
          <div style={{ margin: "18px 8px 0", color: C.sub, fontSize: 11, lineHeight: 1.5 }}>
            Tip: Select a slide above, then use these controls to build its learning content.
          </div>
        </aside>

        <main style={{ flex: 1, minWidth: 0, padding: "28px clamp(18px, 3vw, 42px) 96px" }}>
        <div style={{ ...TS.micro, color: C.sub, marginBottom: 6 }}>
          {assignmentId ? "Editing module" : "New module"}
        </div>
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", flexWrap: "wrap", gap: 8, marginBottom: 22 }}>
          <h1 style={{ ...TS.title, fontSize: 26, margin: 0 }}>Assignment Builder</h1>
          <span style={{ ...TS.caption, color: C.sub }}>
            {slides.length} slide{slides.length === 1 ? "" : "s"} · {questionCount} question{questionCount === 1 ? "" : "s"}
            {questionCount > 0 && (
              <>
                {" · "}
                <span style={{ color: C.green, fontWeight: 700 }}>{autoCount} auto</span>
                {" / "}
                <span style={{ color: C.blue, fontWeight: 700 }}>{manualCount} you mark</span>
              </>
            )}
          </span>
        </div>

        {loadErr && (
          <div style={{ background: "rgba(255,59,48,0.10)", border: "1px solid rgba(255,59,48,0.35)", color: C.red, borderRadius: 12, padding: "12px 16px", fontSize: 14, fontWeight: 600, marginBottom: 16 }}>
            {loadErr}
          </div>
        )}
        {saveErr && (
          <div style={{ background: "rgba(255,59,48,0.10)", border: "1px solid rgba(255,59,48,0.35)", color: C.red, borderRadius: 12, padding: "12px 16px", fontSize: 14, fontWeight: 600, marginBottom: 16 }}>
            {saveErr}
          </div>
        )}
        {autoMissingKey > 0 && (
          <div style={{ background: "rgba(255,159,10,0.12)", border: "1px solid rgba(255,159,10,0.35)", color: "#8a5300", borderRadius: 12, padding: "12px 16px", fontSize: 14, fontWeight: 600, marginBottom: 16 }}>
            {autoMissingKey} auto-marked question{autoMissingKey === 1 ? " has" : "s have"} no answer key yet —
            the system can't auto-mark without it (those fall back to you).
          </div>
        )}

        {loading ? (
          <div style={{ padding: "64px 0", textAlign: "center", ...TS.body, color: C.sub }}>Loading module…</div>
        ) : (
          <>
            {/* ------------------------------ Basics ------------------------------ */}
            <div style={{ ...TS.micro, color: C.sub, marginBottom: 8 }}>Details</div>
            <div style={{ ...CARD, padding: "20px 22px", marginBottom: 28 }}>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
                <div style={{ gridColumn: "1 / -1" }}>
                  <FieldLabel>Module title</FieldLabel>
                  <input
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="e.g. Workplace Safety — Week 1"
                    style={inputStyle}
                    onFocus={(e) => focusBorder(true, e)}
                    onBlur={(e) => focusBorder(false, e)}
                  />
                </div>
                <div style={{ gridColumn: "1 / -1" }}>
                  <FieldLabel>Description</FieldLabel>
                  <textarea
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    rows={2}
                    placeholder="What will trainees learn in this module?"
                    style={{ ...inputStyle, resize: "vertical" }}
                    onFocus={(e) => focusBorder(true, e)}
                    onBlur={(e) => focusBorder(false, e)}
                  />
                </div>
                <div>
                  <FieldLabel>Pass mark (%)</FieldLabel>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={passmark}
                    onChange={(e) => setPassmark(e.target.value)}
                    style={inputStyle}
                    onFocus={(e) => focusBorder(true, e)}
                    onBlur={(e) => focusBorder(false, e)}
                  />
                </div>
                <div>
                  <FieldLabel>Status</FieldLabel>
                  <select
                    value={status}
                    onChange={(e) => setStatus(e.target.value)}
                    style={{ ...inputStyle, appearance: "none", cursor: "pointer" }}
                  >
                    <option value="published">Published</option>
                    <option value="draft">Draft</option>
                  </select>
                </div>
                <div style={{ gridColumn: "1 / -1" }}>
                  <FieldLabel>Next module unlocks…</FieldLabel>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 10 }}>
                    <button
                      type="button"
                      onClick={() => setUnlockNext("completed")}
                      style={unlockOptionStyle(unlockNext === "completed")}
                    >
                      <div
                        style={{
                          ...TS.caption,
                          fontWeight: 700,
                          color: unlockNext === "completed" ? C.blue : C.text,
                          marginBottom: 3,
                        }}
                      >
                        After all questions are completed
                      </div>
                      <div style={{ ...TS.caption, fontWeight: 400, color: C.sub }}>
                        Default — the next module opens once every question is graded. Auto-marked
                        questions grade the moment the trainee submits; you mark the rest.
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setUnlockNext("any")}
                      style={unlockOptionStyle(unlockNext === "any")}
                    >
                      <div
                        style={{
                          ...TS.caption,
                          fontWeight: 700,
                          color: unlockNext === "any" ? C.blue : C.text,
                          marginBottom: 3,
                        }}
                      >
                        Even without completing all questions
                      </div>
                      <div style={{ ...TS.caption, fontWeight: 400, color: C.sub }}>
                        The next module opens as soon as the trainee submits — skipped questions are
                        allowed and marking is not required first.
                      </div>
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* ------------------------------ Slides ------------------------------ */}
            <div style={{ ...TS.micro, color: C.sub, marginBottom: 8 }}>Slides</div>

            {slides.length === 0 && (
              <div
                style={{
                  ...CARD,
                  padding: "48px 24px",
                  textAlign: "center",
                  borderStyle: "dashed",
                  marginBottom: 20,
                }}
              >
                <div style={{ ...TS.headline, marginBottom: 6 }}>No slides yet</div>
                <div style={{ ...TS.body, color: C.sub, marginBottom: 18 }}>
                  Slides are numbered 1, 2, 3… — add learning content, media and questions to each one.
                </div>
                <button
                  onClick={addSlide}
                  style={{
                    background: C.blue,
                    color: "#fff",
                    border: "none",
                    borderRadius: 12,
                    padding: "11px 20px",
                    fontSize: 14,
                    fontWeight: 700,
                    fontFamily: FONT,
                    cursor: "pointer",
                  }}
                >
                  Create the first slide
                </button>
              </div>
            )}

            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              {slides.map((slide, si) => (
                <div
                  key={slide.id}
                  id={`assignment-slide-${si}`}
                  onClick={() => setActiveSlideIndex(si)}
                  style={{ ...CARD, padding: "18px 20px", scrollMarginTop: 82, borderColor: activeSlideIndex === si ? "rgba(0,122,255,.38)" : C.sep, boxShadow: activeSlideIndex === si ? "0 0 0 2px rgba(0,122,255,.06), 0 12px 32px rgba(0,0,0,.06)" : SHADOW }}
                >
                  {/* Slide header — numbered 1, 2, 3… */}
                  <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 14 }}>
                    <div
                      style={{
                        width: 34,
                        height: 34,
                        borderRadius: 10,
                        background: "rgba(0,122,255,0.10)",
                        color: C.blue,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        fontWeight: 800,
                        fontSize: 15,
                        flexShrink: 0,
                      }}
                    >
                      {si + 1}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ ...TS.headline, fontSize: 17 }}>Slide {si + 1}</div>
                      <div style={{ ...TS.caption, color: C.sub }}>
                        {slide.blocks.length} block{slide.blocks.length === 1 ? "" : "s"}
                      </div>
                    </div>
                    <MiniIconBtn title="Move up" onClick={() => moveSlide(si, -1)} disabled={si === 0}>
                      <IconArrowUp />
                    </MiniIconBtn>
                    <MiniIconBtn title="Move down" onClick={() => moveSlide(si, 1)} disabled={si === slides.length - 1}>
                      <IconArrowDown />
                    </MiniIconBtn>
                    <MiniIconBtn title="Delete slide" danger onClick={() => removeSlide(si)}>
                      <IconTrash />
                    </MiniIconBtn>
                  </div>

                  <FieldLabel>Slide title (optional)</FieldLabel>
                  <input
                    value={slide.title}
                    onChange={(e) => setSlide(si, (s) => ({ ...s, title: e.target.value }))}
                    placeholder={`Slide ${si + 1} title`}
                    style={{ ...inputStyle, marginBottom: 12 }}
                    onFocus={(e) => focusBorder(true, e)}
                    onBlur={(e) => focusBorder(false, e)}
                  />

                  {/* Blocks */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                    {slide.blocks.map((block) => {
                      if (block.type === "text") {
                        const lvl = block.level ?? "body";
                        const preset = HEADING_PRESETS[lvl];
                        return (
                          <div key={block.id} style={BLOCK_BOX}>
                            <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10, flexWrap: "wrap" }}>
                              <BlockTag tone="blue">Text</BlockTag>
                              <div style={{ flex: 1 }} />
                              <AlignPicker value={block.align} onChange={(al) => updateBlock(si, block.id, { align: al })} />
                              <MiniIconBtn title="Remove text block" danger onClick={() => removeBlock(si, block.id)}>
                                <IconTrash />
                              </MiniIconBtn>
                            </div>
                            <StyleBar block={block} onChange={(patch) => updateBlock(si, block.id, patch)} />
                            <FormatBar onFormat={(f) => applyMarkup(si, block.id, f, "text")} />
                            <textarea
                              ref={(el) => { taRefs.current[block.id] = el; }}
                              value={block.text}
                              onChange={(e) => updateBlock(si, block.id, { text: e.target.value })}
                              onKeyDown={(e) => handleFormatShortcut(e, si, block.id, "text")}
                              rows={3}
                              placeholder={lvl === "body" ? "Write the learning content…" : "Heading text…"}
                              style={{ ...inputStyle, background: C.card, resize: "vertical", textAlign: block.align, ...(block.bold ? { fontWeight: 700 } : {}), ...(block.italic ? { fontStyle: "italic" } : {}) }}
                              onFocus={(e) => focusBorder(true, e)}
                              onBlur={(e) => focusBorder(false, e)}
                            />
                            {block.text.trim().length > 0 && (
                              <div
                                style={{
                                  marginTop: 8,
                                  background: C.card,
                                  border: `1px dashed ${C.sep}`,
                                  borderRadius: 10,
                                  padding: "9px 12px",
                                }}
                              >
                                <span style={{ ...TS.micro, color: C.sub, display: "block", marginBottom: 4 }}>Preview</span>
                                <div
                                  style={{
                                    ...(lvl === "body" ? { ...preset, margin: 0 } : preset),
                                    ...(block.color ? { color: block.color } : {}),
                                    ...(block.fontSize ? { fontSize: block.fontSize } : {}),
                                    ...(block.bold ? { fontWeight: 700 } : {}),
                                    ...(block.italic ? { fontStyle: "italic" } : {}),
                                    textAlign: block.align,
                                    whiteSpace: "pre-wrap",
                                  }}
                                >
                                  {renderFormatted(block.text)}
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      }
                      if (block.type === "callout") {
                        return (
                          <CalloutEditor
                            key={block.id}
                            block={block}
                            onChange={(patch) => updateBlock(si, block.id, patch)}
                            onRemove={() => removeBlock(si, block.id)}
                          />
                        );
                      }
                      if (block.type === "table") {
                        return (
                          <TableEditor
                            key={block.id}
                            block={block}
                            onChange={(patch) => updateBlock(si, block.id, patch)}
                            onRemove={() => removeBlock(si, block.id)}
                          />
                        );
                      }
                      if (block.type === "divider") {
                        return (
                          <div key={block.id} style={BLOCK_BOX}>
                            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                              <BlockTag tone="blue">Divider</BlockTag>
                              <div style={{ flex: 1, height: 1, background: C.sep }} />
                              <MiniIconBtn title="Remove divider" danger onClick={() => removeBlock(si, block.id)}>
                                <IconTrash />
                              </MiniIconBtn>
                            </div>
                          </div>
                        );
                      }

                      if (block.type === "media") {
                        const url = mediaUrl(block.path);
                        return (
                          <div key={block.id} style={BLOCK_BOX}>
                            <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10, flexWrap: "wrap" }}>
                              <BlockTag tone="purple">Media</BlockTag>
                              <span style={{ color: C.purple, display: "inline-flex", flexShrink: 0 }}>
                                {block.kind === "image" ? (
                                  <IconImage />
                                ) : block.kind === "video" ? (
                                  <IconVideo />
                                ) : block.kind === "audio" ? (
                                  <IconAudio />
                                ) : (
                                  <IconFile />
                                )}
                              </span>
                              <span style={{ ...TS.caption, color: C.sub }}>
                                {formatBytes(block.size)}
                              </span>
                              <div style={{ flex: 1 }} />
                              <MiniIconBtn title="Remove media" danger onClick={() => removeBlock(si, block.id)}>
                                <IconTrash />
                              </MiniIconBtn>
                            </div>
                            {block.kind === "image" && (
                                <img src={url} alt={block.name} style={{ width: "100%", maxHeight: 280, borderRadius: 10, display: "block" }} />
                            )}
                            {block.kind === "video" && (
                                <video src={url} controls style={{ width: "100%", borderRadius: 10, display: "block", background: "#000" }} />
                            )}
                            {block.kind === "audio" && (
                                <audio src={url} controls style={{ width: "100%", display: "block" }} />
                            )}
                            {block.kind === "pdf" && (
                              /* Compact preview — the trainee's viewer fills
                                 the screen edge-to-edge. No link, browser
                                 PDF controls hidden. */
                              <iframe
                                src={`${url}#toolbar=0&navpanes=0`}
                                title="PDF"
                                loading="lazy"
                                style={{ width: "100%", height: 240, borderRadius: 10, display: "block", border: `1px solid ${C.sep}`, background: "#fff" }}
                              />
                            )}
                            {block.kind === "file" && (
                              <a href={url} target="_blank" rel="noreferrer" style={{ ...TS.caption, color: C.blue, display: "inline-flex", alignItems: "center", gap: 7, textDecoration: "none" }}>
                                <IconFile /> Open file
                              </a>
                            )}
                          </div>
                        );
                      }

                      // question
                      const ans: AnswerKeyEntry = block.answer ?? {};
                      const matchMode: TextMatchMode = ans.matchMode ?? "keywords";
                      const singleKeyMissing = block.autoMark && block.kind === "single" && !ans.singleCorrect;
                      const multiKeyMissing =
                        block.autoMark && block.kind === "multi" && !(ans.multiCorrect ?? []).filter((s) => s.trim()).length;
                      const textKeyMissing =
                        block.autoMark &&
                        (block.kind === "short" || block.kind === "long") &&
                        !(ans.accepted ?? []).filter((s) => s.trim()).length;
                      return (
                        <div key={block.id} style={BLOCK_BOX}>
                          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10, flexWrap: "wrap" }}>
                            <BlockTag tone="green">Question</BlockTag>
                            <div style={{ flex: 1 }} />
                            <MarksInput value={block.marks} onChange={(v) => updateBlock(si, block.id, { marks: v })} />
                            <GraderPicker auto={block.autoMark} onChange={(v) => updateBlock(si, block.id, { autoMark: v })} />
                            <MiniIconBtn title="Remove question" danger onClick={() => removeBlock(si, block.id)}>
                              <IconTrash />
                            </MiniIconBtn>
                          </div>
                          <FormatBar onFormat={(f) => applyMarkup(si, block.id, f, "prompt")} />
                          <textarea
                            ref={(el) => { taRefs.current[block.id] = el; }}
                            value={block.prompt}
                            onChange={(e) => updateBlock(si, block.id, { prompt: e.target.value })}
                            onKeyDown={(e) => handleFormatShortcut(e, si, block.id, "prompt")}
                            rows={2}
                            placeholder="Type the question…"
                            style={{ ...inputStyle, background: C.card, resize: "vertical", marginBottom: 10 }}
                            onFocus={(e) => focusBorder(true, e)}
                            onBlur={(e) => focusBorder(false, e)}
                          />
                          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, alignItems: "start" }}>
                            <div>
                              <FieldLabel>Answer type</FieldLabel>
                              <select
                                value={block.kind}
                                onChange={(e) => changeKind(si, block, e.target.value as QuestionKind)}
                                style={{ ...inputStyle, background: C.card, appearance: "none", cursor: "pointer" }}
                              >
                                <option value="short">Short answer</option>
                                <option value="long">Long answer (essay)</option>
                                <option value="single">Single choice</option>
                                <option value="multi">Multiple select</option>
                              </select>
                            </div>
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: 10,
                                background: C.card,
                                border: `1px solid ${C.sep}`,
                                borderRadius: 10,
                                padding: "12px 14px",
                                minHeight: 47,
                                boxSizing: "border-box",
                              }}
                            >
                              <Toggle on={block.required} onChange={(v) => updateBlock(si, block.id, { required: v })} />
                              <span style={{ ...TS.caption, color: C.sub }}>
                                Required — trainee must answer before submitting
                              </span>
                            </div>
                          </div>

                          {(block.kind === "single" || block.kind === "multi") && (
                            <div style={{ marginTop: 10 }}>
                              <FieldLabel
                                hint={
                                  block.kind === "single"
                                    ? "Tap the green circle beside the correct option."
                                    : "Tap every correct option — the trainee must select exactly these."
                                }
                              >
                                Options &amp; correct answer
                              </FieldLabel>
                              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                                {block.options.map((opt, oi) => {
                                  const isCorrect =
                                    block.kind === "single"
                                      ? ans.singleCorrect === opt
                                      : Array.isArray(ans.multiCorrect) && ans.multiCorrect.includes(opt);
                                  return (
                                    <div key={oi} style={{ display: "flex", gap: 8, alignItems: "center" }}>
                                      <CorrectGlyph
                                        kind={block.kind}
                                        on={isCorrect}
                                        onClick={() => toggleCorrect(si, block, opt)}
                                      />
                                      <input
                                        value={opt}
                                        onChange={(e) => editOption(si, block, oi, e.target.value)}
                                        placeholder={`Option ${oi + 1}`}
                                        style={{ ...inputStyle, background: C.card }}
                                        onFocus={(e) => focusBorder(true, e)}
                                        onBlur={(e) => focusBorder(false, e)}
                                      />
                                      <MiniIconBtn title="Remove option" danger onClick={() => removeOption(si, block, oi)}>
                                        <IconTrash />
                                      </MiniIconBtn>
                                    </div>
                                  );
                                })}
                                <button
                                  type="button"
                                  onClick={() => updateBlock(si, block.id, { options: [...block.options, ""] })}
                                  style={{
                                    alignSelf: "flex-start",
                                    background: "transparent",
                                    border: `1.5px dashed ${C.sep}`,
                                    color: C.blue,
                                    borderRadius: 9,
                                    padding: "8px 14px",
                                    fontSize: 13,
                                    fontWeight: 600,
                                    fontFamily: FONT,
                                    cursor: "pointer",
                                  }}
                                >
                                  + Add option
                                </button>
                              </div>
                              {(singleKeyMissing || multiKeyMissing) && (
                                <div style={{ ...TS.caption, color: C.orange, marginTop: 8 }}>
                                  Mark the correct option{block.kind === "multi" ? "s" : ""} so the system can auto-mark this question.
                                </div>
                              )}
                            </div>
                          )}

                          {(block.kind === "short" || block.kind === "long") && (
                            <div style={{ marginTop: 10, background: C.card, border: `1px solid ${C.sep}`, borderRadius: 10, padding: 12 }}>
                              <FieldLabel
                                hint={
                                  block.autoMark
                                    ? "How the system compares the trainee's text with your accepted answers."
                                    : "Kept for reference — used to auto-mark if you switch this question on later."
                                }
                              >
                                Match mode
                              </FieldLabel>
                              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                                <select
                                  value={matchMode}
                                  onChange={(e) => setAnswer(si, block, { matchMode: e.target.value as TextMatchMode })}
                                  style={{ ...inputStyle, background: C.bg, appearance: "none", cursor: "pointer" }}
                                >
                                  <option value="keywords">Keywords — mention N key terms</option>
                                  <option value="contains">Contains phrase — includes any phrase</option>
                                  <option value="exact">Exact — equals one of these</option>
                                </select>
                                {matchMode === "keywords" && (
                                  <input
                                    type="number"
                                    min={1}
                                    value={ans.minKeywords ?? Math.max(1, (ans.accepted ?? []).filter((s) => s.trim()).length)}
                                    onChange={(e) =>
                                      setAnswer(si, block, { minKeywords: Math.max(1, Number(e.target.value) || 1) })
                                    }
                                    style={{ ...inputStyle, background: C.bg }}
                                    onFocus={(e) => focusBorder(true, e)}
                                    onBlur={(e) => focusBorder(false, e)}
                                  />
                                )}
                              </div>
                              {matchMode === "keywords" && (
                                <div style={{ ...TS.caption, color: C.sub, marginTop: 4 }}>
                                  Minimum number of key terms the answer must contain (whole words, any order).
                                </div>
                              )}

                              <div style={{ marginTop: 10 }}>
                                <FieldLabel hint="One accepted answer / key term per line. With Keywords, a tick needs at least the minimum above.">
                                  Accepted answers / key terms
                                </FieldLabel>
                                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                                  {(ans.accepted ?? []).map((acc, ai) => (
                                    <div key={ai} style={{ display: "flex", gap: 8, alignItems: "center" }}>
                                      <input
                                        value={acc}
                                        onChange={(e) =>
                                          setAnswer(si, block, {
                                            accepted: (ans.accepted ?? []).map((a, k) => (k === ai ? e.target.value : a)),
                                          })
                                        }
                                        placeholder={`Accepted answer ${ai + 1}`}
                                        style={{ ...inputStyle, background: C.bg }}
                                        onFocus={(ev) => focusBorder(true, ev)}
                                        onBlur={(ev) => focusBorder(false, ev)}
                                      />
                                      <MiniIconBtn
                                        title="Remove"
                                        danger
                                        onClick={() =>
                                          setAnswer(si, block, {
                                            accepted: (ans.accepted ?? []).filter((_, k) => k !== ai),
                                          })
                                        }
                                      >
                                        <IconTrash />
                                      </MiniIconBtn>
                                    </div>
                                  ))}
                                  <button
                                    type="button"
                                    onClick={() => setAnswer(si, block, { accepted: [...(ans.accepted ?? []), ""] })}
                                    style={{
                                      alignSelf: "flex-start",
                                      background: "transparent",
                                      border: `1.5px dashed ${C.sep}`,
                                      color: C.blue,
                                      borderRadius: 9,
                                      padding: "8px 14px",
                                      fontSize: 13,
                                      fontWeight: 600,
                                      fontFamily: FONT,
                                      cursor: "pointer",
                                    }}
                                  >
                                    + Add accepted answer
                                  </button>
                                </div>
                                {textKeyMissing && (
                                  <div style={{ ...TS.caption, color: C.orange, marginTop: 8 }}>
                                    Add at least one accepted answer so the system can auto-mark this question.
                                  </div>
                                )}
                              </div>
                            </div>
                          )}

                          {/* Model answer / marking note — shown to the trainer only. */}
                          <div style={{ marginTop: 10 }}>
                            <FieldLabel hint="Shown only to you while marking. For auto-marked questions it is a reference, not used in grading.">
                              Model answer / marking note (trainer only)
                            </FieldLabel>
                            <textarea
                              value={ans.feedback ?? ""}
                              onChange={(e) => setAnswer(si, block, { feedback: e.target.value })}
                              rows={2}
                              placeholder="e.g. Accept any four of: dilated LV, reduced EF, global hypokinesia, functional MR…"
                              style={{ ...inputStyle, background: C.card, resize: "vertical" }}
                              onFocus={(e) => focusBorder(true, e)}
                              onBlur={(e) => focusBorder(false, e)}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Add-block row */}
                  <div style={{ display: "flex", gap: 8, marginTop: 14, flexWrap: "wrap" }}>
                    {[
                      {
                        label: "Text",
                        icon: <span style={{ fontWeight: 800 }}>T</span>,
                        onClick: () => addBlock(si, { type: "text", id: uid(), text: "", align: "left" }),
                      },
                      {
                        label: "Heading",
                        icon: <span style={{ fontWeight: 800 }}>H</span>,
                        onClick: () => addBlock(si, { type: "text", id: uid(), text: "", align: "left", level: "h2" }),
                      },
                      {
                        label: "Callout",
                        icon: <span style={{ fontWeight: 800 }}>!</span>,
                        onClick: () => addBlock(si, { type: "callout", id: uid(), variant: "info", title: "", body: "", align: "left" }),
                      },
                      {
                        label: "Table",
                        icon: <span style={{ fontWeight: 800 }}>▦</span>,
                        onClick: () => addBlock(si, { type: "table", id: uid(), headers: ["", ""], rows: [["", ""]], striped: true, align: "left" }),
                      },
                      {
                        label: "Divider",
                        icon: <span style={{ fontWeight: 800 }}>—</span>,
                        onClick: () => addBlock(si, { type: "divider", id: uid() }),
                      },
                      {
                        label: uploading ? "Uploading…" : "Media / PDF",
                        icon: <IconUpload />,
                        onClick: () => {
                          if (uploading) return;
                          targetSlideRef.current = si;
                          fileRef.current?.click();
                        },
                      },
                      {
                        label: "Question",
                        icon: <span style={{ fontWeight: 800 }}>?</span>,
                        onClick: () =>
                          addBlock(si, {
                            type: "question",
                            id: uid(),
                            prompt: "",
                            kind: "long",
                            options: [],
                            required: true,
                            autoMark: false,
                            marks: 1,
                          }),
                      },
                    ].map((b) => (
                      <button
                        key={b.label}
                        type="button"
                        onClick={b.onClick}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 8,
                          background: C.card,
                          border: `1.5px dashed ${C.sep}`,
                          color: C.text,
                          borderRadius: 10,
                          padding: "9px 16px",
                          fontSize: 13,
                          fontWeight: 600,
                          fontFamily: FONT,
                          cursor: "pointer",
                        }}
                      >
                        <span style={{ color: C.blue, display: "inline-flex" }}>{b.icon}</span>
                        {b.label}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>

            {/* Add slide */}
            <button
              type="button"
              onClick={addSlide}
              style={{
                marginTop: 16,
                width: "100%",
                background: C.card,
                border: `1.5px dashed ${C.blue}`,
                color: C.blue,
                borderRadius: 16,
                padding: "16px",
                fontSize: 15,
                fontWeight: 700,
                fontFamily: FONT,
                cursor: "pointer",
              }}
            >
              + Add slide {slides.length + 1}
            </button>

            {/* Hidden media input */}
            <input
              ref={fileRef}
              type="file"
              accept="image/*,audio/*,video/*,.pdf,.doc,.docx,.ppt,.pptx,.txt"
              style={{ display: "none" }}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void handleUpload(f);
              }}
            />
          </>
        )}
        </main>
      </div>
    </div>
  );
}
