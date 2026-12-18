import React, { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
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
  'Calibri, Carlito, "Segoe UI", -apple-system, BlinkMacSystemFont, Roboto, "Helvetica Neue", Arial, sans-serif';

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

const SHADOW = "0 1px 2px rgba(0,0,0,0.04), 0 8px 20px rgba(0,0,0,0.05)";
const CARD: React.CSSProperties = {
  background: C.card,
  border: `1px solid ${C.sep}`,
  borderRadius: 6,
  boxShadow: SHADOW,
  width: "100%",
  boxSizing: "border-box",
};

/* Full-height document shell, shaped like a single MS Word document: one
   uniform white page sheet centred on a grey desk — no header at all, the
   pinned footer (status bar) is the only chrome. These few rules carry what
   inline styles cannot: true viewport height (100dvh with a 100vh fallback)
   and the sheet margins on large screens vs edge-to-edge on phones. */
const PLAYER_CSS = `
.els-root{height:100vh;height:100dvh;display:flex;flex-direction:column;overflow:hidden}
.els-body{flex:1;display:flex;min-height:0}
.els-scroll{flex:1;min-width:0;overflow-y:auto;-webkit-overflow-scrolling:touch}
.els-foot{flex-shrink:0}
.els-page{background:#fff;min-height:100%;margin:20px auto 28px;padding:44px 56px 64px;box-shadow:0 1px 2px rgba(0,0,0,0.07),0 10px 28px rgba(0,0,0,0.06)}
.els-qinput{width:100%;box-sizing:border-box;-webkit-appearance:none;appearance:none;background:transparent;border:none;border-bottom:1px solid #98A2B3;border-radius:0;padding:8px 2px;font-family:inherit;font-size:15px;line-height:1.5;color:#1C1C1E;outline:none}
.els-qinput:focus{border-bottom-color:#2E74B5;box-shadow:0 1px 0 #2E74B5}
.els-qinput::placeholder{color:#B0B0B6}
.els-qarea{width:100%;box-sizing:border-box;-webkit-appearance:none;appearance:none;background:#fff;border:1px solid #B9C4CE;border-radius:0;padding:12px 14px;font-family:inherit;font-size:15px;line-height:1.55;color:#1C1C1E;outline:none;resize:vertical;display:block}
.els-qarea:focus{border-color:#2E74B5;box-shadow:0 0 0 3px rgba(46,116,181,0.12)}
.els-qarea::placeholder{color:#B0B0B6}
.els-opt{display:flex;align-items:flex-start;gap:10px;padding:5px 0;cursor:pointer;line-height:1.5;font-size:15px;color:#1C1C1E}
.els-opt:hover .els-optkey,.els-opt:hover .els-optlabel{color:#2E74B5}
@media (max-width:899.98px){
  .els-page{box-shadow:none;margin:0 auto;padding:26px 20px 44px}
}
`;

const MEDIA_BUCKET = "assignment-media";

/* ================================= types ================================== */

type Align = "left" | "center" | "right" | "justify";
type MediaKind = "image" | "video" | "audio" | "pdf" | "file";
type QuestionKind = "short" | "long" | "single" | "multi";
type TextLevel = "body" | "h1" | "h2" | "h3";
type CalloutVariant = "info" | "tip" | "warning" | "success";

interface TextBlock {
  type: "text";
  id: string;
  text: string;
  align: Align;
  /* Design controls added for rich training material. All optional and
     backward-compatible — a plain text block from an older module normalizes
     to level "body" with no colour/size overrides. */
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

/* Heading presets mirror the trainer's mockup: H1 navy with a hairline rule
   beneath, H2 dark bold, H3 uppercase medium-blue. The trainer can still
   override colour/size per block. */
const HEADING_PRESETS: Record<TextLevel, Record<string, string | number>> = {
  body: { fontSize: 16, lineHeight: 1.6 },
  h1: { fontSize: 21, fontWeight: 600, color: "#2E74B5", marginTop: 18, marginBottom: 8, lineHeight: 1.3 },
  h2: { fontSize: 17.5, fontWeight: 600, color: "#2E74B5", marginTop: 14, marginBottom: 6, lineHeight: 1.3 },
  h3: { fontSize: 14.5, fontWeight: 600, color: "#1F4D79", marginTop: 12, marginBottom: 4, lineHeight: 1.3 },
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
}

interface AssignmentRow {
  id: string;
  title: string;
  description: string | null;
  passmark: number;
  content: AssignmentContent | null;
}

interface SubmissionRow {
  id: string;
  answers: Record<string, string | string[]> | null;
  submitted_at: string | null;
  graded_at: string | null;
  grade: number | null;
}

interface BusinessInfo {
  name: string;
  phone: string;
  logo: string | null;
}

type AnswerValue = string | string[];
type AnswerMap = Record<string, AnswerValue>;

/* ================================ helpers ================================= */

function kindOf(mime: string): MediaKind {
  if (mime === "application/pdf" || mime === "application/x-pdf") return "pdf";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("image/")) return "image";
  return "file";
}

function mediaUrl(path: string): string {
  return supabase.storage.from(MEDIA_BUCKET).getPublicUrl(path).data.publicUrl;
}

function normalizeBlock(raw: any): Block | null {
  if (!raw || typeof raw !== "object") return null;
  if (raw.type === "text") {
    return {
      type: "text",
      id: typeof raw.id === "string" ? raw.id : `b-${Math.random()}`,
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
      id: typeof raw.id === "string" ? raw.id : `b-${Math.random()}`,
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
      id: typeof raw.id === "string" ? raw.id : `b-${Math.random()}`,
      headers,
      rows,
      striped: raw.striped === true,
      align: raw.align === "center" || raw.align === "right" || raw.align === "justify" ? raw.align : "left",
    };
  }
  if (raw.type === "divider") {
    return { type: "divider", id: typeof raw.id === "string" ? raw.id : `b-${Math.random()}` };
  }
  if (raw.type === "media") {
    if (typeof raw.path !== "string" || !raw.path) return null;
    return {
      type: "media",
      id: typeof raw.id === "string" ? raw.id : `b-${Math.random()}`,
      path: raw.path,
      name: typeof raw.name === "string" ? raw.name : "Media",
      mime: typeof raw.mime === "string" ? raw.mime : "application/octet-stream",
      size: typeof raw.size === "number" ? raw.size : 0,
      // PDFs uploaded before inline PDF support stored kind "file" — the
      // kindOf fallback re-derives it from the mime so they embed too.
      kind: (["image", "video", "audio", "pdf"] as MediaKind[]).includes(raw.kind)
        ? raw.kind
        : kindOf(raw.mime ?? ""),
    };
  }
  if (raw.type === "question") {
    return {
      type: "question",
      id: typeof raw.id === "string" ? raw.id : `b-${Math.random()}`,
      prompt: typeof raw.prompt === "string" ? raw.prompt : "",
      kind: (["short", "long", "single", "multi"] as QuestionKind[]).includes(raw.kind) ? raw.kind : "long",
      options: Array.isArray(raw.options) ? raw.options.map(String) : [],
      required: raw.required !== false,
    };
  }
  return null;
}

function parseContent(raw: any): AssignmentContent {
  if (raw && Array.isArray(raw.slides)) {
    return {
      slides: raw.slides.map((s: any, i: number) => ({
        id: typeof s?.id === "string" ? s.id : `s-${i}`,
        title: typeof s?.title === "string" ? s.title : "",
        blocks: Array.isArray(s?.blocks) ? (s.blocks.map(normalizeBlock).filter(Boolean) as Block[]) : [],
      })),
    };
  }
  return { slides: [] };
}

function isAnswered(v: AnswerValue | undefined): boolean {
  if (Array.isArray(v)) return v.length > 0;
  return typeof v === "string" && v.trim().length > 0;
}

function answerToText(v: AnswerValue | undefined): string {
  if (Array.isArray(v)) return v.join(", ");
  return typeof v === "string" ? v : "";
}

/* The effective mark per question, read from the submission's answers
   jsonb (written by TrainerSubmissions.tsx): the trainer's tick/cross
   under "_marks" wins; questions the trainer left to the system carry the
   auto result under "_auto" (mark + reason). */
interface EffectiveMark {
  mark: "tick" | "cross";
  auto: boolean;
  reason?: string;
}

function effectiveMarks(answers: any): Record<string, EffectiveMark> {
  const out: Record<string, EffectiveMark> = {};
  const auto = (answers as any)?._auto;
  if (auto && typeof auto === "object") {
    for (const [k, v] of Object.entries(auto)) {
      const rec: any = v;
      if (rec && (rec.mark === "tick" || rec.mark === "cross")) {
        out[k] = {
          mark: rec.mark,
          auto: true,
          reason: typeof rec.reason === "string" ? rec.reason : undefined,
        };
      }
    }
  }
  const manual = (answers as any)?._marks;
  if (manual && typeof manual === "object") {
    for (const [k, v] of Object.entries(manual)) {
      if (v === "tick" || v === "cross") out[k] = { mark: v, auto: false };
    }
  }
  return out;
}

/* Always a valid uuid — safe to use for database id columns,
   even if the table has no default on "id". */
function newId(): string {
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

function displayName(u: any): string {
  if (!u) return "Trainee";
  return (
    u.name ??
    u.fullName ??
    u.full_name ??
    u.username ??
    (typeof u.email === "string" ? u.email.split("@")[0] : null) ??
    "Trainee"
  );
}

/* Tolerant reads: different apps store these fields under different names. */
function readTenantId(u: any): string | null {
  if (!u) return null;
  const t =
    u.tenantId ??
    u.tenant_id ??
    u.tenantID ??
    (u.tenant && typeof u.tenant === "object" ? u.tenant.id : null);
  if (typeof t === "string" && t) return t;
  if (typeof t === "number") return String(t);
  return null;
}

function readUserId(u: any): string | null {
  if (!u) return null;
  const v = u.id ?? u.user_id ?? u.userId ?? u.sub;
  if (typeof v === "string" && v) return v;
  if (typeof v === "number") return String(v);
  return null;
}

/* The "Start/Continue" pick the Modules list uses, over one course's modules
   (in order): the first un-submitted module whose predecessor is unlocked per
   that module's unlockNext rule, else the first module still awaiting marks,
   else the first module (everything done → the review view stays reachable).
   Returns the row itself, or null when there are no modules. Pure data
   computation, no React. */
function pickNextModule(courseMods: any[], latest: Record<string, any>): any | null {
  const docOf = (m: any) => (m.data && typeof m.data === "object" ? m.data : {});
  let pending: any = null;
  for (let i = 0; i < courseMods.length; i++) {
    const m = courseMods[i];
    const sub = latest[m.id] ?? null;
    let locked = false;
    if (i > 0) {
      const prev = courseMods[i - 1];
      const prevSub = latest[prev.id];
      if (!prevSub) locked = true;
      else {
        const pd = docOf(prev);
        const unlock =
          typeof pd.unlockNext === "string"
            ? pd.unlockNext
            : pd.content && typeof pd.content === "object" && typeof pd.content.unlockNext === "string"
              ? pd.content.unlockNext
              : undefined;
        // "any" = submitting unlocks the next module; otherwise the trainer
        // must mark it first (same rule as the list page).
        locked = unlock === "any" ? !prevSub.submitted_at : !prevSub.graded_at;
      }
    }
    if (locked) continue;
    if (!sub) return m;
    if (!pending && sub.submitted_at) pending = m;
  }
  return pending ?? courseMods[0] ?? null;
}

/* PostgREST hides a missing (or role-invisible) column behind a cryptic
   "Could not find the 'x' column ... in the schema cache" message — point
   the trainee at the SQL file that adds the submission columns. */
function schemaHint(msg: string): string {
  return /could not find the .* column/i.test(msg)
    ? `${msg} — run setup_submissions.sql (it adds the missing columns).`
    : msg;
}

function initialOf(name: string): string {
  return (name || "?").trim().charAt(0).toUpperCase();
}

function formatDateTime(iso: string | null): string {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString(undefined, {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

/* ================================= icons ================================== */

const IconChevronLeft = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M15 18l-6-6 6-6" />
  </svg>
);

const IconCheck = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M20 6L9 17l-5-5" />
  </svg>
);

const IconCross = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
    <path d="M18 6L6 18M6 6l12 12" />
  </svg>
);

const IconPhone = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M22 16.92v2a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.79 19.79 0 0 1 2.08 3.18 2 2 0 0 1 4.06 1h2a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L7.09 8.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z" />
  </svg>
);

const IconFile = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7z" />
    <path d="M14 2v5h5" />
  </svg>
);

/* ============================== app bar (shared) =========================== */

function TakerAppBar({ business, userName, onBack }: { business: BusinessInfo; userName: string; onBack: () => void }) {
  return (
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
          onClick={onBack}
          title="Back"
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

        <div style={{ minWidth: 0 }}>
          <div style={{ ...TS.headline, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {business.name || "Training"}
          </div>
          {business.phone && (
            <a
              href={`tel:${business.phone.replace(/\s+/g, "")}`}
              style={{
                ...TS.caption,
                color: C.blue,
                textDecoration: "none",
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                maxWidth: "100%",
                whiteSpace: "nowrap",
              }}
            >
              <IconPhone />
              <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{business.phone}</span>
            </a>
          )}
        </div>

        <div style={{ flex: 1 }} />

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            background: C.bg,
            borderRadius: 999,
            padding: "4px 14px 4px 5px",
            border: `1px solid ${C.sep}`,
          }}
        >
          <div
            style={{
              width: 30,
              height: 30,
              borderRadius: 999,
              background: `linear-gradient(135deg, ${C.green}, #30B0C7)`,
              color: "#fff",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 13,
              fontWeight: 700,
              flexShrink: 0,
            }}
          >
            {initialOf(userName)}
          </div>
          <span style={{ fontSize: 13, fontWeight: 600, color: C.text, whiteSpace: "nowrap" }}>{userName}</span>
        </div>
      </div>
    </div>
  );
}

/* Slide outline shared by the contents drawer: numbered
   steps with a green check once every question on the slide is answered (or,
   for pure-content slides, once the slide has been visited), the current
   slide highlighted with a blue rail. */
function OutlineList({
  slides,
  current,
  visited,
  answers,
  onPick,
}: {
  slides: Slide[];
  current: number;
  visited: Set<number>;
  answers: AnswerMap;
  onPick: (i: number) => void;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", paddingBottom: 10 }}>
      {slides.map((s, i) => {
        const active = i === current;
        const qs = s.blocks.filter((b): b is QuestionBlock => b.type === "question");
        const done = qs.length > 0 ? qs.every((q) => isAnswered(answers[q.id])) : visited.has(i);
        return (
          <button
            key={s.id}
            onClick={() => onPick(i)}
            title={s.title || `Slide ${i + 1}`}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              width: "100%",
              boxSizing: "border-box",
              padding: "9px 14px 9px 11px",
              border: "none",
              borderLeft: `3px solid ${active ? C.blue : "transparent"}`,
              background: active ? "rgba(0,122,255,0.07)" : "transparent",
              fontFamily: FONT,
              cursor: "pointer",
              textAlign: "left",
            }}
          >
            <span
              style={{
                width: 24,
                height: 24,
                borderRadius: 999,
                flexShrink: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: 11.5,
                fontWeight: 800,
                background: done ? "rgba(52,199,89,0.16)" : active ? C.blue : C.bg,
                color: done ? "#1E8E4A" : active ? "#fff" : C.sub,
                border: `1px solid ${done ? "rgba(52,199,89,0.4)" : active ? C.blue : C.sep}`,
              }}
            >
              {done ? <IconCheck /> : i + 1}
            </span>
            <span
              style={{
                fontSize: 13.5,
                fontWeight: active ? 700 : 500,
                color: active ? C.text : C.sub,
                minWidth: 0,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {s.title || `Slide ${i + 1}`}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/* ============================== media renderer ============================= */

function MediaView({ block }: { block: MediaBlock }) {
  const url = mediaUrl(block.path);

  if (block.kind === "image") {
    return (
      <img src={url} alt={block.name} style={{ width: "100%", borderRadius: 6, display: "block", border: `1px solid ${C.sep}` }} />
    );
  }
  if (block.kind === "video") {
    return (
      <video src={url} controls style={{ width: "100%", borderRadius: 6, display: "block", background: "#000" }} />
    );
  }
  if (block.kind === "audio") {
    return (
      <div
        style={{
          background: C.bg,
          border: `1px solid ${C.sep}`,
          borderRadius: 4,
          padding: "12px 14px",
        }}
      >
        <audio src={url} controls style={{ width: "100%", display: "block" }} />
      </div>
    );
  }
  if (block.kind === "pdf") {
    /* Embedded document panel: fills the lesson column's width and most of
       the viewport height inside a subtle frame, so it reads as part of the
       lesson. #toolbar=0&navpanes=0 hides the browser's built-in PDF toolbar
       and thumbnail pane (honored by Chromium-based browsers and webviews;
       Firefox ignores them). */
    return (
      <iframe
        src={`${url}#toolbar=0&navpanes=0`}
        title="PDF"
        loading="lazy"
        style={{
          display: "block",
          width: "100%",
          height: "min(76vh, 900px)",
          border: `1px solid ${C.sep}`,
          borderRadius: 4,
          background: "#FFFFFF",
        }}
      />
    );
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 8,
        background: C.bg,
        border: `1px solid ${C.sep}`,
        borderRadius: 12,
        padding: "11px 15px",
        color: C.blue,
        fontWeight: 600,
        fontSize: 14,
        textDecoration: "none",
      }}
    >
      <IconFile /> Open file
    </a>
  );
}

/* ================================ components =============================== */

/* An option as a lettered line of the document, the way a worksheet lists
   choices: "A. Option text". Selecting marks the line — Word blue and bold —
   like circling an answer on paper; the hover tint is the only hint the
   line is clickable, because the page is meant to read as a document. */
function OptionRow({
  letter,
  selected,
  label,
  onToggle,
}: {
  letter: string;
  selected: boolean;
  label: string;
  onToggle: () => void;
}) {
  const mark = selected ? "#2E74B5" : undefined;
  return (
    <div className="els-opt" onClick={onToggle} role="button" aria-pressed={selected}>
      <span className="els-optkey" style={{ fontWeight: 700, color: mark, flexShrink: 0 }}>
        {letter}.
      </span>
      <span className="els-optlabel" style={{ fontWeight: selected ? 600 : 400, color: mark, whiteSpace: "pre-wrap", minWidth: 0 }}>
        {label}
      </span>
    </div>
  );
}

/* ================================== page =================================== */

export default function AssignmentTaker() {
  const navigate = useNavigate();
  // Accept any common route-param name so a mismatch in App.tsx routes can't break loading.
  const params = useParams<{
    assignmentId?: string;
    id?: string;
    moduleId?: string;
  }>();
  const location = useLocation();
  /* Auto-picked module id when the URL carries none at all (set by the
     load effect below, then fed back through assignmentId). */
  const [pickedId, setPickedId] = useState<string | null>(null);
  // Belt-and-braces recovery: the module id is also the last segment of the
  // taker URL (whatever the route param happens to be called in App.tsx) and
  // can arrive as ?id=… — so refreshes, deep links and unusual route
  // declarations all keep loading instead of hitting the "No module
  // selected" dead end. And if the URL truly has no id, the effect picks
  // the trainee's next module with the same rule the Modules list uses.
  /* UUID allowlist: only a real UUID counts as a module id, whatever source
     it came from (route param, query string, path segment). Route words like
     "assignments" or "assignment-taker", or junk like "undefined"/"null",
     now fall through to pickedId so the auto-pick runs instead of
     dead-ending on "Module not found." (A COURSE uuid still resolves via the
     course_id fallback below, which is intended.) */
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const clean = (v?: string | null) => (v && UUID_RE.test(v) ? v : undefined);
  const lastSegment = location.pathname.split("/").filter(Boolean).pop();
  const pathId = clean(lastSegment);
  const query = new URLSearchParams(location.search);
  const queryId = clean(
    query.get("assignmentId") ?? query.get("id") ?? query.get("moduleId") ?? query.get("m")
  );
  const assignmentId =
    clean(params.assignmentId) ?? clean(params.id) ?? clean(params.moduleId) ?? queryId ?? pathId ?? pickedId;

  const [userName, setUserName] = useState("Trainee");
  const [business, setBusiness] = useState<BusinessInfo>(
    () => readLocalBusiness() ?? { name: "", phone: "", logo: null }
  );

  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  /* Resolution trace for the "Module not found" screen: one line per lookup
     step, so a dead end says WHY — every step "no row" with no error is the
     signature of Row-Level Security filtering the read. */
  const [failTrace, setFailTrace] = useState<string[] | null>(null);
  const [assignment, setAssignment] = useState<AssignmentRow | null>(null);
  const [submission, setSubmission] = useState<SubmissionRow | null>(null);

  const [answers, setAnswers] = useState<AnswerMap>({});
  const [current, setCurrent] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [showMissing, setShowMissing] = useState(false);
  /* E-learning shell state: which slides the trainee has visited (drives the
     header progress strip), the mobile contents drawer, and a ref on the
     scrolling lesson column. */
  const [visited, setVisited] = useState<Set<number>>(() => new Set([0]));
  const [outlineOpen, setOutlineOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);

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
    const tenantId = readTenantId(user);
    const uid = readUserId(user);
    // A user id is required (submissions are saved against it). A tenant is NOT
    // required to open a specific module by id — a trainee whose login didn't
    // write a tenant still gets to open a module they have a link to (fetched by
    // id alone below). A tenant IS required to list/pick a module, so the no-id
    // path checks for it.
    if (!uid) {
      setErr("Your sign-in record is missing a user id. Please sign out and sign in again.");
      setLoading(false);
      return;
    }
    setUserName(displayName(user));

    let cancelled = false;
    /* Every module lookup below records what it tried and what came back.
       On a dead end the list is shown on the error screen and in the console:
       "no row" on every step with no error is the signature of Row-Level
       Security silently filtering the read (RLS returns an empty set, never
       an error). */
    const trace: string[] = [];
    setFailTrace(null);

    (async () => {
      try {
        const { data: bs } = await supabase
          .from("business_settings")
          .select("business_name, phone, logo")
          .eq("tenant_id", tenantId)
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

        // No id in the URL (app menu, bookmark, direct open) — don't
        // dead-end: open the trainee's next module, picked with the same
        // rule the Modules list uses for its "Start/Continue" button, then
        // hand off to a re-run of this effect with the id in hand. Listing
        // modules needs a tenant; without one there is nothing to pick.
        if (!assignmentId) {
          if (!tenantId) {
            setErr("No modules have been shared with you yet — ask your trainer to publish one.");
            setLoading(false);
            return;
          }
          const { data: mods, error: merr } = await supabase
            .from("assignments")
            .select("id, tenant_id, course_id, assignment_id, data, updated_at")
            .eq("tenant_id", tenantId)
            .order("updated_at", { ascending: true });
          if (cancelled) return;
          if (merr) throw merr;

          const { data: subs } = await supabase
            .from("assignment_submissions")
            .select("assignment_id, submitted_at, graded_at")
            .eq("user_id", uid);
          if (cancelled) return;
          const latest: Record<string, any> = {};
          for (const s of (subs ?? []) as any[]) {
            const ex = latest[s.assignment_id];
            if (!ex || (s.submitted_at ?? "") > (ex.submitted_at ?? "")) latest[s.assignment_id] = s;
          }

          const all = (mods ?? []) as any[];
          // Default to the first course, exactly like the list page.
          const firstCourse = Array.from(new Set(all.map((m) => String(m.course_id ?? "")).filter(Boolean)))[0];
          const courseMods = firstCourse ? all.filter((m) => String(m.course_id ?? "") === firstCourse) : all;

          const target = pickNextModule(courseMods, latest);
          if (!target) {
            setErr("No modules have been shared with you yet — ask your trainer to publish one.");
            setLoading(false);
            return;
          }
          setPickedId(target.id);
          return;
        }

        // Assignments use the JSONB document schema:
        // id, tenant_id, course_id, assignment_id, data, updated_at.
        // Fetch the module. Scope by tenant first — the normal case, where the
        // trainee is in the same business as the module. If that misses, the
        // trainee may have followed a shared link to a module whose tenant_id
        // doesn't match their session (a different business, or a session whose
        // tenant wasn't linked at sign-in). Retry by id alone before reporting
        // "not found": the id is an unguessable UUID, so opening a specific
        // module you have a link to is safe even across tenants, while module
        // *discovery* (the Modules list) stays tenant-scoped.
        let a: any = null;
        let aerr: any = null;
        const cols = "id, tenant_id, course_id, assignment_id, data, updated_at";
        // Try tenant-scoped first (only if the session actually carries a tenant
        // — a trainee whose login didn't write one still gets to open a module
        // by id), then fall back to by-id alone so shared links and tenant-less
        // sessions both work. The id is an unguessable UUID, so opening a
        // specific module you have a link to is safe even across tenants;
        // module *discovery* (the Modules list) stays tenant-scoped.
        if (tenantId) {
          const r1 = await supabase
            .from("assignments")
            .select(cols)
            .eq("id", assignmentId)
            .eq("tenant_id", tenantId)
            .maybeSingle();
          if (cancelled) return;
          aerr = r1.error;
          a = r1.data;
          trace.push(
            "module by id + tenant: " + (r1.error ? "error — " + r1.error.message : r1.data ? "found" : "no row")
          );
        }
        if (!aerr && !a) {
          const r2 = await supabase
            .from("assignments")
            .select(cols)
            .eq("id", assignmentId)
            .maybeSingle();
          if (cancelled) return;
          aerr = r2.error;
          a = r2.data;
          trace.push(
            "module by id alone: " + (r2.error ? "error — " + r2.error.message : r2.data ? "found" : "no row")
          );
        }
        if (aerr) throw aerr;
        if (!a) {
          // Legacy doc field: older saves carry assignment_id alongside id.
          const r3 = await supabase
            .from("assignments")
            .select(cols)
            .eq("assignment_id", assignmentId)
            .order("updated_at", { ascending: true })
            .limit(1);
          if (cancelled) return;
          aerr = r3.error;
          a = ((r3.data ?? []) as any[])[0] ?? null;
          trace.push(
            "module by assignment_id: " +
              (r3.error ? "error — " + r3.error.message : (r3.data ?? []).length ? "found" : "no row")
          );
        }
        if (!aerr && !a) {
          // The link may carry a COURSE id — link generators that navigate to
          // /user/assignment-taker/<course_id> send the course, not the module.
          // Treat it as one: list that course's modules (tenant-scoped first,
          // then unscoped — the same policy as the by-id fetch) and open the
          // trainee's next module in it, the exact pick the Modules list's
          // "Start/Continue" button makes.
          let mods: any[] = [];
          if (tenantId) {
            const rc = await supabase
              .from("assignments")
              .select("id, tenant_id, course_id, assignment_id, data, updated_at")
              .eq("course_id", assignmentId)
              .eq("tenant_id", tenantId)
              .order("updated_at", { ascending: true });
            if (cancelled) return;
            if (rc.error) aerr = rc.error;
            else mods = (rc.data ?? []) as any[];
          }
          if (!aerr && mods.length === 0) {
            const rc = await supabase
              .from("assignments")
              .select("id, tenant_id, course_id, assignment_id, data, updated_at")
              .eq("course_id", assignmentId)
              .order("updated_at", { ascending: true });
            if (cancelled) return;
            if (rc.error) aerr = rc.error;
            else mods = (rc.data ?? []) as any[];
          }
          trace.push(
            "modules by course_id: " +
              (aerr ? "error — " + aerr.message : mods.length ? `${mods.length} found` : "no rows")
          );
          if (!aerr && mods.length > 0) {
            const { data: subs } = await supabase
              .from("assignment_submissions")
              .select("assignment_id, submitted_at, graded_at")
              .eq("user_id", uid);
            if (cancelled) return;
            const latest: Record<string, any> = {};
            for (const s of (subs ?? []) as any[]) {
              const ex = latest[s.assignment_id];
              if (!ex || (s.submitted_at ?? "") > (ex.submitted_at ?? "")) latest[s.assignment_id] = s;
            }
            a = pickNextModule(mods, latest);
          }
        }
        if (aerr) throw aerr;
        if (!a) {
          // Every resolution failed: not a module id, not an assignment_id,
          // not a course with modules. From the client this is also
          // indistinguishable from RLS denying the read (RLS returns empty,
          // not an error) — log the token so the trainer can confirm in the
          // console which id was tried.
          console.warn(
            "[AssignmentTaker] module not found — by id, assignment_id and course_id all returned no row.",
            { assignmentId, tenantId, uid, trace }
          );
          setFailTrace(trace);
          setErr("Module not found.");
          setLoading(false);
          return;
        }
        const doc = a.data && typeof a.data === "object" ? a.data : {};

        // A new module (or a resolved course link) always starts at slide 1
        // with a clean progress set.
        setCurrent(0);
        setVisited(new Set([0]));
        setAssignment({
          id: a.id,
          title: typeof doc.title === "string" ? doc.title : "",
          description: typeof doc.description === "string" ? doc.description : "",
          passmark: typeof doc.passmark === "number" ? doc.passmark : 0,
          content: parseContent(doc.content),
        });

        const { data: subs } = await supabase
          .from("assignment_submissions")
          .select("id, answers, submitted_at, graded_at, grade")
          .eq("assignment_id", String(a.id))
          .eq("user_id", uid)
          .order("submitted_at", { ascending: false })
          .limit(1);
        if (cancelled) return;
        const sub = ((subs ?? []) as any[])[0] ?? null;
        if (sub) {
          setSubmission(sub as SubmissionRow);
          setAnswers((sub.answers ?? {}) as AnswerMap);
        }
      } catch (e: any) {
        if (!cancelled) {
          setErr(schemaHint(String(e?.message ?? "Failed to load the module.")));
        }
      } finally {
        // The auto-pick path hands off to a re-run of this effect; keep the
        // loading screen until the real load finishes.
        if (!cancelled && assignmentId) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [assignmentId, navigate]);

  /* Live grading updates: while this submission is waiting to be marked,
     re-check every 12 seconds (and whenever the window regains focus) so
     the trainer's tick/cross marks appear here without a manual refresh. */
  useEffect(() => {
    // Grade against the RESOLVED module id — the URL token may be a course id.
    const modId = assignment?.id;
    if (!submission || submission.graded_at || !modId) return;
    let cancelled = false;
    const check = async () => {
      try {
        const raw = localStorage.getItem("currentUser");
        const user = raw ? JSON.parse(raw) : null;
        const uid = readUserId(user);
        if (!uid) return;
        const { data } = await supabase
          .from("assignment_submissions")
          .select("id, answers, submitted_at, graded_at, grade")
          .eq("assignment_id", modId)
          .eq("user_id", uid)
          .order("submitted_at", { ascending: false })
          .limit(1);
        const row = ((data ?? []) as any[])[0];
        if (!cancelled && row && row.graded_at) {
          setSubmission(row as SubmissionRow);
          setAnswers((row.answers ?? {}) as AnswerMap);
        }
      } catch {
        /* keep polling silently */
      }
    };
    const id = window.setInterval(check, 12000);
    window.addEventListener("focus", check);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      window.removeEventListener("focus", check);
    };
  }, [assignment, submission]);

  const slides: Slide[] = useMemo(() => assignment?.content?.slides ?? [], [assignment]);

  /* Jump to a slide by scrolling the document to its section — used by the
     outline rail, the mobile drawer and the arrow keys. */
  const jumpToSlide = (i: number) => {
    document.getElementById(`slide-${i}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  /* The module reads as one continuous document, so "which slide is current"
     follows the reading position: an IntersectionObserver marks the section
     in view as visited (progress strip + outline checks) and highlights that
     row in the outline — Word's Navigation-pane behaviour. */
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || slides.length === 0 || submission) return;
    const sections = Array.from(root.querySelectorAll<HTMLElement>("[data-slide]"));
    if (sections.length === 0) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const en of entries) {
          if (!en.isIntersecting) continue;
          const idx = Number((en.target as HTMLElement).dataset.slide);
          if (!Number.isNaN(idx)) {
            setVisited((v) => (v.has(idx) ? v : new Set(v).add(idx)));
            setCurrent(idx);
          }
        }
      },
      { root, rootMargin: "-20% 0px -60% 0px" }
    );
    sections.forEach((s) => io.observe(s));
    return () => io.disconnect();
  }, [slides.length, submission, assignment]);

  /* A newly loaded module starts reading from the top of the page. */
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [assignment]);

  /* Keyboard navigation (desktop): ←/→ jump between sections, unless the
     trainee is typing in an answer field. */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (slides.length < 2) return;
      let idx = -1;
      if (e.key === "ArrowRight") idx = Math.min(current + 1, slides.length - 1);
      else if (e.key === "ArrowLeft") idx = Math.max(current - 1, 0);
      if (idx >= 0) jumpToSlide(idx);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [slides.length, current]);

  const questions = useMemo(
    () =>
      slides.flatMap((s, si) =>
        s.blocks.filter((b): b is QuestionBlock => b.type === "question").map((q) => ({ slideIndex: si, q }))
      ),
    [slides]
  );

  const answeredCount = questions.filter((x) => isAnswered(answers[x.q.id])).length;
  const totalQuestions = questions.length;
  const pct = totalQuestions > 0 ? Math.round((answeredCount / totalQuestions) * 100) : 0;

  const questionNumber = useMemo(() => {
    const m: Record<string, number> = {};
    questions.forEach((x, i) => {
      m[x.q.id] = i + 1;
    });
    return m;
  }, [questions]);

  const missingRequired = questions.filter((x) => x.q.required && !isAnswered(answers[x.q.id]));

  const setAnswer = (qid: string, value: AnswerValue) => {
    setAnswers((prev) => ({ ...prev, [qid]: value }));
    setNotice(null);
  };

  const toggleMulti = (qid: string, option: string) => {
    setAnswers((prev) => {
      const cur = prev[qid];
      const list = Array.isArray(cur) ? [...cur] : [];
      const idx = list.indexOf(option);
      if (idx >= 0) list.splice(idx, 1);
      else list.push(option);
      return { ...prev, [qid]: list };
    });
    setNotice(null);
  };

  const handleSubmit = async () => {
    if (missingRequired.length > 0) {
      const first = missingRequired[0];
      const n = missingRequired.length;
      setCurrent(first.slideIndex);
      setShowMissing(true);
      setNotice(
        n === 1
          ? "1 question still needs an answer before you can submit."
          : `${n} questions still need answers before you can submit.`
      );
      window.setTimeout(() => {
        document
          .getElementById(`q-${first.q.id}`)
          ?.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 80);
      return;
    }
    const raw = localStorage.getItem("currentUser");
    const user = raw ? JSON.parse(raw) : null;
    const uid = readUserId(user);
    const tenantId = readTenantId(user);
    // Submit against the RESOLVED module id — the URL token may be a course id.
    const modId = assignment?.id;
    if (!uid || !modId) return;

    setSubmitting(true);
    setNotice(null);
    setShowMissing(false);
    try {
      /* The submission carries ONLY the trainee's answers to this module's
         questions — notes and media blocks are learning material and never
         part of it. Empty or stale entries are dropped. */
      const clean: AnswerMap = {};
      for (const { q } of questions) {
        const v = answers[q.id];
        if (isAnswered(v)) clean[q.id] = v;
      }
      const now = new Date().toISOString();
      /* A module with no questions is pure learning material: "submitting"
         it just records that the trainee read it. There is nothing to mark,
         so it completes — and unlocks the next module — immediately. */
      const reading = totalQuestions === 0;
      const base: Record<string, unknown> = {
        id: newId(),
        assignment_id: modId,
        user_id: uid,
        answers: clean,
        submitted_at: now,
      };
      if (reading) {
        base.graded_at = now;
        base.grade = 100;
      }
      // Prefer tenant-scoped insert; fall back if the column does not exist.
      let res = await supabase
        .from("assignment_submissions")
        .insert({ ...base, tenant_id: tenantId })
        .select("id")
        .single();
      if (res.error) {
        // The row may have been created even if reading it back failed
        // (e.g. RLS blocks the select). Check before retrying so the
        // same submission is never inserted twice.
        const existing = await supabase
          .from("assignment_submissions")
          .select("id, answers, submitted_at, graded_at, grade")
          .eq("assignment_id", modId)
          .eq("user_id", uid)
          .order("submitted_at", { ascending: false })
          .limit(1);
        const row = ((existing.data ?? []) as any[])[0];
        if (row && !existing.error) {
          setSubmission(row as SubmissionRow);
          return;
        }
        res = await supabase.from("assignment_submissions").insert(base).select("id").single();
      }
      if (res.error) throw res.error;

      setSubmission({
        id: res.data?.id ?? "",
        answers: clean,
        submitted_at: now,
        graded_at: reading ? now : null,
        grade: reading ? 100 : null,
      });
    } catch (e: any) {
      setNotice(schemaHint(String(e?.message ?? "Could not submit. Please try again.")));
    } finally {
      setSubmitting(false);
    }
  };

  /* --------------------------------- render --------------------------------- */

  if (loading) {
    return (
      <div style={{ width: "100%", minHeight: "100vh", background: C.bg, fontFamily: FONT, display: "flex", alignItems: "center", justifyContent: "center", color: C.sub, fontSize: 15 }}>
        Loading module…
      </div>
    );
  }

  if (err || !assignment) {
    return (
      <div style={{ width: "100%", minHeight: "100vh", background: C.bg, fontFamily: FONT }}>
        <TakerAppBar business={business} userName={userName} onBack={() => navigate(-1)} />
        <div style={{ padding: "48px 24px", textAlign: "center" }}>
          <div style={{ ...TS.headline, color: C.red, marginBottom: 8 }}>Could not open this module</div>
          <div style={{ ...TS.body, color: C.sub, maxWidth: 460, margin: "0 auto" }}>{err ?? "Module not found."}</div>
          {assignmentId ? (
            <div style={{ marginTop: 10, color: C.sub, fontFamily: "monospace", fontSize: 12, wordBreak: "break-all" }}>
              Module id: {String(assignmentId)}
            </div>
          ) : null}
          {failTrace && failTrace.length > 0 && (
            <div
              style={{
                margin: "14px auto 0",
                maxWidth: 460,
                textAlign: "left",
                fontFamily: "monospace",
                fontSize: 12,
                color: C.sub,
                lineHeight: 1.7,
              }}
            >
              {failTrace.map((t, i) => (
                <div key={i}>{t}</div>
              ))}
            </div>
          )}
          <div style={{ marginTop: 18, display: "flex", gap: 10, justifyContent: "center", flexWrap: "wrap" }}>
            <button
              onClick={() => navigate("/user")}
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
              Open my modules
            </button>
            <button
              onClick={() => navigate(-1)}
              style={{
                background: "transparent",
                color: C.sub,
                border: `1px solid ${C.sub}`,
                borderRadius: 12,
                padding: "11px 20px",
                fontSize: 14,
                fontWeight: 700,
                fontFamily: FONT,
                cursor: "pointer",
              }}
            >
              Go back
            </button>
          </div>
        </div>
      </div>
    );
  }

  const alreadySubmitted = Boolean(submission);
  const graded = Boolean(submission?.graded_at);
  const marks = effectiveMarks(submission?.answers);
  const gradeVal = submission?.grade ?? null;
  const passmark = assignment?.passmark ?? 0;
  const passed = passmark > 0 && gradeVal != null ? gradeVal >= passmark : true;
  const failed = graded && passmark > 0 && !passed;
  /* A module with no questions is pure learning material: it completes when
     the trainee finishes reading — no answers, no marking, no grade pill. */
  const readingModule = totalQuestions === 0;

  return (
    <div className="els-root" style={{ width: "100%", background: C.bg, fontFamily: FONT, color: C.text }}>
      <style>{PLAYER_CSS}</style>

      <div className="els-body">
        {/* The document desk: one uniform page, nothing above it — no header.
            Back, contents, progress and submit all live in the pinned footer
            below, like a word processor's status bar. The module itself is
            one white sheet with the content flowing continuously from the
            title down. */}
        <div className="els-scroll" ref={scrollRef} style={{ background: "#E9E9EC" }}>
          <div className="els-page" style={{ maxWidth: 848, boxSizing: "border-box" }}>

        {alreadySubmitted ? (
          /* --------------------------- Completed view --------------------------- */
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div style={{ ...CARD, padding: "28px 24px", textAlign: "center" }}>
              <div
                style={{
                  width: 64,
                  height: 64,
                  borderRadius: 999,
                  background: failed
                    ? "rgba(255,59,48,0.10)"
                    : graded
                    ? "rgba(52,199,89,0.14)"
                    : "rgba(255,159,10,0.14)",
                  color: failed ? C.red : graded ? C.green : C.orange,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  margin: "0 auto 14px",
                }}
              >
                <IconCheck />
              </div>
              <div style={{ ...TS.headline, fontSize: 18, marginBottom: 4 }}>
                {readingModule && graded ? "Completed" : graded ? "Reviewed" : "Submitted"}
              </div>
              <div style={{ ...TS.caption, color: C.sub }}>
                {formatDateTime(submission?.submitted_at ?? null)}
              </div>
              {graded && readingModule ? (
                <div style={{ ...TS.caption, color: C.sub, marginTop: 12 }}>
                  Reading module — it counts as completed automatically, nothing to mark.
                </div>
              ) : graded ? (
                <div
                  style={{
                    display: "inline-block",
                    marginTop: 14,
                    padding: "8px 18px",
                    borderRadius: 999,
                    fontWeight: 800,
                    fontSize: 15,
                    background: failed ? "rgba(255,59,48,0.10)" : "rgba(52,199,89,0.14)",
                    color: failed ? C.red : "#1E8E4A",
                  }}
                >
                  {passmark > 0 ? (passed ? "Passed" : "Below pass mark") : "Marked"}
                  {gradeVal != null ? ` · ${gradeVal}%` : ""}
                  {passmark > 0 ? ` · pass mark ${passmark}%` : ""}
                </div>
              ) : (
                <div style={{ ...TS.caption, color: C.sub, marginTop: 12 }}>
                  Waiting for your trainer to mark your answers — your marks will appear here
                  automatically.
                </div>
              )}
            </div>

            {/* Answer review with the trainer's tick/cross marks. Question
                modules only — a reading module has nothing to review. */}
            {questions.length > 0 && (
            <div style={{ ...CARD, padding: "20px 22px" }}>
              <div style={{ ...TS.headline, marginBottom: 14 }}>
                {graded ? "Your answers and marks" : "Your answers"}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {questions.map(({ q }, i) => {
                  const eff = graded ? marks[q.id] ?? null : null;
                  return (
                    <div
                      key={q.id}
                      style={{
                        background: C.bg,
                        border:
                          eff?.mark === "tick"
                            ? "1px solid rgba(52,199,89,0.45)"
                            : eff?.mark === "cross"
                            ? "1px solid rgba(255,59,48,0.45)"
                            : `1px solid ${C.sep}`,
                        borderRadius: 12,
                        padding: "13px 15px",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ ...TS.caption, color: C.sub, marginBottom: 4 }}>
                            Question {i + 1}
                          </div>
                          <div style={{ ...TS.body, fontWeight: 600, marginBottom: 6 }}>
                            {renderFormatted(q.prompt)}
                          </div>
                        </div>
                        {eff && (
                          <span
                            title={
                              eff.auto
                                ? eff.reason || "Marked automatically from the answer key"
                                : undefined
                            }
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 5,
                              flexShrink: 0,
                              borderRadius: 999,
                              padding: "5px 11px",
                              fontSize: 12,
                              fontWeight: 700,
                              whiteSpace: "nowrap",
                              background: eff.mark === "tick" ? "rgba(52,199,89,0.16)" : "rgba(255,59,48,0.10)",
                              color: eff.mark === "tick" ? "#1E8E4A" : C.red,
                            }}
                          >
                            {eff.mark === "tick" ? <IconCheck /> : <IconCross />}
                            {eff.mark === "tick" ? "Correct" : "Incorrect"}
                            {eff.auto ? " · auto" : ""}
                          </span>
                        )}
                      </div>
                      <div style={{ ...TS.body, color: C.blue, whiteSpace: "pre-wrap" }}>
                        {answerToText(answers[q.id]) || "—"}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
            )}
          </div>
        ) : slides.length === 0 ? (
          <div style={{ ...CARD, padding: "48px 24px", textAlign: "center" }}>
            <div style={{ ...TS.headline, marginBottom: 6 }}>Nothing to do here yet</div>
            <div style={{ ...TS.body, color: C.sub }}>This module has no slides published.</div>
          </div>
        ) : (
          <>
            {/* The document's Title, Word-style: one beautiful heading, a
               hairline under it — then everything below flows as a single
               continuous document. Each slide contributes only its title as
               a plain Word-blue heading at the top of the hierarchy; there
               are no section blocks, no "Slide N" labels, no separators. */}
            <h1 style={{ fontSize: 28, fontWeight: 300, letterSpacing: -0.2, lineHeight: 1.3, color: C.text, margin: 0 }}>
              {assignment.title || "Untitled module"}
            </h1>
            {assignment.description && (
              <div style={{ ...TS.body, color: C.sub, lineHeight: 1.6, marginTop: 8 }}>
                {assignment.description}
              </div>
            )}
            {assignment.passmark > 0 && totalQuestions > 0 && (
              <div style={{ ...TS.caption, color: C.sub, marginTop: 6 }}>
                Pass mark: {assignment.passmark}% · {totalQuestions} question{totalQuestions === 1 ? "" : "s"}
              </div>
            )}
            <div style={{ height: 1, background: C.sep, margin: "18px 0 22px" }} />

            {slides.map((s, i) => (
              <section
                key={s.id}
                id={`slide-${i}`}
                data-slide={i}
                style={{ scrollMarginTop: 16, marginBottom: i < slides.length - 1 ? 18 : 0 }}
              >
                {s.title && (
                  <h2 style={{ fontSize: 22, fontWeight: 600, color: "#2E74B5", margin: i === 0 ? "0 0 10px" : "12px 0 10px", lineHeight: 1.3, letterSpacing: -0.1 }}>
                    {s.title}
                  </h2>
                )}
                <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
                  {s.blocks.map((block) => {
                  if (block.type === "text") {
                    const lvl = block.level ?? "body";
                    const preset = HEADING_PRESETS[lvl];
                    return (
                      <p
                        key={block.id}
                        style={{
                          ...(lvl === "body" ? { ...preset, margin: 0 } : preset),
                          whiteSpace: "pre-wrap",
                          textAlign: block.align,
                          ...(block.color ? { color: block.color } : {}),
                          ...(block.fontSize ? { fontSize: block.fontSize } : {}),
                          ...(block.bold ? { fontWeight: 700 } : {}),
                          ...(block.italic ? { fontStyle: "italic" } : {}),
                        }}
                      >
                        {renderFormatted(block.text)}
                      </p>
                    );
                  }
                  if (block.type === "callout") {
                    const p = CALLOUT_PRESETS[block.variant];
                    return (
                      <div
                        key={block.id}
                        style={{
                          background: p.bg,
                          border: `1px solid ${p.border}`,
                          borderRadius: 6,
                          padding: "13px 16px",
                          textAlign: block.align,
                        }}
                      >
                        {block.title && (
                          <div style={{ fontSize: 13, fontWeight: 700, color: p.title, textTransform: "uppercase", letterSpacing: 0.6, marginBottom: 7 }}>
                            {block.title}
                          </div>
                        )}
                        <div style={{ fontSize: 14, lineHeight: 1.6, color: "#1a2a3a", whiteSpace: "pre-wrap" }}>
                          {renderFormatted(block.body)}
                        </div>
                      </div>
                    );
                  }
                  if (block.type === "table") {
                    const cellAlign = block.align;
                    return (
                      <div key={block.id} style={{ overflowX: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 14 }}>
                          <thead>
                            <tr>
                              {block.headers.map((h, i) => (
                                <th
                                  key={i}
                                  style={{ background: "#1a5276", color: "#fff", fontWeight: 700, textAlign: cellAlign, padding: "9px 12px", border: "1px solid #1a5276" }}
                                >
                                  {renderFormatted(h)}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {block.rows.map((row, ri) => (
                              <tr key={ri}>
                                {row.map((cell, ci) => (
                                  <td
                                    key={ci}
                                    style={{
                                      padding: "9px 12px",
                                      border: "1px solid #e5e5ea",
                                      background: block.striped && ri % 2 === 1 ? "#f7f9fb" : "#fff",
                                      color: "#1a2a3a",
                                      textAlign: cellAlign,
                                    }}
                                  >
                                    {renderFormatted(cell)}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    );
                  }
                  if (block.type === "divider") {
                    return <hr key={block.id} style={{ border: "none", borderTop: "1px solid #b8cbd8", margin: "18px 0" }} />;
                  }
                  if (block.type === "media") {
                    return <MediaView key={block.id} block={block} />;
                  }

                  // question — rendered as part of the document itself, like a
                  // worksheet: a numbered stem, lettered options, and a written
                  // answer on a ruled line (or in a box for essays). No panels,
                  // no circles, no field chrome — it is ink on the page.
                  const value = answers[block.id];
                  const answered = isAnswered(value);
                  const flagged = showMissing && block.required && !answered;
                  return (
                    <div key={block.id} id={`q-${block.id}`} style={{ scrollMarginTop: 24 }}>
                      <div style={{ ...TS.body, fontSize: 15, lineHeight: 1.55, whiteSpace: "pre-wrap", margin: 0 }}>
                        <span style={{ fontWeight: 700, color: answered ? "#1E8E4A" : C.text }}>
                          {questionNumber[block.id] ?? "?"}.
                        </span>{" "}
                        <span style={{ fontWeight: 600 }}>{renderFormatted(block.prompt)}</span>
                      </div>
                      {flagged && (
                        <div style={{ ...TS.caption, color: C.red, marginTop: 4, marginBottom: 4 }}>
                          This question needs an answer before submitting.
                        </div>
                      )}

                      {block.kind === "short" && (
                        <input
                          className="els-qinput"
                          value={typeof value === "string" ? value : ""}
                          onChange={(e) => setAnswer(block.id, e.target.value)}
                          placeholder="Type your answer…"
                        />
                      )}

                      {block.kind === "long" && (
                        <>
                          <textarea
                            className="els-qarea"
                            value={typeof value === "string" ? value : ""}
                            onChange={(e) => setAnswer(block.id, e.target.value)}
                            rows={5}
                            placeholder="Type your answer…"
                          />
                          {typeof value === "string" && value.length > 0 && (
                            <div style={{ ...TS.caption, color: C.sub, textAlign: "right", marginTop: 6 }}>
                              {value.length} character{value.length === 1 ? "" : "s"}
                            </div>
                          )}
                        </>
                      )}

                      {(block.kind === "single" || block.kind === "multi") && (
                        <div style={{ display: "flex", flexDirection: "column", margin: "2px 0 0 14px" }}>
                          {block.options.map((opt, oi) => {
                            const selected =
                              block.kind === "single" ? value === opt : Array.isArray(value) && value.includes(opt);
                            return (
                              <OptionRow
                                key={opt}
                                letter={String.fromCharCode(65 + oi)}
                                selected={Boolean(selected)}
                                label={opt}
                                onToggle={() =>
                                  block.kind === "single" ? setAnswer(block.id, opt) : toggleMulti(block.id, opt)
                                }
                              />
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                  })}
                </div>
              </section>
            ))}

            {notice && (
              <div
                style={{
                  marginTop: 16,
                  background: "rgba(255,159,10,0.12)",
                  border: "1px solid rgba(255,159,10,0.35)",
                  color: "#8a5300",
                  borderRadius: 12,
                  padding: "12px 16px",
                  fontSize: 14,
                  fontWeight: 600,
                }}
              >
                {notice}
              </div>
            )}

            {totalQuestions > 0 && (
              <div style={{ ...TS.caption, color: C.sub, textAlign: "center", marginTop: 22 }}>
                Answers are saved as you scroll — submit when you are done.
              </div>
            )}
            {totalQuestions === 0 && (
              <div style={{ ...TS.caption, color: C.sub, textAlign: "center", marginTop: 22 }}>
                This module is reading material — finish it to unlock the next module.
              </div>
            )}
          </>
        )}
          </div>
        </div>
      </div>

      {/* The only chrome left: a pinned status bar along the bottom, like a
          word processor's — back, contents, reading progress and the submit
          action, all in reach without ever scrolling for them. */}
      {(slides.length > 0 || alreadySubmitted) && (
        <div
          className="els-foot"
          style={{
            background: "rgba(255,255,255,0.94)",
            backdropFilter: "saturate(180%) blur(18px)",
            WebkitBackdropFilter: "saturate(180%) blur(18px)",
            borderTop: `1px solid ${C.sep}`,
            padding: `0 clamp(16px, 3vw, 28px) max(6px, env(safe-area-inset-bottom))`,
          }}
        >
          {!alreadySubmitted && (
            <div
              style={{
                height: 2,
                background: `linear-gradient(to right, ${C.green} ${Math.max(0, Math.min(100, slides.length > 0 ? (visited.size / slides.length) * 100 : 0))}%, transparent 0%)`,
              }}
            />
          )}
          <div style={{ maxWidth: 848, margin: "0 auto", display: "flex", alignItems: "center", gap: 10, padding: "6px 0 8px" }}>
            <button
              onClick={() => navigate(-1)}
              title="Back"
              style={{
                width: 34,
                height: 34,
                borderRadius: 8,
                border: "none",
                background: "transparent",
                color: C.blue,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: "pointer",
                flexShrink: 0,
              }}
            >
              <IconChevronLeft />
            </button>
            {!alreadySubmitted && slides.length > 1 && (
              <button
                onClick={() => setOutlineOpen(true)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 8,
                  height: 34,
                  padding: "0 13px",
                  borderRadius: 8,
                  border: `1px solid ${C.sep}`,
                  background: C.card,
                  color: C.text,
                  fontFamily: FONT,
                  fontSize: 13,
                  fontWeight: 600,
                  cursor: "pointer",
                  flexShrink: 0,
                }}
              >
                <span style={{ display: "inline-flex", flexDirection: "column", gap: 3 }}>
                  <span style={{ width: 13, height: 2, background: "currentColor", borderRadius: 2 }} />
                  <span style={{ width: 13, height: 2, background: "currentColor", borderRadius: 2 }} />
                  <span style={{ width: 13, height: 2, background: "currentColor", borderRadius: 2 }} />
                </span>
                Contents
              </button>
            )}
            {!alreadySubmitted && (
              <div style={{ ...TS.caption, color: C.sub, minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {totalQuestions > 0
                  ? `${answeredCount} of ${totalQuestions} question${totalQuestions === 1 ? "" : "s"} answered`
                  : "Reading module"}
              </div>
            )}
            <div style={{ flex: 1 }} />
            {!alreadySubmitted && (
              <button
                onClick={handleSubmit}
                disabled={submitting}
                style={{
                  background: C.green,
                  color: "#fff",
                  border: "none",
                  borderRadius: 6,
                  padding: "10px 22px",
                  fontSize: 14,
                  fontWeight: 700,
                  fontFamily: FONT,
                  cursor: submitting ? "default" : "pointer",
                  opacity: submitting ? 0.65 : 1,
                  boxShadow: "0 4px 14px rgba(52,199,89,0.30)",
                }}
              >
                {submitting
                  ? "Submitting…"
                  : totalQuestions === 0
                  ? "Finish module"
                  : "Submit assignment"}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Contents drawer (opened from the footer's Contents button) */}
      {outlineOpen && (
        <div
          onClick={() => setOutlineOpen(false)}
          style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.38)", zIndex: 90 }}
        />
      )}
      {outlineOpen && (
        <nav
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            bottom: 0,
            width: "min(320px, 86vw)",
            background: "#fff",
            zIndex: 100,
            boxShadow: "0 0 44px rgba(0,0,0,0.2)",
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
            boxSizing: "border-box",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "13px 12px 10px 16px",
              borderBottom: `1px solid ${C.sep}`,
              flexShrink: 0,
            }}
          >
            <span style={{ ...TS.headline, fontSize: 15 }}>Module contents</span>
            <button
              onClick={() => setOutlineOpen(false)}
              title="Close"
              style={{
                width: 32,
                height: 32,
                borderRadius: 10,
                border: "none",
                background: "transparent",
                color: C.sub,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: "pointer",
              }}
            >
              <IconCross />
            </button>
          </div>
          <OutlineList
            slides={slides}
            current={current}
            visited={visited}
            answers={answers}
            onPick={(i) => {
              jumpToSlide(i);
              setOutlineOpen(false);
            }}
          />
        </nav>
      )}
    </div>
  );
}
