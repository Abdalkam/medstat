import React, { useEffect, useMemo, useState } from "react";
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

const MEDIA_BUCKET = "assignment-media";

/* ================================= types ================================== */

type Align = "left" | "center" | "right";
type MediaKind = "image" | "video" | "audio" | "pdf" | "file";
type QuestionKind = "short" | "long" | "single" | "multi";

interface TextBlock {
  type: "text";
  id: string;
  text: string;
  align: Align;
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

type Block = TextBlock | MediaBlock | QuestionBlock;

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
      align: raw.align === "center" || raw.align === "right" ? raw.align : "left",
    };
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

const TRAINEE_RICH_TAGS = new Set([
  "P", "BR", "DIV", "SPAN", "FONT", "STRONG", "B", "EM", "I", "U", "S", "STRIKE",
  "SUB", "SUP", "SMALL", "BIG", "MARK", "ABBR", "CITE", "CODE", "PRE", "Q",
  "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "LI", "DL", "DT", "DD",
  "BLOCKQUOTE", "ADDRESS", "CENTER", "TABLE", "CAPTION", "COLGROUP", "COL", "THEAD",
  "TBODY", "TFOOT", "TR", "TH", "TD", "HR", "A", "IMG",
]);

/* Word's HTML export relies heavily on inline CSS. Keep presentation properties
   that affect the appearance/layout, while excluding URLs, executable CSS and
   browser behaviors. */
const TRAINEE_RICH_STYLES = new Set([
  "font-family", "font-size", "font-weight", "font-style", "font-variant",
  "font-stretch", "font-kerning", "color", "background", "background-color",
  "text-align", "text-align-last", "text-indent", "text-decoration",
  "text-decoration-line", "text-decoration-color", "text-decoration-style",
  "text-transform", "letter-spacing", "word-spacing", "line-height",
  "white-space", "vertical-align", "direction", "unicode-bidi",
  "margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
  "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
  "border", "border-top", "border-right", "border-bottom", "border-left",
  "border-color", "border-style", "border-width", "border-collapse",
  "border-spacing", "width", "min-width", "max-width", "height", "min-height",
  "max-height", "table-layout", "vertical-align", "list-style-type",
  "list-style-position", "page-break-before", "page-break-after", "break-before",
  "break-after", "float", "clear", "display", "overflow-wrap", "word-break",
]);

const SAFE_STYLE_VALUE = (value: string) =>
  value.length <= 500 &&
  !/(url\s*\(|expression\s*\(|javascript:|vbscript:|behavior\s*:|@import)/i.test(value);

function sanitizeAssignmentHtml(input: string): string {
  if (!input) return "";
  if (typeof DOMParser === "undefined") return input.replace(/<[^>]*>/g, "");
  const parsed = new DOMParser().parseFromString(input, "text/html");
  const clean = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      return (node.textContent ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const el = node as HTMLElement;
    const tag = el.tagName.toUpperCase();

    // Never expose the contents of executable/embedded elements as document text.
    if (["SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "FORM", "INPUT", "BUTTON", "LINK", "META"].includes(tag)) return "";

    const children = Array.from(el.childNodes).map(clean).join("");
    if (!TRAINEE_RICH_TAGS.has(tag)) return children;

    const attrs: string[] = [];
    const addAttr = (name: string, value: string) => {
      attrs.push(`${name}="${value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}"`);
    };

    if (tag === "A") {
      const href = el.getAttribute("href") ?? "";
      if (/^(https?:|mailto:|tel:)/i.test(href)) {
        addAttr("href", href);
        attrs.push('target="_blank"', 'rel="noopener noreferrer"');
      }
    }
    if (tag === "IMG") {
      const src = el.getAttribute("src") ?? "";
      if (/^(https?:|blob:|data:image\/(png|jpeg|gif|webp);base64,)/i.test(src)) addAttr("src", src);
      const alt = el.getAttribute("alt");
      if (alt) addAttr("alt", alt);
    }

    // Retain Word table geometry and semantic attributes.
    for (const name of ["colspan", "rowspan", "scope", "width", "height", "align", "valign", "dir", "lang", "title"]) {
      const value = el.getAttribute(name);
      if (value && /^[\w\s.,%#()-]{1,120}$/.test(value)) addAttr(name, value);
    }

    const styles: string[] = [];
    const style = el.style;
    for (let i = 0; i < style.length; i++) {
      const prop = style.item(i).toLowerCase();
      if (!TRAINEE_RICH_STYLES.has(prop)) continue;
      const value = style.getPropertyValue(prop).trim();
      if (!value || !SAFE_STYLE_VALUE(value)) continue;
      styles.push(`${prop}:${value}`);
    }

    // Legacy Word <font> elements may carry formatting as attributes.
    if (tag === "FONT") {
      const face = el.getAttribute("face");
      const color = el.getAttribute("color");
      const size = el.getAttribute("size");
      if (face && /^[\w\s,'"-]{1,100}$/.test(face)) styles.push(`font-family:${face}`);
      if (color && /^(#[0-9a-f]{3,8}|[a-z]{1,20})$/i.test(color)) styles.push(`color:${color}`);
      if (size && /^[1-7]$/.test(size)) styles.push(`font-size:${["", "8pt", "10pt", "12pt", "14pt", "18pt", "24pt", "36pt"][Number(size)]}`);
    }
    if (styles.length) addAttr("style", styles.join(";"));

    const attrText = attrs.length ? ` ${attrs.join(" ")}` : "";
    if (["BR", "HR", "IMG", "COL"].includes(tag)) return `<${tag.toLowerCase()}${attrText}/>`;
    return `<${tag.toLowerCase()}${attrText}>${children}</${tag.toLowerCase()}>`;
  };
  return Array.from(parsed.body.childNodes).map(clean).join("");
}

function decodeDocumentEntities(value: string): string {
  if (!value || typeof document === "undefined") return value;
  const textarea = document.createElement("textarea");
  // Decode repeatedly because some importers double-encode entities.
  let decoded = value;
  for (let i = 0; i < 3; i++) {
    textarea.innerHTML = decoded;
    const next = textarea.value;
    if (next === decoded) break;
    decoded = next;
  }
  return decoded
    .replace(/\u00a0/g, " ")
    .replace(/[\u200b\u200c\u200d\ufeff]/g, "");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function inlineMarkdownToHtml(value: string): string {
  let html = escapeHtml(value);
  html = html.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/__(.+?)__/g, "<u>$1</u>");
  html = html.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
  return html;
}

/* Convert common plain-text/Markdown exports into semantic document HTML.
   Word-derived content sometimes arrives as one word per line, with Markdown
   heading rules and HTML entities left visible. Rejoin wrapped lines while
   retaining real paragraph, heading and numbered-list boundaries. */
function plainDocumentToHtml(source: string): string {
  const normalized = decodeDocumentEntities(source)
    .replace(/\r\n?/g, "\n")
    .replace(/[\t ]+$/gm, "");
  const lines = normalized.split("\n");
  const output: string[] = [];
  let paragraph: string[] = [];
  let listItems: string[] = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    const content = paragraph.join(" ").replace(/\s+/g, " ").trim();
    if (content) output.push(`<p>${inlineMarkdownToHtml(content)}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (!listItems.length) return;
    const unordered = listItems.every((item) => item.startsWith("__UL__"));
    const tag = unordered ? "ul" : "ol";
    output.push(`<${tag}>${listItems.map((item) => `<li>${inlineMarkdownToHtml(item.replace(/^__UL__/, ""))}</li>`).join("")}</${tag}>`);
    listItems = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) {
      flushParagraph();
      flushList();
      continue;
    }

    // Markdown underline headings: Heading followed by ===== or ------.
    if (/^(={2,}|-{3,})$/.test(raw)) {
      const heading = paragraph.join(" ").trim();
      paragraph = [];
      flushList();
      if (heading) output.push(`<h2>${inlineMarkdownToHtml(heading.replace(/^#{1,6}\s*/, ""))}</h2>`);
      continue;
    }

    // ATX headings.
    const atx = raw.match(/^(#{1,6})\s+(.+)$/);
    if (atx) {
      flushParagraph();
      flushList();
      const level = Math.min(6, atx[1].length);
      output.push(`<h${level}>${inlineMarkdownToHtml(atx[2])}</h${level}>`);
      continue;
    }

    // Numbered objectives often arrive as **1. &#x20;** text.
    const numbered = raw.match(/^\s*(?:\*\*)?\s*(\d{1,3})[.)]\s*(?:\*\*)?\s*(.*)$/);
    if (numbered) {
      flushParagraph();
      listItems.push(numbered[2].replace(/\s+/g, " ").trim());
      continue;
    }

    const bullet = raw.match(/^[-*•]\s+(.+)$/);
    if (bullet) {
      flushParagraph();
      // Keep ordered and unordered lists separate and semantically correct.
      if (listItems.length && (listItems[0].startsWith("__UL__"))) {
        listItems.push(`__UL__${bullet[1]}`);
      } else {
        flushList();
        listItems.push(`__UL__${bullet[1]}`);
      }
      continue;
    }

    // Continuation lines belong to the preceding list item or paragraph.
    if (listItems.length) {
      listItems[listItems.length - 1] += ` ${raw}`;
    } else {
      paragraph.push(raw);
    }
  }
  flushParagraph();
  flushList();

  return output.join("");
}

function renderFormatted(text: string): React.ReactNode[] {
  if (!text) return [];
  const decoded = decodeDocumentEntities(text);
  if (/<\/?[a-z][\w:-]*(?:\s[^>]*)?>/i.test(decoded)) {
    return [<span key="rich" dangerouslySetInnerHTML={{ __html: sanitizeAssignmentHtml(decoded) }} />];
  }
  const html = plainDocumentToHtml(decoded);
  return [<span key="document" dangerouslySetInnerHTML={{ __html: sanitizeAssignmentHtml(html) }} />];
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

/* ============================== media renderer ============================= */

function MediaView({ block }: { block: MediaBlock }) {
  const url = mediaUrl(block.path);

  if (block.kind === "image") {
    return (
      <img src={url} alt={block.name} style={{ width: "100%", borderRadius: 14, display: "block", border: `1px solid ${C.sep}` }} />
    );
  }
  if (block.kind === "video") {
    return (
      <video src={url} controls style={{ width: "100%", borderRadius: 14, display: "block", background: "#000" }} />
    );
  }
  if (block.kind === "audio") {
    return (
      <div
        style={{
          background: C.bg,
          border: `1px solid ${C.sep}`,
          borderRadius: 14,
          padding: "12px 14px",
        }}
      >
        <audio src={url} controls style={{ width: "100%", display: "block" }} />
      </div>
    );
  }
  if (block.kind === "pdf") {
    /* Bare viewer — only the document, sized to fill the screen: 100vh minus
       the sticky app bar (~64px), so the whole frame is on screen at once
       and the trainee scrolls inside the PDF. The #toolbar=0&navpanes=0
       fragments hide the browser's built-in PDF toolbar and thumbnail pane
       (honored by Chromium-based browsers and webviews; Firefox ignores
       them). */
    return (
      <iframe
        src={`${url}#toolbar=0&navpanes=0`}
        title="PDF"
        loading="lazy"
        style={{
          width: "100%",
          height: "calc(100vh - 64px)",
          borderRadius: 14,
          display: "block",
          border: `1px solid ${C.sep}`,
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

const FIELD_BG = "#F6F6F9";
const FIELD_BORDER = "#D8D8DE";

const inputStyle: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  background: FIELD_BG,
  border: `1px solid ${FIELD_BORDER}`,
  borderRadius: 12,
  padding: "13px 15px",
  fontSize: 15.5,
  lineHeight: 1.5,
  fontFamily: FONT,
  color: C.text,
  outline: "none",
  transition: "border-color .15s, box-shadow .15s, background .15s",
};

function focusBorder(on: boolean, e: React.FocusEvent<HTMLElement>) {
  e.currentTarget.style.borderColor = on ? C.blue : FIELD_BORDER;
  e.currentTarget.style.boxShadow = on ? "0 0 0 4px rgba(0,122,255,0.12)" : "none";
  e.currentTarget.style.background = on ? "#FFFFFF" : FIELD_BG;
}

function OptionRow({
  kind,
  selected,
  label,
  onToggle,
}: {
  kind: "single" | "multi";
  selected: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <div
      onClick={onToggle}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 12,
        background: selected ? "rgba(0,122,255,0.07)" : FIELD_BG,
        border: selected ? `2px solid ${C.blue}` : `1px solid ${FIELD_BORDER}`,
        borderRadius: 12,
        padding: "13px 15px",
        cursor: "pointer",
        transition: "border-color .15s, background .15s",
      }}
    >
      {kind === "single" ? (
        <span
          style={{
            width: 22,
            height: 22,
            borderRadius: 999,
            border: selected ? `7px solid ${C.blue}` : `2px solid #B9B9C0`,
            flexShrink: 0,
            boxSizing: "border-box",
            background: "#fff",
            transition: "border .15s",
          }}
        />
      ) : (
        <span
          style={{
            width: 22,
            height: 22,
            borderRadius: 7,
            border: selected ? `2px solid ${C.blue}` : `2px solid #B9B9C0`,
            background: selected ? C.blue : "#fff",
            color: "#fff",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
            boxSizing: "border-box",
            transition: "background .15s, border .15s",
          }}
        >
          {selected && <IconCheck />}
        </span>
      )}
      <span style={{ ...TS.body, fontSize: 15, color: C.text, fontWeight: selected ? 600 : 400 }}>{label}</span>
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
  const assignmentId = params.assignmentId ?? params.id ?? params.moduleId;

  const [userName, setUserName] = useState("Trainee");
  const [business, setBusiness] = useState<BusinessInfo>(
    () => readLocalBusiness() ?? { name: "", phone: "", logo: null }
  );

  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [assignment, setAssignment] = useState<AssignmentRow | null>(null);
  const [submission, setSubmission] = useState<SubmissionRow | null>(null);

  const [answers, setAnswers] = useState<AnswerMap>({});
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [showMissing, setShowMissing] = useState(false);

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
    if (!assignmentId) {
      setErr("No module selected. Open a module from your Modules list.");
      setLoading(false);
      return;
    }
    if (!tenantId) {
      setErr("Your sign-in record is missing its tenant. Please sign out and sign in again.");
      setLoading(false);
      return;
    }
    if (!uid) {
      setErr("Your sign-in record is missing a user id. Please sign out and sign in again.");
      setLoading(false);
      return;
    }
    setUserName(displayName(user));

    let cancelled = false;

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

        // Assignments use the JSONB document schema:
        // id, tenant_id, course_id, assignment_id, data, updated_at.
        const { data: a, error: aerr } = await supabase
          .from("assignments")
          .select("id, tenant_id, course_id, assignment_id, data, updated_at")
          .eq("id", assignmentId)
          .eq("tenant_id", tenantId)
          .maybeSingle();
        if (cancelled) return;
        if (aerr) throw aerr;
        if (!a) {
          setErr("Module not found.");
          setLoading(false);
          return;
        }
        const doc = a.data && typeof a.data === "object" ? a.data : {};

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
          .eq("assignment_id", assignmentId)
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
        if (!cancelled) setLoading(false);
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
    if (!submission || submission.graded_at || !assignmentId) return;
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
          .eq("assignment_id", assignmentId)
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
  }, [assignmentId, submission]);

  const slides: Slide[] = useMemo(() => assignment?.content?.slides ?? [], [assignment]);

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
    if (!uid || !assignmentId) return;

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
        assignment_id: assignmentId,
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
          .eq("assignment_id", assignmentId)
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
          <button
            onClick={() => navigate(-1)}
            style={{
              marginTop: 18,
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
            Go back
          </button>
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
    <div style={{ width: "100%", minHeight: "100vh", background: C.bg, fontFamily: FONT, color: C.text }}>
      <TakerAppBar business={business} userName={userName} onBack={() => navigate(-1)} />

      <div style={{ padding: "26px clamp(18px, 4vw, 44px) 80px", background: "#eef1f5", minHeight: "calc(100vh - 60px)" }}>
        <style>{`
          /* Only supply fallbacks. Do not impose a new typography or spacing system
             over formatting carried by Word's inline styles. */
          .assignment-document { overflow-wrap: anywhere; }
          .assignment-document .assignment-text-block { min-width: 0; }
          .assignment-document .assignment-text-block p { margin: 0 0 0.85em; }
          .assignment-document .assignment-text-block p:last-child { margin-bottom: 0; }
          .assignment-document .assignment-text-block h1,
          .assignment-document .assignment-text-block h2,
          .assignment-document .assignment-text-block h3,
          .assignment-document .assignment-text-block h4 { margin: 1.1em 0 .55em; line-height: 1.25; }
          .assignment-document .assignment-text-block ol,
          .assignment-document .assignment-text-block ul { margin: .45em 0 .9em; padding-left: 2em; }
          .assignment-document .assignment-text-block li { margin: .25em 0; }
          .assignment-document img { max-width: 100%; height: auto; }
          .assignment-document table { max-width: 100%; }
          .assignment-document a { overflow-wrap: anywhere; }
          @media (max-width: 640px) {
            .assignment-document { overflow-x: auto; }
          }
        `}</style>
        {alreadySubmitted && (
          <div style={{ ...CARD, padding: "22px 28px", margin: "0 auto 22px", maxWidth: 816, borderRadius: 6, boxShadow: "0 2px 10px rgba(20,35,60,.06)" }}>
            <div style={{ ...TS.micro, color: C.sub, marginBottom: 6 }}>Assignment module</div>
            <h1 style={{ ...TS.title, fontSize: 24, margin: 0, marginBottom: 6 }}>{assignment.title || "Untitled module"}</h1>
            {assignment.description && <div style={{ ...TS.body, color: C.sub }}>{assignment.description}</div>}
            {assignment.passmark > 0 && totalQuestions > 0 && (
              <div style={{ ...TS.caption, color: C.sub, marginTop: 8 }}>Pass mark: {assignment.passmark}%</div>
            )}
          </div>
        )}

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
            {/* Each slide is displayed as its own document page. The module
                heading is integrated into the first page rather than shown
                as a separate card. */}
            {totalQuestions > 0 && (
              <div style={{ maxWidth: 816, margin: "0 auto 18px" }}>
                <div style={{ marginBottom: 6 }}>
                  <span style={{ ...TS.caption, color: C.sub }}>
                    {answeredCount} of {totalQuestions} question{totalQuestions === 1 ? "" : "s"} answered
                  </span>
                </div>
                <div style={{ height: 6, borderRadius: 3, background: answeredCount === 0 ? "rgba(255,59,48,0.22)" : C.sep, overflow: "hidden" }}>
                  <div style={{ height: "100%", width: `${pct}%`, borderRadius: 3, background: pct >= 100 ? C.green : C.orange, transition: "width .25s ease" }} />
                </div>
              </div>
            )}

            <div style={{ display: "flex", flexDirection: "column", gap: 28 }}>
              {slides.map((slide, slideIndex) => (
                <section
                  key={slide.id}
                  className="assignment-document"
                  style={{
                    background: "#fff",
                    border: "1px solid #d8dce3",
                    borderRadius: 4,
                    boxShadow: "0 5px 22px rgba(20,35,60,.09)",
                    width: "min(100%, 816px)",
                    minHeight: 320,
                    boxSizing: "border-box",
                    padding: "clamp(30px, 6vw, 76px) clamp(24px, 7vw, 82px)",
                    margin: "0 auto",
                  }}
                >
                  {slideIndex === 0 && (
                    <div style={{ marginBottom: 30, paddingBottom: 22, borderBottom: `1px solid ${C.sep}` }}>
                      <div style={{ ...TS.micro, color: C.sub, marginBottom: 8 }}>Assignment module</div>
                      <h1 style={{ ...TS.title, fontSize: 25, lineHeight: 1.25, margin: "0 0 8px" }}>
                        {assignment.title || "Untitled module"}
                      </h1>
                      {assignment.description && (
                        <div style={{ ...TS.body, color: C.sub, lineHeight: 1.6 }}>{assignment.description}</div>
                      )}
                      {assignment.passmark > 0 && totalQuestions > 0 && (
                        <div style={{ ...TS.caption, color: C.sub, marginTop: 10 }}>Pass mark: {assignment.passmark}%</div>
                      )}
                    </div>
                  )}

                  <div style={{ ...TS.micro, color: C.sub, marginBottom: 14, letterSpacing: 1 }}>Slide {slideIndex + 1} of {slides.length}</div>
                  {slide.title && <h2 style={{ ...TS.title, fontSize: 22, lineHeight: 1.3, margin: "0 0 22px", color: "#172033" }}>{slide.title}</h2>}

                  <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                    {slide.blocks.map((block) => {
                      if (block.type === "text") {
                        return (
                          <div
                            key={block.id}
                            className="assignment-text-block"
                            style={{ textAlign: block.align }}
                          >
                            {renderFormatted(block.text)}
                          </div>
                        );
                      }
                      if (block.type === "media") return <MediaView key={block.id} block={block} />;

                      const value = answers[block.id];
                      const answered = isAnswered(value);
                      const flagged = showMissing && block.required && !answered;
                      return (
                        <div
                          key={block.id}
                          id={`q-${block.id}`}
                          style={{
                            background: flagged ? "rgba(255,59,48,0.045)" : C.bg,
                            border: flagged ? "1.5px solid rgba(255,59,48,0.5)" : `1px solid ${C.sep}`,
                            borderRadius: 14,
                            padding: 16,
                            scrollMarginTop: 84,
                            transition: "border-color .2s, background .2s",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
                            <span style={{ width: 26, height: 26, borderRadius: 999, background: answered ? "rgba(52,199,89,0.16)" : "rgba(0,122,255,0.12)", color: answered ? "#1E8E4A" : C.blue, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 13, fontWeight: 800, flexShrink: 0, marginTop: 1 }}>
                              {answered ? <IconCheck /> : questionNumber[block.id] ?? "?"}
                            </span>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div style={{ ...TS.body, fontSize: 15.5, fontWeight: 600, lineHeight: 1.45, whiteSpace: "pre-wrap" }}>
                                {renderFormatted(block.prompt)}
                              </div>
                              {flagged && <div style={{ ...TS.caption, color: C.red, marginTop: 4 }}>This question needs an answer before submitting.</div>}
                            </div>
                          </div>

                          <div style={{ marginTop: 12 }}>
                            {block.kind === "short" && (
                              <input value={typeof value === "string" ? value : ""} onChange={(e) => setAnswer(block.id, e.target.value)} placeholder="Type your answer…" style={inputStyle} onFocus={(e) => focusBorder(true, e)} onBlur={(e) => focusBorder(false, e)} />
                            )}
                            {block.kind === "long" && (
                              <>
                                <textarea value={typeof value === "string" ? value : ""} onChange={(e) => setAnswer(block.id, e.target.value)} rows={5} placeholder="Type your answer…" style={{ ...inputStyle, minHeight: 150, resize: "vertical", display: "block" }} onFocus={(e) => focusBorder(true, e)} onBlur={(e) => focusBorder(false, e)} />
                                {typeof value === "string" && value.length > 0 && (
                                  <div style={{ ...TS.caption, color: C.sub, textAlign: "right", marginTop: 6 }}>{value.length} character{value.length === 1 ? "" : "s"}</div>
                                )}
                              </>
                            )}
                            {(block.kind === "single" || block.kind === "multi") && (
                              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                                {block.options.map((opt) => {
                                  const selected = block.kind === "single" ? value === opt : Array.isArray(value) && value.includes(opt);
                                  return <OptionRow key={opt} kind={block.kind as "single" | "multi"} selected={Boolean(selected)} label={opt} onToggle={() => block.kind === "single" ? setAnswer(block.id, opt) : toggleMulti(block.id, opt)} />;
                                })}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>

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

            <div style={{ maxWidth: 816, margin: "22px auto 0", display: "flex", justifyContent: "flex-end" }}>
              <button
                onClick={handleSubmit}
                disabled={submitting}
                style={{
                  background: C.green,
                  color: "#fff",
                  border: "none",
                  borderRadius: 12,
                  padding: "13px 26px",
                  fontSize: 14,
                  fontWeight: 700,
                  fontFamily: FONT,
                  cursor: submitting ? "default" : "pointer",
                  opacity: submitting ? 0.65 : 1,
                  boxShadow: "0 4px 14px rgba(52,199,89,0.30)",
                }}
              >
                {submitting ? "Submitting…" : totalQuestions === 0 ? "Finish module" : "Submit assignment"}
              </button>
            </div>

            {totalQuestions > 0 && (
              <div style={{ ...TS.caption, color: C.sub, textAlign: "center", marginTop: 14 }}>
                All slides are shown above. Your answers are kept until you submit.
              </div>
            )}
            {totalQuestions === 0 && (
              <div style={{ ...TS.caption, color: C.sub, textAlign: "center", marginTop: 14 }}>
                This module is reading material — finish it to unlock the next module.
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
