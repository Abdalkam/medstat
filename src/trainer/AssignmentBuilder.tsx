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
/* Rich-text HTML support shared by the trainer editor and trainee reader.
   The assignment JSON shape is unchanged: sanitized HTML remains in each
   text block's existing `text` field. Only a conservative formatting
   allowlist is retained; scripts, event handlers, URLs in CSS and unsafe
   elements are discarded. */
const RICH_TAGS = new Set([
  "P", "BR", "DIV", "SPAN", "STRONG", "B", "EM", "I", "U", "S",
  "H1", "H2", "H3", "H4", "UL", "OL", "LI", "BLOCKQUOTE",
  "TABLE", "THEAD", "TBODY", "TFOOT", "TR", "TH", "TD", "COLGROUP", "COL", "CAPTION",
  "HR", "A", "FONT", "IMG",
]);

const RICH_STYLES = new Set([
  "text-align", "color", "background-color", "background", "font-size", "font-weight",
  "font-style", "font-family", "text-decoration", "text-decoration-line",
  "margin-left", "margin-right", "margin-top", "margin-bottom",
  "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
  "border", "border-top", "border-right", "border-bottom", "border-left",
  "border-collapse", "border-spacing", "border-top-width", "border-right-width",
  "border-bottom-width", "border-left-width", "border-top-style", "border-right-style",
  "border-bottom-style", "border-left-style", "border-top-color", "border-right-color",
  "border-bottom-color", "border-left-color", "width", "min-width", "max-width",
  "height", "min-height", "max-height", "vertical-align", "table-layout",
  "white-space", "line-height", "list-style-type", "letter-spacing", "text-indent",
  "word-break", "overflow-wrap", "page-break-before", "page-break-after", "break-inside",
]);

function safeRichStyleValue(prop: string, raw: string): string | null {
  const value = raw.trim();
  if (!value || /url\s*\(|expression\s*\(|javascript:|@import/i.test(value)) return null;
  const color = /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%/]+\)|hsla?\([\d\s.,%deg+-]+\)|[a-z]+)$/i;
  const length = /^(0|auto|\d+(?:\.\d+)?(?:px|pt|pc|in|cm|mm|em|rem|%))$/i;
  const border = /^(?:(?:0|\d+(?:\.\d+)?(?:px|pt|pc|in|cm|mm|em|rem))\s+)?(?:none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)(?:\s+(?:#[0-9a-f]{3,8}|rgba?\([\d\s.,%/]+\)|[a-z]+))?$/i;
  if (prop === "color" || prop === "background-color" || prop === "background" || prop.endsWith("-color")) return color.test(value) ? value : null;
  if (["width", "min-width", "max-width", "height", "min-height", "max-height", "padding", "padding-top", "padding-right", "padding-bottom", "padding-left", "margin-left", "margin-right", "margin-top", "margin-bottom", "border-spacing"].includes(prop)) {
    return value.split(/\s+/).length <= 2 && value.split(/\s+/).every((part) => length.test(part)) ? value : null;
  }
  if (prop === "font-size") return /^\d+(?:\.\d+)?(?:px|pt|pc|em|rem|%)$/i.test(value) ? value : null;
  if (prop === "text-align") return /^(left|right|center|justify|start|end)$/i.test(value) ? value : null;
  if (prop === "font-weight") return /^(normal|bold|bolder|lighter|[1-9]00)$/i.test(value) ? value : null;
  if (prop === "font-style") return /^(normal|italic|oblique)$/i.test(value) ? value : null;
  if (prop === "text-decoration" || prop === "text-decoration-line") return /^(none|underline|overline|line-through)(\s+(underline|overline|line-through))*$/i.test(value) ? value : null;
  if (prop.startsWith("border") && prop.endsWith("-style")) return /^(none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)$/i.test(value) ? value : null;
  if (prop.startsWith("border") && prop.endsWith("-width")) return length.test(value) ? value : null;
  if (prop === "border" || /^border-(top|right|bottom|left)$/.test(prop)) return border.test(value) ? value : null;
  if (prop === "border-collapse") return /^(collapse|separate)$/i.test(value) ? value : null;
  if (prop === "vertical-align") return /^(top|middle|bottom|baseline|sub|super|text-top|text-bottom)$/i.test(value) ? value : null;
  if (prop === "table-layout") return /^(auto|fixed)$/i.test(value) ? value : null;
  if (prop === "white-space") return /^(normal|nowrap|pre|pre-wrap|pre-line|break-spaces)$/i.test(value) ? value : null;
  if (prop === "line-height") return /^(normal|\d+(?:\.\d+)?(?:px|pt|em|rem|%)?)$/i.test(value) ? value : null;
  if (prop === "list-style-type") return /^(disc|circle|square|decimal|decimal-leading-zero|lower-alpha|upper-alpha|lower-roman|upper-roman|none)$/i.test(value) ? value : null;
  if (prop === "font-family") return value.length <= 120 && /^[\w\s,'"-]+$/.test(value) ? value : null;
  return null;
}

function sanitizeRichHtml(input: string): string {
  if (!input) return "";
  if (typeof DOMParser === "undefined") return input.replace(/<[^>]*>/g, "");
  const parsed = new DOMParser().parseFromString(input, "text/html");
  const escapeAttr = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const clean = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      return (node.textContent ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const el = node as HTMLElement;
    const tag = el.tagName.toUpperCase();
    // Never retain active or embedded content, even by unwrapping it.
    if (["SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "SVG", "MATH", "FORM", "INPUT", "BUTTON", "VIDEO", "AUDIO"].includes(tag)) return "";
    const children = Array.from(el.childNodes).map(clean).join("");
    if (!RICH_TAGS.has(tag)) return children;
    let attrs = "";
    if (tag === "FONT") {
      const legacySize = Number(el.getAttribute("size") || 3);
      const pxByLegacySize: Record<number, number> = { 1: 10, 2: 10, 3: 12, 4: 14, 5: 18, 6: 24, 7: 32 };
      if (!el.style.getPropertyValue("font-size")) el.style.setProperty("font-size", `${pxByLegacySize[legacySize] ?? 12}px`);
    }
    if (tag === "A") {
      const href = el.getAttribute("href") ?? "";
      if (/^(https?:|mailto:)/i.test(href)) attrs += ` href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer"`;
    }
    if (tag === "TH" || tag === "TD" || tag === "COL") {
      const widthAttr = el.getAttribute("width");
      if (widthAttr && /^(\d{1,4}(?:\.\d+)?%?|auto)$/i.test(widthAttr)) attrs += ` width="${escapeAttr(widthAttr)}"`;
    }
    if (tag === "TH" || tag === "TD") {
      for (const attr of ["colspan", "rowspan"]) {
        const n = Number(el.getAttribute(attr));
        if (Number.isInteger(n) && n >= 1 && n <= 100) attrs += ` ${attr}="${n}"`;
      }
      if (tag === "TH" && /^(row|col|rowgroup|colgroup)$/i.test(el.getAttribute("scope") || "")) attrs += ` scope="${el.getAttribute("scope")!.toLowerCase()}"`;
    }
    if (tag === "COL" && el.getAttribute("span")) {
      const n = Number(el.getAttribute("span"));
      if (Number.isInteger(n) && n >= 1 && n <= 100) attrs += ` span="${n}"`;
    }
    if (tag === "TABLE") {
      const width = el.getAttribute("width");
      if (width && /^(\d{1,4}%?|auto)$/i.test(width)) attrs += ` width="${escapeAttr(width)}"`;
    }
    if (tag === "IMG") {
      const src = el.getAttribute("src") || "";
      // Preserve pasted raster images; never allow SVG, javascript or file URLs.
      if (/^(https?:\/\/|data:image\/(?:png|jpeg|gif|webp);base64,)/i.test(src)) {
        attrs += ` src="${escapeAttr(src)}"`;
        const alt = el.getAttribute("alt");
        if (alt) attrs += ` alt="${escapeAttr(alt.slice(0, 500))}"`;
        for (const dim of ["width", "height"]) {
          const raw = el.getAttribute(dim) || el.style?.getPropertyValue(dim) || "";
          if (/^\d{1,4}(?:px|%)?$/i.test(raw)) attrs += ` ${dim}="${escapeAttr(raw)}"`;
        }
      } else return "";
    }
    const styles: string[] = [];
    for (const prop of RICH_STYLES) {
      const value = safeRichStyleValue(prop, el.style?.getPropertyValue(prop) || "");
      if (value) styles.push(`${prop}:${value}`);
    }
    if (styles.length) attrs += ` style="${escapeAttr(styles.join(";"))}"`;
    if (["BR", "HR", "COL", "IMG"].includes(tag)) return `<${tag.toLowerCase()}${attrs}/>`;
    const outputTag = tag === "FONT" ? "span" : tag.toLowerCase();
    return `<${outputTag}${attrs}>${children}</${outputTag}>`;
  };
  return Array.from(parsed.body.childNodes).map(clean).join("");
}

function toEditorHtml(value: string): string {
  if (!value) return "";
  if (/<(p|div|br|span|strong|b|em|i|u|s|a|h[1-6]|ul|ol|li|table|blockquote|hr)\b/i.test(value)) {
    return sanitizeRichHtml(value);
  }
  let escaped = value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  escaped = escaped
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<u>$1</u>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>");
  return escaped.split(/\n{2,}/).map((part) => `<p>${part.replace(/\n/g, "<br/>")}</p>`).join("");
}


/* Inline text formatting: **bold**  *italic*  __underline__.
   Rendered with React nodes (no innerHTML), so it is XSS-safe by construction. */
const MARKUP_RE = /(\*\*([^*]+)\*\*)|(__([^_]+)__)|(\*([^*]+)\*)/g;

function renderFormatted(text: string): React.ReactNode[] {
  if (!text) return [];
  if (/<(p|div|br|strong|b|em|i|u|h[1-6]|ul|ol|li|table|blockquote)\b/i.test(text)) {
    return [<span key="rich" dangerouslySetInnerHTML={{ __html: sanitizeRichHtml(text) }} />];
  }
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

/* ContentEditable field: real inline rich-text editing, with the document
   ribbon above it controlling the browser's native editing commands. */
function RichTextField({
  value, onChange, style, placeholder, onFocus,
}: {
  value: string;
  onChange: (html: string) => void;
  style?: React.CSSProperties;
  placeholder?: string;
  onFocus?: (el: HTMLElement) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const lastValue = useRef(value);
  useEffect(() => {
    const el = ref.current;
    if (!el || document.activeElement === el) return;
    const html = toEditorHtml(value);
    if (el.innerHTML !== html) el.innerHTML = html;
    lastValue.current = value;
  }, [value]);
  return (
    <div
      ref={ref}
      contentEditable
      suppressContentEditableWarning
      data-rich-editor="true"
      data-placeholder={placeholder || "Start typing your document…"}
      onFocus={(e) => onFocus?.(e.currentTarget)}
      onPaste={(e) => {
        e.preventDefault();
        const clipboard = e.clipboardData;
        const html = clipboard.getData("text/html");
        const plain = clipboard.getData("text/plain");
        const insert = (markup: string) => {
          if (!markup) return;
          document.execCommand("insertHTML", false, markup);
          const el = ref.current;
          if (el) {
            const cleaned = sanitizeRichHtml(el.innerHTML);
            if (el.innerHTML !== cleaned) el.innerHTML = cleaned;
            lastValue.current = cleaned;
            onChange(cleaned);
          }
        };
        const imageFiles = Array.from(clipboard.items || [])
          .filter((item) => item.kind === "file" && /^image\/(png|jpeg|gif|webp)$/i.test(item.type))
          .map((item) => item.getAsFile()).filter((file): file is File => !!file && file.size <= 5 * 1024 * 1024);
        if (html || imageFiles.length) {
          // Prefer the rich clipboard payload. Also recover raster images
          // exposed as clipboard files by PowerPoint and other applications.
          void (async () => {
            const dataUrls = await Promise.all(imageFiles.map((file) => new Promise<string>((resolve) => {
              const reader = new FileReader();
              reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
              reader.onerror = () => resolve("");
              reader.readAsDataURL(file);
            })));
            const embeddedImages = dataUrls.filter(Boolean).map((src) => `<img src="${src}" style="max-width:100%;height:auto;"/>`).join("");
            insert(sanitizeRichHtml(html || "") + embeddedImages);
          })();
          return;
        }
        if (plain) {
          const escaped = plain.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
          insert(escaped.split(/\r?\n/).map((line) => line ? `<p>${line}</p>` : "<p><br/></p>").join(""));
        }
      }}
      onInput={(e) => {
        const html = sanitizeRichHtml(e.currentTarget.innerHTML);
        lastValue.current = html;
        onChange(html);
      }}
      onBlur={(e) => {
        const html = sanitizeRichHtml(e.currentTarget.innerHTML);
        if (e.currentTarget.innerHTML !== html) e.currentTarget.innerHTML = html;
        lastValue.current = html;
        onChange(html);
      }}
      style={{
        minHeight: 72,
        outline: "none",
        whiteSpace: "normal",
        overflowWrap: "anywhere",
        ...style,
      }}
    />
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
  const [selectedCell, setSelectedCell] = useState({ row: 0, col: 0 });
  const setHeader = (i: number, v: string) => {
    const headers = Array.from({ length: cols }, (_, j) => block.headers[j] ?? "");
    headers[i] = v;
    onChange({ headers });
  };
  const setCell = (ri: number, ci: number, v: string) => {
    const rows = block.rows.map((r, j) => {
      if (j !== ri) return r;
      const next = Array.from({ length: cols }, (_, k) => r[k] ?? "");
      next[ci] = v;
      return next;
    });
    onChange({ rows });
  };
  const addRowAt = (index: number) => {
    const rows = block.rows.slice();
    rows.splice(Math.max(0, Math.min(index, rows.length)), 0, Array.from({ length: cols }, () => ""));
    onChange({ rows });
    setSelectedCell({ row: Math.max(0, Math.min(index, rows.length - 1)), col: selectedCell.col });
  };
  const removeRow = (ri: number) => onChange({ rows: block.rows.filter((_, j) => j !== ri) });
  const addColAt = (index: number) => {
    const at = Math.max(0, Math.min(index, cols));
    const headers = Array.from({ length: cols }, (_, j) => block.headers[j] ?? "");
    headers.splice(at, 0, "");
    const rows = block.rows.map((r) => {
      const next = Array.from({ length: cols }, (_, j) => r[j] ?? "");
      next.splice(at, 0, "");
      return next;
    });
    onChange({ headers, rows });
    setSelectedCell({ row: selectedCell.row, col: at });
  };
  const removeCol = (ci: number) => {
    if (cols <= 1) return;
    onChange({ headers: block.headers.filter((_, j) => j !== ci), rows: block.rows.map((r) => r.filter((_, j) => j !== ci)) });
    setSelectedCell({ row: selectedCell.row, col: Math.max(0, ci - 1) });
  };
  const btn: React.CSSProperties = { background: "#fff", color: "#3c4043", border: "1px solid #dadce0", borderRadius: 5, padding: "7px 10px", fontSize: 12, fontWeight: 600, fontFamily: FONT, cursor: "pointer" };
  const cellInput: React.CSSProperties = { width: "100%", minWidth: 76, minHeight: 34, boxSizing: "border-box", border: "1px solid transparent", borderRadius: 2, padding: "7px 8px", fontSize: 13, fontFamily: 'Aptos, Calibri, Arial, sans-serif', color: C.text, outline: "none", background: "transparent" };
  return (
    <div style={{ ...BLOCK_BOX, background: "#fff", borderRadius: 6, borderColor: "#dadce0", padding: 12 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 9, marginBottom: 10, flexWrap: "wrap" }}>
        <BlockTag tone="blue">Table</BlockTag>
        <span style={{ fontSize: 12, color: C.sub }}>{block.rows.length} rows × {cols} columns</span>
        <div style={{ flex: 1 }} />
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: C.sub, fontWeight: 600, cursor: "pointer" }}>
          <input type="checkbox" checked={block.striped} onChange={(e) => onChange({ striped: e.target.checked })} /> Banded rows
        </label>
        <AlignPicker value={block.align} onChange={(al) => onChange({ align: al })} />
        <MiniIconBtn title="Remove table" danger onClick={onRemove}><IconTrash /></MiniIconBtn>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", padding: "8px 0", borderTop: "1px solid #e8eaed", borderBottom: "1px solid #e8eaed", marginBottom: 10 }}>
        <span style={{ fontSize: 11, color: C.sub, fontWeight: 700, marginRight: 3 }}>INSERT</span>
        <button type="button" onClick={() => addRowAt(selectedCell.row)} style={btn}>↑ Row above</button>
        <button type="button" onClick={() => addRowAt(selectedCell.row + 1)} style={btn}>↓ Row below</button>
        <button type="button" onClick={() => addColAt(selectedCell.col)} style={btn}>← Column left</button>
        <button type="button" onClick={() => addColAt(selectedCell.col + 1)} style={btn}>→ Column right</button>
        <span style={{ width: 1, height: 22, background: C.sep, margin: "0 3px" }} />
        <button type="button" onClick={() => removeRow(selectedCell.row)} disabled={!block.rows.length} style={{ ...btn, color: C.red, opacity: block.rows.length ? 1 : .45 }}>Delete row</button>
        <button type="button" onClick={() => removeCol(selectedCell.col)} disabled={cols <= 1} style={{ ...btn, color: C.red, opacity: cols > 1 ? 1 : .45 }}>Delete column</button>
      </div>
      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", minWidth: Math.max(340, cols * 120), borderCollapse: "collapse", tableLayout: "auto", fontSize: 13 }}>
          <thead><tr>{Array.from({ length: cols }).map((_, i) => (
            <th key={i} style={{ padding: 2, border: "1px solid #c9cdd3", background: "#f1f3f4" }}>
              <input value={block.headers[i] ?? ""} onFocus={() => setSelectedCell({ row: 0, col: i })} onChange={(e) => setHeader(i, e.target.value)} placeholder={`Column ${i + 1}`} aria-label={`Table column ${i + 1} heading`} style={{ ...cellInput, fontWeight: 700, background: "#f1f3f4" }} />
            </th>
          ))}</tr></thead>
          <tbody>{block.rows.map((row, ri) => (
            <tr key={ri}>{Array.from({ length: cols }).map((_, ci) => {
              const active = selectedCell.row === ri && selectedCell.col === ci;
              return <td key={ci} style={{ padding: 2, border: `1px solid ${active ? C.blue : "#d6d9de"}`, background: active ? "#eef5ff" : block.striped && ri % 2 === 1 ? "#f8f9fa" : "#fff" }}>
                <input value={row[ci] ?? ""} onFocus={() => setSelectedCell({ row: ri, col: ci })} onChange={(e) => setCell(ri, ci, e.target.value)} placeholder="Type here" aria-label={`Row ${ri + 1}, column ${ci + 1}`} style={{ ...cellInput, borderColor: active ? "#9bbce8" : "transparent", background: "transparent" }} />
              </td>;
            })}</tr>
          ))}</tbody>
        </table>
      </div>
      <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
        <button type="button" onClick={() => addColAt(cols)} style={btn}>＋ Add column</button>
        <button type="button" onClick={() => addRowAt(block.rows.length)} style={btn}>＋ Add row</button>
        <span style={{ fontSize: 11, color: C.sub, alignSelf: "center" }}>Select a cell, then use the insert/delete controls to edit around it.</span>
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

const ribbonButton: React.CSSProperties = {
  height: 36, padding: "0 12px", border: "1px solid #dadce0", borderRadius: 5,
  background: "#fff", color: "#3c4043", font: "600 12px Arial, sans-serif", cursor: "pointer",
};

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
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [business, setBusiness] = useState<BusinessInfo>(
    () => readLocalBusiness() ?? { name: "", phone: "", logo: null }
  );

  const fileRef = useRef<HTMLInputElement | null>(null);
  const targetSlideRef = useRef<number>(0);
  const taRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const [ribbonTab, setRibbonTab] = useState<"Home" | "Insert" | "Layout" | "Review" | "View">("Home");
  const [dividerDragOver, setDividerDragOver] = useState<number | null>(null);
  const lastRichEditorRef = useRef<HTMLElement | null>(null);
  const savedEditorRangeRef = useRef<Range | null>(null);
  const rememberEditorSelection = () => {
    const editor = lastRichEditorRef.current;
    const selection = window.getSelection();
    if (!editor || !selection || selection.rangeCount === 0) return;
    const range = selection.getRangeAt(0);
    if (editor.contains(range.commonAncestorContainer)) savedEditorRangeRef.current = range.cloneRange();
  };
  const runEditorCommand = (command: string, value?: string) => {
    const active = document.activeElement as HTMLElement | null;
    const editor = (active?.closest?.('[data-rich-editor="true"]') as HTMLElement | null) || lastRichEditorRef.current;
    if (editor) {
      editor.focus();
      const selection = window.getSelection();
      const savedRange = savedEditorRangeRef.current;
      if (selection && savedRange && editor.contains(savedRange.commonAncestorContainer)) {
        selection.removeAllRanges();
        selection.addRange(savedRange);
      }
    }
    document.execCommand("styleWithCSS", false, "true");
    document.execCommand(command, false, value);
    if (editor) editor.dispatchEvent(new Event("input", { bubbles: true }));
  };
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

  const setSlide = (idx: number, fn: (s: Slide) => Slide) => {
    setSaveSuccess(null);
    setSlides((prev) => prev.map((s, i) => (i === idx ? fn(s) : s)));
  };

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
      table: { type: "table", id: uid(), headers: ["", "", ""], rows: [["", "", ""], ["", "", ""], ["", "", ""]], striped: true, align: "left" },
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

  const moveSlide = (idx: number, dir: -1 | 1) => {
    const nextIndex = idx + dir;
    if (nextIndex < 0 || nextIndex >= slides.length) return;
    setSlides((prev) => {
      const next = [...prev];
      const tmp = next[idx];
      next[idx] = next[nextIndex];
      next[nextIndex] = tmp;
      return next;
    });
    setActiveSlideIndex(nextIndex);
  };

  const addBlock = (slideIdx: number, block: Block) =>
    setSlide(slideIdx, (s) => ({ ...s, blocks: [...s.blocks, block] }));

  const insertDividerAtEnd = (slideIdx: number) => {
    if (slideIdx < 0 || slideIdx >= slides.length) return;
    setSlide(slideIdx, (s) => ({ ...s, blocks: [...s.blocks, { type: "divider", id: uid() }] }));
    setActiveSlideIndex(slideIdx);
  };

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
    setSaveSuccess(null);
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
      if (assignmentId) {
        setSaveSuccess(`Saved at ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`);
      } else {
        navigate(`/trainer/assignments/${courseId}`);
      }
    } catch (e: any) {
      const msg = String(e?.message ?? "Could not save the module.");
      setSaveErr(msg);
      setSaveSuccess(null);
    } finally {
      setSaving(false);
    }
  };

  // Match the familiar Word shortcut. Prevent the browser's Save Page dialog.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (!saving && !uploading && !loading) void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSave, saving, uploading, loading]);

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
          {saveSuccess && <span role="status" style={{ ...TS.caption, color: C.green, fontWeight: 700 }}>{saveSuccess}</span>}
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={saving || uploading || loading}
            title="Save module (Ctrl+S)"
            style={{
              display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 8,
              minWidth: 112, height: 40, padding: "0 16px", border: "none", borderRadius: 9,
              background: saving || uploading || loading ? "#9bbce8" : "#185abd", color: "#fff",
              font: `700 13px ${FONT}`, cursor: saving || uploading || loading ? "default" : "pointer",
              boxShadow: "0 2px 6px rgba(24,90,189,.22)",
            }}
          >
            <span aria-hidden="true" style={{ fontSize: 16 }}>▣</span>
            {saving ? "Saving…" : assignmentId ? "Save" : "Create & save"}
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
          <div style={{ ...TS.micro, color: C.sub, padding: "0 8px", marginBottom: 10 }}>Document pages</div>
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
            <span style={{ fontSize: 18, lineHeight: 1 }}>＋</span> Add page
          </button>

          <div style={{ ...TS.micro, color: C.sub, padding: "0 8px", margin: "22px 0 9px" }}>
            Pages · {slides.length}
          </div>
          {slides.length === 0 ? (
            <div style={{ padding: "12px 9px", color: C.sub, fontSize: 12, lineHeight: 1.5 }}>
              Your document pages will appear here. Add a page to begin.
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

          <div style={{ borderTop: `1px solid ${C.sep}`, margin: "18px 2px 14px" }} />
          <div style={{ ...TS.micro, color: C.sub, padding: "0 8px", marginBottom: 9 }}>Module settings</div>
          <div style={{ padding: "0 4px", display: "flex", flexDirection: "column", gap: 9 }}>
            <div>
              <FieldLabel>Module title</FieldLabel>
              <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Module title" style={{ ...inputStyle, fontSize: 12, padding: "9px 10px" }} onFocus={(e) => focusBorder(true, e)} onBlur={(e) => focusBorder(false, e)} />
            </div>
            <div>
              <FieldLabel>Description</FieldLabel>
              <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} placeholder="What will trainees learn?" style={{ ...inputStyle, fontSize: 12, padding: "9px 10px", resize: "vertical" }} onFocus={(e) => focusBorder(true, e)} onBlur={(e) => focusBorder(false, e)} />
            </div>
            <div>
              <FieldLabel>Pass mark (%)</FieldLabel>
              <input type="number" min={0} max={100} value={passmark} onChange={(e) => setPassmark(e.target.value)} style={{ ...inputStyle, fontSize: 12, padding: "9px 10px" }} onFocus={(e) => focusBorder(true, e)} onBlur={(e) => focusBorder(false, e)} />
            </div>
            <div>
              <FieldLabel>Status</FieldLabel>
              <select value={status} onChange={(e) => setStatus(e.target.value)} style={{ ...inputStyle, fontSize: 12, padding: "9px 10px", appearance: "none", cursor: "pointer" }}>
                <option value="published">Published</option>
                <option value="draft">Draft</option>
              </select>
            </div>
            <div>
              <FieldLabel>Next module unlocks</FieldLabel>
              <select value={unlockNext} onChange={(e) => setUnlockNext(e.target.value as "completed" | "any")} style={{ ...inputStyle, fontSize: 12, padding: "9px 10px", appearance: "none", cursor: "pointer" }}>
                <option value="completed">After all questions completed</option>
                <option value="any">Immediately after submission</option>
              </select>
            </div>
          </div>

          <div style={{ borderTop: `1px solid ${C.sep}`, margin: "18px 2px 14px" }} />
          <div style={{ ...TS.micro, color: C.sub, padding: "0 8px", marginBottom: 8 }}>Selected slide controls</div>
          {slides.length > 0 ? (
            <div style={{ padding: "0 4px" }}>
              <FieldLabel>Slide title</FieldLabel>
              <input
                value={slides[Math.min(activeSlideIndex, slides.length - 1)]?.title ?? ""}
                onChange={(e) => setSlide(Math.min(activeSlideIndex, slides.length - 1), (slide) => ({ ...slide, title: e.target.value }))}
                placeholder={`Slide ${Math.min(activeSlideIndex + 1, slides.length)} title`}
                style={{ ...inputStyle, fontSize: 12, padding: "9px 10px" }}
                onFocus={(e) => focusBorder(true, e)} onBlur={(e) => focusBorder(false, e)}
              />
              <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
                <button type="button" title="Move slide up" disabled={activeSlideIndex <= 0} onClick={() => moveSlide(activeSlideIndex, -1)} style={{ ...{ background: C.bg, color: C.text, border: "none", borderRadius: 9, padding: "8px 10px", font: `600 11px ${FONT}`, cursor: "pointer" }, flex: 1, padding: "8px 4px", opacity: activeSlideIndex <= 0 ? .4 : 1 }}>↑ Move up</button>
                <button type="button" title="Move slide down" disabled={activeSlideIndex >= slides.length - 1} onClick={() => moveSlide(activeSlideIndex, 1)} style={{ ...{ background: C.bg, color: C.text, border: "none", borderRadius: 9, padding: "8px 10px", font: `600 11px ${FONT}`, cursor: "pointer" }, flex: 1, padding: "8px 4px", opacity: activeSlideIndex >= slides.length - 1 ? .4 : 1 }}>↓ Move down</button>
              </div>
              <button type="button" onClick={() => removeSlide(Math.min(activeSlideIndex, slides.length - 1))} style={{ ...{ background: C.bg, color: C.text, border: "none", borderRadius: 9, padding: "8px 10px", font: `600 11px ${FONT}`, cursor: "pointer" }, width: "100%", marginTop: 7, color: C.red, background: "rgba(255,59,48,.08)" }}>Delete selected slide</button>
            </div>
          ) : (
            <div style={{ padding: "0 8px", color: C.sub, fontSize: 11.5 }}>Create a slide to access its settings.</div>
          )}

          {/* Content insertion and saving are intentionally kept in the main
              Word-style ribbon/header only. The sidebar is for page navigation
              and document/module settings, avoiding duplicate controls. */}
        </aside>

        <main style={{ flex: 1, minWidth: 0, padding: "0 0 96px", background: "#f3f4f6" }}>
        <style>{`[data-rich-editor="true"]:empty:before{content:attr(data-placeholder);color:#9aa0a6;pointer-events:none}[data-rich-editor="true"] p{margin:0 0 12px}[data-rich-editor="true"] ul,[data-rich-editor="true"] ol{padding-left:28px}[data-rich-editor="true"] blockquote{border-left:3px solid #c5d5f5;margin:12px 0;padding:4px 16px;color:#5f6368}[data-document-page]{print-color-adjust:exact}@media print{body{background:#fff!important}[data-document-page]{box-shadow:none!important;border:0!important;margin:0 auto!important;page-break-after:always}}`}</style>
        <div style={{ position: "sticky", top: 60, zIndex: 30, background: "#fff", borderBottom: "1px solid #dfe3e8", boxShadow: "0 2px 8px rgba(0,0,0,.04)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 4, padding: "8px 20px 0", borderBottom: "1px solid #edf0f3" }}>
            {(["Home", "Insert", "Layout", "Review", "View"] as const).map((tab) => (
              <button key={tab} type="button" onClick={() => setRibbonTab(tab)} style={{ border: 0, borderBottom: ribbonTab === tab ? "3px solid #185abd" : "3px solid transparent", background: "transparent", color: ribbonTab === tab ? "#185abd" : "#3c4043", padding: "9px 14px 10px", font: `600 13px ${FONT}`, cursor: "pointer" }}>{tab}</button>
            ))}
            <span style={{ marginLeft: "auto", color: "#6b7280", fontSize: 12, paddingBottom: 8 }}>Document editor</span>
          </div>
          <div style={{ minHeight: 74, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", padding: "10px 20px" }}>
            {ribbonTab === "Home" && <>
              <select aria-label="Text style" onChange={(e) => runEditorCommand("formatBlock", e.target.value)} defaultValue="P" style={{ height: 34, border: "1px solid #dadce0", borderRadius: 5, padding: "0 8px", background: "#fff", minWidth: 116 }}>
                <option value="P">Normal</option><option value="H1">Heading 1</option><option value="H2">Heading 2</option><option value="H3">Heading 3</option><option value="BLOCKQUOTE">Quote</option>
              </select>
              <select aria-label="Font family" onChange={(e) => runEditorCommand("fontName", e.target.value)} defaultValue="Aptos" style={{ height: 34, border: "1px solid #dadce0", borderRadius: 5, padding: "0 8px", background: "#fff", width: 130 }}>
                <option>Aptos</option><option>Arial</option><option>Calibri</option><option>Georgia</option><option>Times New Roman</option><option>Verdana</option>
              </select>
              <select aria-label="Font size" onMouseDown={rememberEditorSelection} onKeyDown={rememberEditorSelection} onChange={(e) => { runEditorCommand("fontSize", e.target.value); e.currentTarget.blur(); }} defaultValue="3" style={{ height: 34, border: "1px solid #dadce0", borderRadius: 5, padding: "0 8px", background: "#fff", width: 66 }}>
                <option value="2">10</option><option value="3">12</option><option value="4">14</option><option value="5">18</option><option value="6">24</option><option value="7">32</option>
              </select>
              <span style={{ width: 1, height: 34, background: "#e5e7eb", margin: "0 4px" }} />
              {[
                ["bold", "B", "Bold"], ["italic", "I", "Italic"], ["underline", "U", "Underline"], ["strikeThrough", "S", "Strikethrough"],
              ].map(([cmd, glyph, label]) => <button key={cmd} type="button" title={label} onMouseDown={(e) => e.preventDefault()} onClick={() => runEditorCommand(cmd)} style={{ width: 34, height: 34, border: "1px solid #dadce0", borderRadius: 5, background: "#fff", font: `${cmd === "italic" ? "italic " : ""}${cmd === "bold" ? "700 " : ""}15px Georgia`, textDecoration: cmd === "underline" ? "underline" : cmd === "strikeThrough" ? "line-through" : "none", cursor: "pointer" }}>{glyph}</button>)}
              <input aria-label="Text color" title="Text color" type="color" defaultValue="#202124" onChange={(e) => runEditorCommand("foreColor", e.target.value)} style={{ width: 36, height: 34, padding: 2, border: "1px solid #dadce0", borderRadius: 5, background: "#fff" }} />
              <span style={{ width: 1, height: 34, background: "#e5e7eb", margin: "0 4px" }} />
              {[
                ["justifyLeft", "≡", "Align left"], ["justifyCenter", "☰", "Center"], ["justifyRight", "≡", "Align right"], ["justifyFull", "☷", "Justify"],
                ["insertUnorderedList", "•", "Bullets"], ["insertOrderedList", "1.", "Numbering"],
              ].map(([cmd, glyph, label]) => <button key={cmd} type="button" title={label} onMouseDown={(e) => e.preventDefault()} onClick={() => runEditorCommand(cmd)} style={{ minWidth: 34, height: 34, border: "1px solid #dadce0", borderRadius: 5, background: "#fff", font: "600 14px Arial", cursor: "pointer" }}>{glyph}</button>)}
              <button type="button" title="Undo" onMouseDown={(e) => e.preventDefault()} onClick={() => runEditorCommand("undo")} style={ribbonButton}>↶</button>
              <button type="button" title="Redo" onMouseDown={(e) => e.preventDefault()} onClick={() => runEditorCommand("redo")} style={ribbonButton}>↷</button>
            </>}
            {ribbonTab === "Insert" && <>
              <button type="button" onClick={() => addSidebarBlock("text")} style={ribbonButton}>＋ Text paragraph</button>
              <button type="button" onClick={() => addSidebarBlock("heading")} style={ribbonButton}>Tt Heading</button>
              <button type="button" onClick={() => addSidebarBlock("table")} title="Insert an editable table; add or remove rows and columns after insertion" style={ribbonButton}>▦ Table</button>
              <button type="button" onClick={() => addSidebarBlock("callout")} style={ribbonButton}>▤ Callout</button>
              <button type="button" draggable title="Drag the horizontal line onto a page, or click to insert it on the selected page" onDragStart={(e) => { e.dataTransfer.setData("application/x-medstat-block", "divider"); e.dataTransfer.effectAllowed = "copy"; }} onClick={() => addSidebarBlock("divider")} style={{ ...ribbonButton, display: "inline-flex", alignItems: "center", gap: 7, cursor: "grab", border: "1px dashed #9aa0a6", background: "#fff" }}><span aria-hidden="true" style={{ display: "inline-flex", width: 29, height: 22, alignItems: "center", justifyContent: "center", border: "1px solid #c9cdd3", borderRadius: 4, color: "#3c4043", fontSize: 18, lineHeight: 1 }}>━</span> Horizontal line <span style={{ fontSize: 10, color: C.sub }}>↕ drag</span></button>
              <button type="button" onClick={() => addSlide()} title="Insert a new document page" style={ribbonButton}>▤ Page break</button>
              <button type="button" onClick={() => addSidebarBlock("question")} style={ribbonButton}>? Question</button>
              <button type="button" onClick={() => { targetSlideRef.current = activeSlideIndex; fileRef.current?.click(); }} style={ribbonButton}>▧ Picture / Media</button>
              <button type="button" onClick={() => runEditorCommand("createLink", window.prompt("Enter link URL") || "")} style={ribbonButton}>↗ Link</button>
            </>}
            {ribbonTab === "Layout" && <>
              <span style={{ fontSize: 12, color: "#5f6368" }}>Page size: A4</span><span style={{ fontSize: 12, color: "#5f6368" }}>Orientation: Portrait</span>
              <button type="button" onClick={() => document.querySelectorAll<HTMLElement>("[data-document-page]").forEach((el) => { el.style.padding = "60px 54px"; })} style={ribbonButton}>Narrow margins</button>
              <button type="button" onClick={() => document.querySelectorAll<HTMLElement>("[data-document-page]").forEach((el) => { el.style.padding = "76px 82px"; })} style={ribbonButton}>Normal margins</button>
            </>}
            {ribbonTab === "Review" && <>
              <button type="button" onClick={() => window.print()} style={ribbonButton}>Print / Save PDF</button>
              <span style={{ fontSize: 12, color: "#5f6368" }}>Review content before publishing. Questions and answer keys are managed below each page.</span>
            </>}
            {ribbonTab === "View" && <>
              <button type="button" onClick={() => document.querySelector("[data-document-page]")?.scrollIntoView({ behavior: "smooth" })} style={ribbonButton}>First page</button>
              <span style={{ fontSize: 12, color: "#5f6368" }}>A4 page view · {slides.length} page{slides.length === 1 ? "" : "s"}</span>
            </>}
          </div>
        </div>
        <div style={{ padding: "24px clamp(18px, 3vw, 42px) 96px" }}>
        <div style={{ ...TS.micro, color: C.sub, marginBottom: 6, maxWidth: 816, marginLeft: "auto", marginRight: "auto" }}>
          {assignmentId ? "Editing module" : "New module"}
        </div>
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", flexWrap: "wrap", gap: 8, marginBottom: 22 }}>
          <h1 style={{ ...TS.title, fontSize: 26, margin: 0, color: "#202124" }}>{title || "Untitled document"}</h1>
          <span style={{ ...TS.caption, color: C.sub }}>
            {slides.length} page{slides.length === 1 ? "" : "s"} · {questionCount} question{questionCount === 1 ? "" : "s"}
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
            {/* ------------------------------ Slides ------------------------------ */}
            <div style={{ ...TS.micro, color: C.sub, marginBottom: 8 }}>Pages</div>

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
                <div style={{ ...TS.headline, marginBottom: 6 }}>No pages yet</div>
                <div style={{ ...TS.body, color: C.sub, marginBottom: 18 }}>
                  Pages are numbered automatically. Write learning material and insert media or questions.
                </div>
                <div style={{ ...TS.caption, color: C.blue, fontWeight: 700 }}>
                  Use “Add page” in the left sidebar to begin.
                </div>
              </div>
            )}

            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              {slides.map((slide, si) => (
                <div
                  key={slide.id}
                  id={`assignment-slide-${si}`}
                  data-document-page="true"
                  onClick={() => setActiveSlideIndex(si)}
                  onDragOver={(e) => { if (e.dataTransfer.types.includes("application/x-medstat-block")) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; setDividerDragOver(si); } }}
                  onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDividerDragOver(null); }}
                  onDrop={(e) => { const kind = e.dataTransfer.getData("application/x-medstat-block"); if (kind === "divider") { e.preventDefault(); insertDividerAtEnd(si); setDividerDragOver(null); } }}
                  style={{ background: "#fff", outline: dividerDragOver === si ? "3px dashed #007AFF" : "none", outlineOffset: 4, border: `1px solid ${activeSlideIndex === si ? "#9bbce8" : "#d8dce3"}`, borderRadius: 4, boxShadow: activeSlideIndex === si ? "0 0 0 2px rgba(0,122,255,.10), 0 8px 28px rgba(0,0,0,.10)" : "0 4px 18px rgba(20,35,60,.08)", width: "min(100%, 794px)", minHeight: 1123, boxSizing: "border-box", padding: "76px clamp(28px, 7vw, 82px)", margin: "0 auto 28px", scrollMarginTop: 82 }}
                >
                  {/* Quiet page controls */}
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 5, marginBottom: 22, opacity: 0.62 }}>
                    {dividerDragOver === si && <span style={{ color: C.blue, fontSize: 11, fontWeight: 700, marginRight: "auto" }}>Drop to insert divider on this page</span>}
                    <span style={{ ...TS.caption, color: C.sub, marginRight: "auto" }}>Page {si + 1}</span>
                    <MiniIconBtn title="Move page up" onClick={() => moveSlide(si, -1)} disabled={si === 0}><IconArrowUp /></MiniIconBtn>
                    <MiniIconBtn title="Move page down" onClick={() => moveSlide(si, 1)} disabled={si === slides.length - 1}><IconArrowDown /></MiniIconBtn>
                    <MiniIconBtn title="Delete page" danger onClick={() => removeSlide(si)}><IconTrash /></MiniIconBtn>
                  </div>

                  <input
                    value={slide.title}
                    onChange={(e) => setSlide(si, (s) => ({ ...s, title: e.target.value }))}
                    placeholder={`Page ${si + 1} heading`}
                    aria-label={`Page ${si + 1} heading`}
                    style={{ ...inputStyle, marginBottom: 22, border: "none", borderBottom: "1px solid #e6e8eb", borderRadius: 0, background: "transparent", fontSize: 28, fontWeight: 700, padding: "8px 0", color: "#202124" }}
                    onFocus={(e) => focusBorder(true, e)}
                    onBlur={(e) => focusBorder(false, e)}
                  />

                  {/* Blocks */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 18, minHeight: 820 }}>
                    {slide.blocks.map((block) => {
                      if (block.type === "text") {
                        const lvl = block.level ?? "body";
                        const preset = HEADING_PRESETS[lvl];
                        return (
                          <div key={block.id} style={{ position: "relative", margin: "0 0 18px", padding: "2px 0" }}>
                            <div contentEditable={false} style={{ display: "flex", justifyContent: "flex-end", gap: 6, opacity: 0.45, marginBottom: 3 }}>
                              <span style={{ ...TS.micro, color: C.sub, marginRight: "auto" }}>{lvl === "body" ? "Paragraph" : `Heading ${lvl.slice(1)}`}</span>
                              <MiniIconBtn title="Remove text" danger onClick={() => removeBlock(si, block.id)}><IconTrash /></MiniIconBtn>
                            </div>
                            <RichTextField
                              value={block.text}
                              onChange={(html) => updateBlock(si, block.id, { text: html })}
                              onFocus={(el) => { lastRichEditorRef.current = el; }}
                              placeholder={lvl === "body" ? "Start writing your learning material…" : "Enter heading…"}
                              style={{
                                ...preset, margin: 0, padding: "8px 0", color: block.color || "#202124",
                                fontSize: block.fontSize || (lvl === "body" ? 16 : preset.fontSize),
                                fontWeight: block.bold ? 700 : preset.fontWeight,
                                fontStyle: block.italic ? "italic" : "normal", textAlign: block.align,
                                lineHeight: lvl === "body" ? 1.65 : 1.25,
                                fontFamily: '"Aptos", "Calibri", Arial, sans-serif',
                              }}
                            />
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
                          <div key={block.id} style={{ background: "#fff", border: "1px solid #e8ebf0", borderRadius: 6, padding: 14, margin: "0 -14px" }}>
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

                </div>
              ))}
            </div>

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
        </div>
        </main>
      </div>
    </div>
  );
}
