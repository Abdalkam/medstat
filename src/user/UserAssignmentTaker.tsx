// src/trainee/AssignmentTaker.tsx
// The trainee's view of a training module: every page is rendered as a document
// sheet with the design the trainer built — page orientation (portrait or
// landscape, module default with a per-page override), fonts, font sizes,
// colours, tables and callouts, including material pasted from Word or
// PowerPoint. Questions come in two scopes:
//   Slide question  — a checkpoint on its page. The trainee may dodge it
//                     (skip it and still submit the module).
//   Module question — cannot be dodged: the module cannot be submitted until
//                     every module question is answered. Completing it unlocks
//                     the next module (rule chosen by the trainer).
// Auto-marked questions are marked by the system; the trainee's result is read
// back from the submission (see TrainerSubmissions.tsx for the matcher).
import React, { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { supabase } from "../auth/supabase";

/* ===================== shared document core (part 1) ====================== */
/* This block is identical in src/trainer/AssignmentBuilder.tsx and
   src/trainee/AssignmentTaker.tsx. It owns the content types, page geometry,
   normalisation, the rich-HTML sanitizer and the read-only renderers, so the
   trainer's preview and the trainee's view can never drift apart. */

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

/* Base typography for document text that carries no formatting of its own
   (typed in the builder). Arial ships on Windows, macOS and iOS; Arimo is its
   metric-compatible web twin, so the line breaks the trainer sees are the ones
   the trainee gets, on any device. */
const DOC_FONT = 'Arial, "Arimo", Helvetica, sans-serif';
const DOC_TEXT_COLOR = "#202124";
const DOC_BODY_SIZE = 16;

/* ================================= types ================================== */

type Align = "left" | "center" | "right" | "justify";
type MediaKind = "image" | "video" | "audio" | "pdf" | "file";
type QuestionKind = "short" | "long" | "single" | "multi";
type TextLevel = "body" | "h1" | "h2" | "h3";
type CalloutVariant = "info" | "tip" | "warning" | "success";

/* How a text answer is compared with the accepted answers. */
type TextMatchMode = "exact" | "contains" | "keywords";

/* Page setup chosen by the trainer in the Layout tab. */
type PageOrientation = "portrait" | "landscape";
type PageMargin = "narrow" | "normal" | "wide";
type PageSize = "A4" | "Letter" | "A3";

/* Where a question belongs.
     "slide"  = a checkpoint on its page. The trainee may dodge it (skip it
               and still submit); unanswered, it simply earns no mark.
     "module" = a question for the whole module. It cannot be dodged: the
               module cannot be submitted until it is answered. */
type QuestionScope = "slide" | "module";

interface PageSetup {
  orientation: PageOrientation;
  margin: PageMargin;
  size: PageSize;
}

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
  /** Kept in step with `scope` for older pages that still read it:
      required === (scope === "module"). */
  required: boolean;
  /** Slide (may be dodged) or module (cannot be dodged). */
  scope: QuestionScope;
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

interface Slide {
  id: string;
  title: string;
  blocks: Block[];
  /* Per-page override of the module's page orientation. */
  orientation?: PageOrientation;
}

interface AssignmentContent {
  slides: Slide[];
  unlockNext?: "completed" | "any";
  /* Module-level page setup (Layout tab). */
  page?: PageSetup;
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

/* ------------------------------ page geometry ----------------------------- */

/* Page size in CSS pixels at 100% (96 dpi): A4 = 210 x 297 mm. */
const PAGE_SIZES: Record<PageSize, { width: number; height: number }> = {
  A4: { width: 794, height: 1123 },
  Letter: { width: 816, height: 1056 },
  A3: { width: 1123, height: 1587 },
};

/* Margin width at 100% page size. */
const PAGE_MARGIN_PX: Record<PageMargin, number> = { narrow: 48, normal: 76, wide: 113 };

const DEFAULT_PAGE: PageSetup = { orientation: "portrait", margin: "normal", size: "A4" };

function normalizePage(raw: any): PageSetup {
  return {
    orientation: raw?.orientation === "landscape" ? "landscape" : "portrait",
    margin: raw?.margin === "narrow" || raw?.margin === "wide" ? raw.margin : "normal",
    size: raw?.size === "Letter" || raw?.size === "A3" ? raw.size : "A4",
  };
}

/* The orientation a page is actually shown in: its own override, else the
   module default. */
function pageOrientation(page: PageSetup, slide?: Slide | null): PageOrientation {
  if (slide && (slide.orientation === "portrait" || slide.orientation === "landscape")) return slide.orientation;
  return page.orientation;
}

function pageSizeLabel(size: PageSize): string {
  return size === "Letter" ? "Letter" : size;
}

/* Same rule the CSS `@page` uses: landscape swaps the two sides. */
function pagePrintSize(size: PageSize, orientation: PageOrientation): string {
  const base = pageSizeLabel(size);
  return orientation === "landscape" ? `${base} landscape` : `${base} portrait`;
}

function pagePaddingCss(margin: PageMargin): string {
  const px = PAGE_MARGIN_PX[margin] ?? PAGE_MARGIN_PX.normal;
  /* Full width on wide screens, shrinking proportionally on narrow ones. */
  return `clamp(12px, ${(px / 12).toFixed(2)}vw, ${px}px)`;
}

/* The page "sheet". Width is capped at the paper width; the aspect ratio keeps
   the paper proportion, and content longer than one sheet simply flows on. */
function pageFrameStyle(page: PageSetup, slide?: Slide | null): React.CSSProperties {
  const base = PAGE_SIZES[page.size] ?? PAGE_SIZES.A4;
  const landscape = pageOrientation(page, slide) === "landscape";
  const width = landscape ? base.height : base.width;
  const height = landscape ? base.width : base.height;
  return {
    width: `min(100%, ${width}px)`,
    aspectRatio: `${width} / ${height}`,
    boxSizing: "border-box",
    padding: pagePaddingCss(page.margin),
    margin: "0 auto",
  };
}

/* ------------------------------- normalizing ------------------------------ */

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

/* Questions saved before slide/module scopes existed only had `required`:
   required meant "must answer" (a module question), optional meant skippable
   (a slide question). Fall back to that. */
function normalizeScope(raw: any): QuestionScope {
  if (raw?.scope === "slide" || raw?.scope === "module") return raw.scope;
  return raw?.required === false ? "slide" : "module";
}

function normalizeBlock(raw: any): Block | null {
  if (!raw || typeof raw !== "object") return null;
  if (raw.type === "text") {
    const out: TextBlock = {
      type: "text",
      id: typeof raw.id === "string" ? raw.id : uid(),
      text: typeof raw.text === "string" ? raw.text : "",
      align: raw.align === "center" || raw.align === "right" || raw.align === "justify" ? raw.align : "left",
      level: raw.level === "h1" || raw.level === "h2" || raw.level === "h3" ? raw.level : "body",
    };
    if (typeof raw.color === "string" && raw.color) out.color = raw.color;
    if (typeof raw.fontSize === "number" && raw.fontSize > 0) out.fontSize = raw.fontSize;
    out.bold = raw.bold === true;
    out.italic = raw.italic === true;
    return out;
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
    const scope = normalizeScope(raw);
    return {
      type: "question",
      id: typeof raw.id === "string" ? raw.id : uid(),
      prompt: typeof raw.prompt === "string" ? raw.prompt : "",
      kind,
      options: Array.isArray(raw.options) ? raw.options.map(String) : [],
      required: scope === "module",
      scope,
      // Sensible defaults: MCQ auto-marks; short/essay default to the trainer.
      autoMark: typeof raw.autoMark === "boolean" ? raw.autoMark : kind === "single" || kind === "multi",
      marks: typeof raw.marks === "number" && raw.marks > 0 ? raw.marks : 1,
      answer: normalizeAnswerKey(raw.answer),
    };
  }
  return null;
}

function parseContent(raw: any): AssignmentContent {
  const page = normalizePage(raw?.page);
  if (raw && Array.isArray(raw.slides)) {
    const slides: Slide[] = raw.slides.map((s: any, i: number) => {
      const out: Slide = {
        id: typeof s?.id === "string" ? s.id : uid(),
        title: typeof s?.title === "string" ? s.title : `Slide ${i + 1}`,
        blocks: Array.isArray(s?.blocks) ? (s.blocks.map(normalizeBlock).filter(Boolean) as Block[]) : [],
      };
      if (s?.orientation === "portrait" || s?.orientation === "landscape") out.orientation = s.orientation;
      return out;
    });
    return { slides, unlockNext: raw.unlockNext === "any" ? "any" : "completed", page };
  }
  return { slides: [], page };
}

/* True when the trainee cannot dodge this question. */
function isModuleQuestion(q: QuestionBlock): boolean {
  return q.scope === "module";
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

/* =================== rich document HTML (shared, part 2) =================== */
/* Word, PowerPoint and the Windows clipboard put formatting in three places:
   a <style> block of class rules (MsoNormal, Heading 1, table styles), `class`
   attributes on the elements, and inline CSS. Keeping all three is what
   preserves the original fonts, font sizes, colours and table designs. The
   stylesheet is rewritten so its rules only apply inside their own block, and
   scripts, embedded content and unsafe CSS values are discarded. The function
   is idempotent: sanitizing its output again returns the same markup, so the
   trainee page can re-run it on saved content and render exactly what the
   trainer saw. */

const DOC_TAGS = new Set([
  "p", "br", "div", "span", "strong", "b", "em", "i", "u", "s", "strike", "del", "ins",
  "sub", "sup", "small", "big", "mark", "abbr", "cite", "code", "pre", "q", "kbd", "samp", "var", "time",
  "dl", "dt", "dd", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li",
  "blockquote", "address", "center", "bdi", "bdo",
  "table", "caption", "colgroup", "col", "thead", "tbody", "tfoot", "tr", "th", "td",
  "hr", "a", "img",
]);

/* Active, embedded or structural content that must disappear entirely
   (not even its children survive). */
const DOC_DROP = new Set([
  "script", "style", "link", "meta", "base", "iframe", "object", "embed", "applet",
  "form", "input", "button", "textarea", "select", "option", "video", "audio", "source", "track",
  "canvas", "svg", "math", "noscript", "template", "frame", "frameset", "map", "area", "slot", "dialog",
]);

/* Presentation-only CSS properties kept from inline styles and stylesheets. */
const DOC_CSS_PROPS = new Set([
  "font", "font-family", "font-size", "font-weight", "font-style", "font-variant", "font-stretch",
  "font-kerning", "font-variant-caps", "font-variant-numeric", "font-feature-settings", "tab-size",
  "color", "background", "background-color", "background-image", "background-repeat", "background-position",
  "text-align", "text-align-last", "text-indent", "text-decoration", "text-decoration-line",
  "text-decoration-color", "text-decoration-style", "text-decoration-thickness",
  "text-underline-offset", "text-underline-position", "text-transform", "letter-spacing", "word-spacing",
  "line-height", "white-space", "vertical-align", "direction", "unicode-bidi", "text-shadow", "box-shadow",
  "margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
  "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
  "border", "border-top", "border-right", "border-bottom", "border-left",
  "border-color", "border-style", "border-width",
  "border-top-color", "border-right-color", "border-bottom-color", "border-left-color",
  "border-top-style", "border-right-style", "border-bottom-style", "border-left-style",
  "border-top-width", "border-right-width", "border-bottom-width", "border-left-width",
  "border-collapse", "border-spacing", "empty-cells", "caption-side", "table-layout",
  "border-radius", "border-top-left-radius", "border-top-right-radius",
  "border-bottom-left-radius", "border-bottom-right-radius",
  "width", "min-width", "max-width", "height", "min-height", "max-height", "aspect-ratio",
  "box-sizing", "object-fit", "object-position",
  "list-style", "list-style-type", "list-style-position",
  "page-break-before", "page-break-after", "page-break-inside", "break-before", "break-after", "break-inside",
  "orphans", "widows", "float", "clear", "display", "overflow-wrap", "word-break",
  "column-count", "column-width", "column-gap", "column-rule", "columns", "column-span", "column-fill",
]);

const UNSAFE_CSS_RE =
  /(url\s*\(|image-set\s*\(|image\s*\(|expression\s*\(|javascript\s*:|vbscript\s*:|behavior\s*:|-moz-binding|@import|@charset|element\s*\(|paint\s*\(|counter\s*\(|var\s*\()/i;

/* Office documents use the old Windows system colours in borders and text
   ("border:solid windowtext 1.0pt"). Browsers do not know them, so map them. */
const SYSTEM_COLORS: Record<string, string> = {
  windowtext: "#000000", window: "#ffffff", graytext: "#808080", greytext: "#808080",
  highlighttext: "#ffffff", highlight: "#3399ff", buttontext: "#000000", buttonface: "#d4d0c8",
  infotext: "#000000", infobackground: "#ffffe1", threedface: "#d4d0c8", threedhighlight: "#ffffff",
  threedshadow: "#808080", inactiveborder: "#d4d0c8", activeborder: "#000000", captiontext: "#000000",
  menutext: "#000000",
};
const SYSTEM_COLOR_RE = new RegExp(`\\b(${Object.keys(SYSTEM_COLORS).join("|")})\\b`, "gi");

/* Open-source, metric-compatible stand-ins for the Microsoft fonts that do not
   ship on phones or Linux. They are appended to font stacks, so text keeps its
   line breaks whether or not the original font is installed. */
const FONT_FALLBACKS: Record<string, string> = {
  calibri: "Carlito",
  cambria: "Caladea",
  arial: "Arimo",
  helvetica: "Arimo",
  "times new roman": "Tinos",
  "courier new": "Cousine",
  georgia: "Gelasio",
};

/* Set to "" to stop loading the stand-in fonts (the stacks still fall back to
   the browser's generic font). Browsers fetch a font file only when text on
   the page actually uses it. */
const WEBFONT_CSS_URL =
  "https://fonts.googleapis.com/css2?family=Arimo:ital,wght@0,400;0,700;1,400;1,700&family=Carlito:ital,wght@0,400;0,700;1,400;1,700&family=Caladea:ital,wght@0,400;0,700;1,400;1,700&family=Tinos:ital,wght@0,400;0,700;1,400;1,700&family=Cousine:ital,wght@0,400;0,700;1,400;1,700&family=Gelasio:ital,wght@0,400;0,700;1,400;1,700&display=swap";

function ensureWebFonts(): void {
  if (!WEBFONT_CSS_URL || typeof document === "undefined") return;
  if (document.getElementById("doc-web-fonts")) return;
  const link = document.createElement("link");
  link.id = "doc-web-fonts";
  link.rel = "stylesheet";
  link.href = WEBFONT_CSS_URL;
  document.head.appendChild(link);
}

/* Split on a separator that is not inside brackets or quotes. */
function splitTopLevel(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(" || ch === "[") {
      depth++;
    } else if (ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
    } else if (ch === sep && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

function mapSystemColors(value: string): string {
  return value.replace(SYSTEM_COLOR_RE, (m) => SYSTEM_COLORS[m.toLowerCase()] ?? "#000000");
}

function expandFontFamily(value: string): string {
  const parts = splitTopLevel(value, ",").map((p) => p.trim()).filter(Boolean);
  const names = parts.map((p) => p.replace(/^["']+|["']+$/g, "").trim().toLowerCase());
  const out: string[] = [];
  parts.forEach((part, i) => {
    out.push(part);
    const twin = names[i] ? FONT_FALLBACKS[names[i]] : undefined;
    if (twin && !names.includes(twin.toLowerCase())) out.push(twin);
  });
  return out.join(",");
}

function safeCssValue(prop: string, raw: string): string | null {
  const value = raw.trim();
  if (!value || value.length > 400 || UNSAFE_CSS_RE.test(value) || /[{}<>\\]/.test(value)) return null;
  if (prop === "font-family") {
    const expanded = expandFontFamily(value);
    return /^[\w\s,'" -]{1,240}$/.test(expanded) ? expanded : null;
  }
  return mapSystemColors(value);
}

/* Keep only safe, presentational declarations of a `style` text. Declarations
   whose property matches `skip` are dropped as well. */
function filterDeclarationList(text: string, skip?: RegExp): string[] {
  const out: string[] = [];
  for (const part of splitTopLevel(text, ";")) {
    const i = part.indexOf(":");
    if (i < 0) continue;
    const prop = part.slice(0, i).trim().toLowerCase();
    if (!prop || !DOC_CSS_PROPS.has(prop)) continue;
    if (skip && skip.test(prop)) continue;
    const value = safeCssValue(prop, part.slice(i + 1));
    if (value) out.push(`${prop}:${value}`);
  }
  return out;
}

function filterDeclarations(text: string, skip?: RegExp): string {
  return filterDeclarationList(text, skip).join(";");
}

/* Inline style text of an element that PowerPoint positioned absolutely
   (position/left/top). The positions are dropped and the content flows, so
   such a box loses its fixed height too: otherwise flowing text leaves the
   slide's empty gaps behind. */
function flowStyle(rawStyle: string): RegExp | undefined {
  return /(?:^|;)\s*position\s*:/i.test(rawStyle) ? /^height$/ : undefined;
}

/* ------------------------------ stylesheet ------------------------------- */

const SCOPE_RE = /^ds-[a-z0-9]{6,12}$/;
const SELECTOR_RE = /^[-\w\s.#:*>+~()[\]="'%|]+$/;

function newScopeId(): string {
  let s = "ds-";
  for (let i = 0; i < 8; i++) s += Math.floor(Math.random() * 36).toString(36);
  return s;
}

/* Word list paragraphs carry their marker as a span ("mso-list:Ignore") whose
   definition the stylesheet's dropped @list rules hold: "mso-list:l0 level1"
   on the paragraph, and "@list l0:level1 { mso-number-format:bullet }". */
const MSO_LIST_RE = /mso-list\s*:\s*([\w-]+)\s+level\s*(\d+)/i;
const MSO_IGNORE_RE = /mso-list\s*:\s*ignore/i;
const LIST_BULLETS = ["\u2022", "\u25E6", "\u25AA"];

function collectWordListTypes(parsed: Document): Map<string, "ul" | "ol"> {
  const types = new Map<string, "ul" | "ol">();
  for (const style of Array.from(parsed.querySelectorAll("style"))) {
    const css = (style.textContent ?? "").replace(/\/\*[\s\S]*?\*\//g, " ");
    const re = /@list\s+([\w-]+):level(\d+)\s*\{([^}]*)\}/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(css))) {
      const bullet = /mso-number-format\s*:\s*(?:bullet|none)\b/i.test(m[3]);
      types.set(`${m[1].toLowerCase()}:${m[2]}`, bullet ? "ul" : "ol");
    }
  }
  return types;
}

/* The replacement marker for a "mso-list:Ignore" span, or null to keep its
   own text (a literal number). */
function wordListMarker(el: HTMLElement, listTypes: Map<string, "ul" | "ol">): string | null {
  const parent = el.parentElement;
  const pm = parent ? MSO_LIST_RE.exec(parent.getAttribute("style") ?? "") : null;
  const level = pm ? Math.max(1, Number(pm[2]) || 1) : 1;
  const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
  const declared = pm ? listTypes.get(`${pm[1].toLowerCase()}:${level}`) : undefined;
  /* Wingdings / Symbol bullets are private-use glyphs: unprintable without the font. */
  const unprintable = /[\uE000-\uF8FF]/.test(text);
  const numbered = declared ? declared === "ol" : /^(?:\d{1,4}|[IVXLC]{1,7}|[a-zA-Z]{1,3})[.)]$/.test(text);
  if (numbered && !unprintable) return null;
  /* Arial first, with the stand-in for devices without it. A literal
     non-breaking space, as a re-sanitizing pass would serialise it. */
  return `<span style="font-family:${expandFontFamily("Arial,Helvetica,sans-serif")}">${LIST_BULLETS[Math.min(level, LIST_BULLETS.length) - 1]}\u00a0\u00a0\u00a0\u00a0</span>`;
}

/* Index just past the "}" that closes the block opened at `open`. */
function skipBlock(css: string, open: number): number {
  let depth = 1;
  let i = open + 1;
  while (i < css.length && depth > 0) {
    const ch = css[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    i++;
  }
  return i;
}

/* Prefix every selector with the block's scope class. */
function scopeSelectorList(list: string, scope: string): string | null {
  const scoped: string[] = [];
  for (const raw of splitTopLevel(list, ",")) {
    const sel = raw.trim().replace(/\s+/g, " ");
    if (!sel) continue;
    if (sel === `.${scope}` || sel.startsWith(`.${scope} `)) {
      scoped.push(sel);
      continue;
    }
    if (!SELECTOR_RE.test(sel) || sel.includes("@")) continue;
    const withoutRoot = sel.replace(/^(?:html\s+)?body(?![\w-])/i, "").trim();
    scoped.push(withoutRoot ? `.${scope} ${withoutRoot}` : `.${scope}`);
  }
  return scoped.length ? scoped.join(",") : null;
}

/* Word's style block: drop at-rules (@page, @font-face, @import), keep only the
   safe declarations and scope every rule to one document block. */
function scopeCss(css: string, scope: string): string {
  const src = (css || "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/<!--|-->/g, " ")
    .replace(/<\/?style/gi, " ");
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "@") {
      // Statement (@import x;) or block (@page x { ... }): both are dropped.
      const semi = src.indexOf(";", i);
      const brace = src.indexOf("{", i);
      if (brace === -1 || (semi !== -1 && semi < brace)) i = semi === -1 ? src.length : semi + 1;
      else i = skipBlock(src, brace);
      continue;
    }
    const open = src.indexOf("{", i);
    if (open === -1) break;
    const close = skipBlock(src, open);
    const selectors = scopeSelectorList(src.slice(i, open), scope);
    const body = filterDeclarations(src.slice(open + 1, close - 1));
    if (selectors && body) out += `${selectors}{${body}}`;
    i = close;
  }
  return out;
}

/* -------------------------------- elements -------------------------------- */

const CLASS_RE = /^[-\w\s]{1,300}$/;
/* Elements without content, besides <img> (which has its own branch). */
const VOID_TAGS = new Set(["br", "hr", "wbr"]);
const escapeText = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttr = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/* Attributes that are still honoured by browsers and carry layout: table
   geometry, list numbering type, alignment. */
const LEGACY_ATTRS: Record<string, Record<string, RegExp>> = {
  table: { width: /^\d{1,5}%?$/, border: /^\d{1,3}$/, cellpadding: /^\d{1,3}$/, cellspacing: /^\d{1,3}$/, align: /^(left|center|right)$/ },
  tr: { valign: /^(top|middle|bottom|baseline)$/, align: /^(left|center|right|justify)$/ },
  th: { width: /^\d{1,5}%?$/, align: /^(left|center|right|justify)$/ },
  td: { width: /^\d{1,5}%?$/, align: /^(left|center|right|justify)$/ },
  col: { width: /^\d{1,5}%?$/, span: /^\d{1,3}$/ },
  colgroup: { width: /^\d{1,5}%?$/, span: /^\d{1,3}$/ },
  ol: { start: /^-?\d{1,6}$/, type: /^(1|a|A|i|I)$/ },
  ul: { type: /^(disc|circle|square)$/ },
  hr: { size: /^\d{1,3}$/, width: /^\d{1,5}%?$/, align: /^(left|center|right)$/ },
  p: { align: /^(left|center|right|justify)$/ },
  div: { align: /^(left|center|right|justify)$/ },
  h1: { align: /^(left|center|right|justify)$/ },
  h2: { align: /^(left|center|right|justify)$/ },
  h3: { align: /^(left|center|right|justify)$/ },
  h4: { align: /^(left|center|right|justify)$/ },
  h5: { align: /^(left|center|right|justify)$/ },
  h6: { align: /^(left|center|right|justify)$/ },
  caption: { align: /^(left|center|right)$/ },
  img: { align: /^(left|right|top|middle|bottom)$/ },
};

const LEGACY_FONT_SIZES: Record<number, number> = { 1: 10, 2: 13, 3: 16, 4: 18, 5: 24, 6: 32, 7: 48 };

const DIMENSION_RE = /^(0|auto|\d+(?:\.\d+)?(px|pt|pc|in|cm|mm|%))$/i;
const DIM_FACTOR: Record<string, number> = { px: 1, pt: 96 / 72, pc: 16, in: 96, cm: 37.795, mm: 3.7795 };

/* Round a CSS length to whole CSS pixels; null for percentages or "auto". */
function toPixels(value: string): number | null {
  const m = DIMENSION_RE.exec(value.trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (m[2] === "%") return null;
  if (m[1] === "0") return 0;
  return Math.max(1, Math.round(n * (DIM_FACTOR[m[2].toLowerCase()] ?? 1)));
}

/* Image size comes from width/height attributes (so `max-width:100%;
   height:auto` scales it in proportion) rather than from inline CSS. */
function imageDimensions(el: HTMLElement, styleText: string): { width?: number; height?: number; percentWidth?: string } {
  const parts = new Map<string, string>();
  for (const part of splitTopLevel(styleText, ";")) {
    const i = part.indexOf(":");
    if (i > 0) parts.set(part.slice(0, i).trim().toLowerCase(), part.slice(i + 1).trim());
  }
  const width = (parts.get("width") ?? el.getAttribute("width") ?? "").trim();
  const height = (parts.get("height") ?? el.getAttribute("height") ?? "").trim();
  const out: { width?: number; height?: number; percentWidth?: string } = {};
  if (/%$/.test(width)) out.percentWidth = width;
  else if (/^\d{1,5}$/.test(width)) out.width = Number(width);
  else if (toPixels(width) != null) out.width = toPixels(width) ?? undefined;
  if (/^\d{1,5}$/.test(height)) out.height = Number(height);
  else if (toPixels(height) != null) out.height = toPixels(height) ?? undefined;
  return out;
}

function isHtmlLike(value: string): boolean {
  return /<\/?[a-z][\w:-]*(?:\s[^>]*)?>/i.test(value);
}

function sanitizeDocumentHtml(input: string): string {
  if (!input) return "";
  if (typeof DOMParser === "undefined") return escapeText(input.replace(/<[^>]*>/g, ""));
  const parsed = new DOMParser().parseFromString(input, "text/html");

  /* Stylesheets: each keeps (or receives) its own scope id. */
  const scopes: string[] = [];
  const styleOut: string[] = [];
  let freshScope: string | null = null;
  for (const el of Array.from(parsed.querySelectorAll("style"))) {
    const declared = el.getAttribute("data-scope") ?? "";
    const scope = SCOPE_RE.test(declared) ? declared : newScopeId();
    const css = scopeCss(el.textContent ?? "", scope);
    if (!css) continue;
    if (!scopes.includes(scope)) scopes.push(scope);
    if (!SCOPE_RE.test(declared) && !freshScope) freshScope = scope;
    styleOut.push(`<style data-scope="${scope}">${css}</style>`);
  }
  const listTypes = collectWordListTypes(parsed);

  const clean = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return escapeText(node.textContent ?? "");
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();
    if (DOC_DROP.has(tag)) return "";
    const rawStyle = el.getAttribute("style") ?? "";
    const skip = flowStyle(rawStyle);

    /* Word's list marker: a bullet often comes from the Wingdings or Symbol
       fonts (a private-use glyph that shows as an empty box without them), so
       a bullet becomes a plain one; a number is literal text and stays. */
    if (tag === "span" && MSO_IGNORE_RE.test(rawStyle)) {
      const marker = wordListMarker(el, listTypes);
      if (marker) return marker;
    }
    const children = Array.from(el.childNodes).map(clean).join("");

    if (tag === "font") {
      const legacy: string[] = [];
      const face = el.getAttribute("face");
      if (face && /^[\w\s,'"-]{1,100}$/.test(face)) legacy.push(`font-family:${expandFontFamily(face)}`);
      const color = el.getAttribute("color");
      if (color && /^(#[0-9a-f]{3,8}|[a-z]+)$/i.test(color)) legacy.push(`color:${mapSystemColors(color)}`);
      const size = el.getAttribute("size");
      if (size && LEGACY_FONT_SIZES[Number(size)]) legacy.push(`font-size:${LEGACY_FONT_SIZES[Number(size)]}px`);
      const style = [...legacy, filterDeclarations(rawStyle, skip)].filter(Boolean).join(";");
      return `<span${style ? ` style="${escapeAttr(style)}"` : ""}>${children}</span>`;
    }

    if (!DOC_TAGS.has(tag)) return children;

    const attrs: string[] = [];
    const className = (el.getAttribute("class") || "").trim();
    if (className && CLASS_RE.test(className)) attrs.push(`class="${escapeAttr(className)}"`);

    if (tag === "a") {
      const href = el.getAttribute("href") ?? "";
      if (/^(https?:|mailto:|tel:)/i.test(href)) {
        attrs.push(`href="${escapeAttr(href)}"`, 'target="_blank"', 'rel="noopener noreferrer"');
      }
    }

    if (tag === "img") {
      const src = el.getAttribute("src") || "";
      // Never SVG, scripts, local files or blob URLs — only public http(s) and raster data URLs.
      if (!/^(https?:\/\/|data:image\/(png|jpeg|gif|webp);base64,)/i.test(src)) return "";
      attrs.push(`src="${escapeAttr(src)}"`);
      const alt = el.getAttribute("alt");
      if (alt) attrs.push(`alt="${escapeAttr(alt.slice(0, 500))}"`);
      const dims = imageDimensions(el, rawStyle);
      if (dims.width != null) attrs.push(`width="${dims.width}"`);
      if (dims.height != null) attrs.push(`height="${dims.height}"`);
      // Everything else on the image (borders, floats) is kept; only the size
      // moves to the attributes above.
      const imageStyles = filterDeclarationList(rawStyle).filter((d) => !/^(width|height|max-width|max-height):/.test(d));
      if (dims.percentWidth) imageStyles.unshift(`width:${dims.percentWidth}`);
      if (imageStyles.length) attrs.push(`style="${escapeAttr(imageStyles.join(";"))}"`);
      const align = el.getAttribute("align");
      if (align && LEGACY_ATTRS.img.align.test(align)) attrs.push(`align="${align}"`);
      return `<img${attrs.length ? " " + attrs.join(" ") : ""}/>`;
    }

    if (tag === "td" || tag === "th") {
      for (const name of ["colspan", "rowspan"]) {
        const n = Number(el.getAttribute(name));
        if (Number.isInteger(n) && n >= 1 && n <= 1000) attrs.push(`${name}="${n}"`);
      }
      if (tag === "th" && /^(row|col|rowgroup|colgroup)$/i.test(el.getAttribute("scope") || "")) {
        attrs.push(`scope="${el.getAttribute("scope")!.toLowerCase()}"`);
      }
    }
    if (tag === "hr" && el.hasAttribute("noshade")) attrs.push('noshade=""');

    for (const [name, re] of Object.entries(LEGACY_ATTRS[tag] ?? {})) {
      const value = el.getAttribute(name);
      if (value && re.test(value)) attrs.push(`${name}="${escapeAttr(value)}"`);
    }
    for (const [name, re] of Object.entries({ lang: /^[\w-]{1,35}$/, dir: /^(ltr|rtl|auto)$/ })) {
      const value = el.getAttribute(name);
      if (value && re.test(value)) attrs.push(`${name}="${escapeAttr(value)}"`);
    }
    const title = el.getAttribute("title");
    if (title) attrs.push(`title="${escapeAttr(title.slice(0, 300))}"`);

    const styleText = filterDeclarations(rawStyle, skip);
    if (styleText) attrs.push(`style="${escapeAttr(styleText)}"`);
    /* Void elements are written self-closing: "<br></br>" parses as two line
       breaks, and would double with every sanitizing pass. */
    if (VOID_TAGS.has(tag)) return `<${tag}${attrs.length ? " " + attrs.join(" ") : ""}/>`;
    return `<${tag}${attrs.length ? " " + attrs.join(" ") : ""}>${children}</${tag}>`;
  };

  /* Legacy <body text=… bgcolor=…> carries Word's default text and page colours. */
  const bodyLegacy: string[] = [];
  for (const [attr, prop] of [["text", "color"], ["bgcolor", "background-color"]] as const) {
    const value = parsed.body.getAttribute(attr);
    if (value && /^(#[0-9a-f]{3,8}|[a-z]+)$/i.test(value)) bodyLegacy.push(`${prop}:${mapSystemColors(value)}`);
  }
  const bodyStyle = [...bodyLegacy, filterDeclarations(parsed.body.getAttribute("style") ?? "")]
    .filter(Boolean)
    .join(";");
  const isWrapper = (node: Node): boolean =>
    node.nodeType === Node.ELEMENT_NODE &&
    (node as HTMLElement).tagName === "DIV" &&
    scopes.includes(((node as HTMLElement).getAttribute("class") || "").trim());

  const items = Array.from(parsed.body.childNodes)
    .map((node) => ({ html: clean(node), scoped: isWrapper(node) }))
    .filter((it) => it.html);

  if (!scopes.length || !items.some((it) => !it.scoped)) {
    return styleOut.join("") + items.map((it) => it.html).join("");
  }

  /* Loose (unscoped) nodes belong to the newest stylesheet: wrap each run of
     them so its rules apply, while earlier wrappers pass through untouched. */
  const wrapScope = freshScope ?? scopes[0];
  const wrapStyle = freshScope && bodyStyle ? ` style="${escapeAttr(bodyStyle)}"` : "";
  let out = styleOut.join("");
  let buffer: string[] = [];
  const flush = () => {
    if (!buffer.length) return;
    out += `<div class="${wrapScope}"${wrapStyle}>${buffer.join("")}</div>`;
    buffer = [];
  };
  for (const it of items) {
    if (it.scoped) {
      flush();
      out += it.html;
    } else {
      buffer.push(it.html);
    }
  }
  flush();
  return out;
}

/* ================ rich document rendering (shared, part 3) ================ */

/* Base rules for document content, identical in the builder and on the trainee
   page. They are deliberately weak: Word's scoped rules and inline styles
   override them, they only fill the gaps for plain typed text. */
const DOC_CSS = `
.doc-rich { overflow-wrap: anywhere; overflow-x: auto; }
.doc-rich p { margin: 0 0 12px; }
.doc-rich h1, .doc-rich h2, .doc-rich h3, .doc-rich h4, .doc-rich h5, .doc-rich h6 { margin: 0 0 12px; }
.doc-rich ul, .doc-rich ol { margin: 0 0 12px; padding-left: 28px; }
.doc-rich li { margin: 0; }
.doc-rich blockquote { border-left: 3px solid #c5d5f5; margin: 12px 0; padding: 4px 16px; color: #5f6368; }
.doc-rich img { max-width: 100%; height: auto; }
.doc-rich table { max-width: 100%; }
/* On a phone a wide pasted table keeps its column widths and scrolls sideways
   inside its text block instead of squeezing the words until they break
   mid-word. A table that fits is not affected. */
@media (max-width: 640px) {
  .doc-rich table { min-width: max-content; -webkit-overflow-scrolling: touch; }
}
/* Boxes pasted with a fixed width (a PowerPoint slide is 720px wide) must
   still fit a narrow page. */
.doc-rich div { max-width: 100%; box-sizing: border-box; }
.doc-rich a { overflow-wrap: anywhere; }
`;

/* Heading presets of a text block, on top of the trainer's colour/size
   overrides. Mirrored by the trainee page (same function), so the builder
   preview is what the trainee sees. */
const HEADING_PRESETS: Record<TextLevel, React.CSSProperties> = {
  body: { fontSize: DOC_BODY_SIZE, lineHeight: 1.65 },
  h1: {
    fontSize: 22,
    lineHeight: 1.25,
    fontWeight: 700,
    color: "#1a5276",
    borderBottom: "1px solid #7fb3d5",
    paddingBottom: 8,
    marginBottom: 14,
  },
  h2: { fontSize: 17, lineHeight: 1.3, fontWeight: 700, color: "#1a2a3a" },
  h3: {
    fontSize: 14,
    lineHeight: 1.3,
    fontWeight: 700,
    color: "#2e6da4",
    textTransform: "uppercase",
    letterSpacing: 0.6,
  },
};

function blockLevel(block: TextBlock): TextLevel {
  return block.level === "h1" || block.level === "h2" || block.level === "h3" ? block.level : "body";
}

function textBlockStyle(block: TextBlock): React.CSSProperties {
  const preset = HEADING_PRESETS[blockLevel(block)];
  return {
    margin: 0,
    padding: "8px 0",
    boxSizing: "border-box",
    fontFamily: DOC_FONT,
    lineHeight: 1.65,
    textAlign: block.align,
    overflowWrap: "anywhere",
    whiteSpace: "normal",
    ...preset,
    color: block.color || preset.color || DOC_TEXT_COLOR,
    fontSize: block.fontSize || preset.fontSize || DOC_BODY_SIZE,
    fontWeight: block.bold ? 700 : preset.fontWeight || 400,
    fontStyle: block.italic ? "italic" : "normal",
  };
}

const CALLOUT_PRESETS = {
  info: { bg: "#eaf1f8", border: "#4a90c4", title: "#1a5276" },
  tip: { bg: "#eaf6ec", border: "#34a853", title: "#1a6b3a" },
  warning: { bg: "#fdf3e3", border: "#e8a33d", title: "#8a5a00" },
  success: { bg: "#e8f5ec", border: "#34c759", title: "#1e6b3a" },
} as const;

/* ------------------------------ plain text -------------------------------- */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/* Legacy inline markup from the builder's toolbar: **bold**  *italic*
   __underline__  `code`. Line breaks become <br/>. */
function inlineMarkdownToHtml(value: string): string {
  let html = escapeHtml(value);
  html = html.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/__(.+?)__/g, "<u>$1</u>");
  html = html.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
  return html.replace(/\r?\n/g, "<br/>");
}

const LIST_LINE_RE = /^\s*(?:\d{1,3}[.)]|[-*•])\s+/;
const HEADING_LINE_RE = /^(#{1,6})\s+/;

/* Does plain text use Markdown headings or list markers at line starts?
   Older modules may hold plain text exported that way; it gets structured
   paragraphs. Typed text (the common case) keeps its line breaks as typed. */
function looksStructured(text: string): boolean {
  return /(^|\n)\s*(#{1,6}\s|\d{1,3}[.)]\s|[-*•]\s)/.test(text);
}

/* Convert Markdown-like plain text into semantic document HTML. */
function plainDocumentToHtml(source: string): string {
  const lines = source.replace(/\r\n?/g, "\n").replace(/[\t ]+$/gm, "").split("\n");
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
    // Items are collected raw and escaped here, with the legacy inline
    // markup (**bold**, *italic*) honoured as it is in paragraphs.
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
    const atx = raw.match(HEADING_LINE_RE);
    if (atx) {
      flushParagraph();
      flushList();
      const level = Math.min(6, atx[1].length);
      output.push(`<h${level}>${inlineMarkdownToHtml(raw.slice(atx[1].length + 1))}</h${level}>`);
      continue;
    }

    // Numbered objectives often arrive as "**1. &#x20;** text" (the number in
    // bold). Only a line that opens with ** closes the bold after the number;
    // "2. **Compute** EF" bolds its own text.
    const numbered = raw.match(/^\s*(\*\*)?\s*(\d{1,3})[.)]\s*(.*)$/);
    if (numbered) {
      let text = numbered[3];
      if (numbered[1]) text = text.replace(/^(?:(?:&#x20;|&#160;|&nbsp;|\s)+)?\*\*\s*/, "");
      flushParagraph();
      listItems.push(text.replace(/\s+/g, " ").trim());
      continue;
    }

    const bullet = raw.match(/^[-*•]\s+(.+)$/);
    if (bullet) {
      flushParagraph();
      // Keep ordered and unordered lists separate and semantically correct.
      if (listItems.length && listItems[0].startsWith("__UL__")) {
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

/* Plain text copied from a PDF viewer arrives as one visual line per line
   (hard-wrapped), usually without blank lines between paragraphs. Rejoin the
   wrapped lines of a paragraph: a line is a continuation when the line before
   it runs most of the text width and it does not start a list item. Columnar
   text (tabs or runs of spaces) keeps its spacing. */
function plainTextToHtml(source: string): string {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const widths = lines.map((l) => l.trim().length).filter((n) => n > 0).sort((a, b) => a - b);
  const fullWidth = widths.length ? Math.min(120, Math.max(40, widths[Math.floor(widths.length * 0.9)])) : 80;
  const columnar = (s: string) => /\t| {2,}\S/.test(s);

  const output: string[] = [];
  let para: string[] = [];
  let last = "";
  const flush = () => {
    if (para.length) output.push(`<p>${escapeHtml(para.join(" "))}</p>`);
    para = [];
    last = "";
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/g, "");
    if (!line.trim()) {
      flush();
      continue;
    }
    if (columnar(line)) {
      flush();
      output.push(`<p style="white-space:pre-wrap">${escapeHtml(line.trim())}</p>`);
      continue;
    }
    if (!para.length || LIST_LINE_RE.test(line) || last.length < fullWidth * 0.55) {
      // A new paragraph: nothing before it, a list item, or a short last line.
      flush();
      para = [line.trim()];
      last = line;
      continue;
    }
    // Continuation of the wrapped paragraph. A line ending in a hyphen is
    // usually a compound broken at its own hyphen (potassium-sparing,
    // beta-blocker), so the two parts are joined through the hyphen, without
    // a space.
    const trimmed = line.trim();
    if (/[A-Za-z]-$/.test(last) && /^[a-z]/.test(trimmed)) {
      para[para.length - 1] = `${para[para.length - 1]}${trimmed}`;
    } else {
      para.push(trimmed);
    }
    last = line;
  }
  flush();
  return output.join("");
}

/* ------------------------------- rendering -------------------------------- */

/* Sanitizing is deterministic and idempotent, so a stored block can be
   cleaned once: the trainee page re-renders on every keystroke of an answer,
   and re-parsing every block each time would waste time on long modules. */
const sanitizeCache = new Map<string, string>();
const SANITIZE_CACHE_MAX = 200;
function memoSanitize(text: string): string {
  const hit = sanitizeCache.get(text);
  if (hit !== undefined) return hit;
  const clean = sanitizeDocumentHtml(text);
  if (text.length <= 100000) {
    if (sanitizeCache.size >= SANITIZE_CACHE_MAX) {
      const oldest = sanitizeCache.keys().next().value;
      if (oldest !== undefined) sanitizeCache.delete(oldest);
    }
    sanitizeCache.set(text, clean);
  }
  return clean;
}

function renderFormatted(text: string): React.ReactNode {
  if (!text) return null;
  let html: string;
  if (isHtmlLike(text)) html = memoSanitize(text);
  else if (looksStructured(text)) html = memoSanitize(plainDocumentToHtml(text));
  else html = memoSanitize(inlineMarkdownToHtml(text));
  return <div className="doc-rich" dangerouslySetInnerHTML={{ __html: html }} />;
}

/* The editor's initial markup for a stored value: rich HTML as it is (and
   cleaned), legacy markup text converted once. */
function toEditorHtml(value: string): string {
  if (!value) return "";
  if (isHtmlLike(value)) return memoSanitize(value);
  return memoSanitize(inlineMarkdownToHtml(value));
}

function CalloutView({ block }: { block: CalloutBlock }) {
  const p = CALLOUT_PRESETS[block.variant];
  return (
    <div style={{ background: p.bg, border: `1px solid ${p.border}`, borderRadius: 6, padding: "13px 16px", textAlign: block.align }}>
      {block.title && (
        <div style={{ fontSize: 13, fontWeight: 700, color: p.title, textTransform: "uppercase", letterSpacing: 0.6, marginBottom: 7 }}>
          {block.title}
        </div>
      )}
      <div style={{ fontSize: 14, lineHeight: 1.6, color: "#1a2a3a" }}>{renderFormatted(block.body)}</div>
    </div>
  );
}

function TableView({ block }: { block: TableBlock }) {
  const rows = block.rows.filter((r) => r.some((c) => c.trim()));
  const hasHeader = block.headers.some((h) => h.trim());
  const cols = Math.max(1, ...rows.map((r) => r.length), ...(hasHeader ? [block.headers.length] : [0]));
  const cell = (text: string, header: boolean, row: number): React.CSSProperties => ({
    padding: "7px 8px",
    textAlign: block.align,
    fontWeight: header ? 700 : 400,
    color: DOC_TEXT_COLOR,
    border: `1px solid ${header ? "#c9cdd3" : "#d6d9de"}`,
    background: header ? "#f1f3f4" : block.striped && row % 2 === 1 ? "#f8f9fa" : "#fff",
  });
  const at = (list: string[], i: number) => list[i] ?? "";
  return (
    <div style={{ overflowX: "auto" }}>
      <table style={{ width: "100%", minWidth: Math.max(340, cols * 120), borderCollapse: "collapse", tableLayout: "auto", fontSize: 13, fontFamily: DOC_FONT }}>
        {hasHeader && (
          <thead>
            <tr>
              {Array.from({ length: cols }).map((_, i) => (
                <th key={i} style={cell(at(block.headers, i), true, 0)}>
                  {at(block.headers, i)}
                </th>
              ))}
            </tr>
          </thead>
        )}
        <tbody>
          {rows.map((row, ri) => (
            <tr key={ri}>
              {Array.from({ length: cols }).map((_, ci) => (
                <td key={ci} style={cell(at(row, ci), false, ri)}>
                  {at(row, ci)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DividerView() {
  return <div style={{ height: 1, background: "#C7C7CC", margin: "18px 0", flexShrink: 0 }} />;
}

const IconFile = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7z" />
    <path d="M14 2v5h5" />
  </svg>
);

function MediaView({ block }: { block: MediaBlock }) {
  const url = mediaUrl(block.path);
  /* width: 100% plus a border: the border has to sit inside the page. */
  const fill = { width: "100%", boxSizing: "border-box" as const, display: "block" as const };

  if (block.kind === "image") {
    return <img src={url} alt={block.name} style={{ ...fill, borderRadius: 14, border: `1px solid ${C.sep}` }} />;
  }
  if (block.kind === "video") {
    return <video src={url} controls playsInline preload="metadata" style={{ ...fill, borderRadius: 14, background: "#000" }} />;
  }
  if (block.kind === "audio") {
    return (
      <div style={{ background: C.bg, border: `1px solid ${C.sep}`, borderRadius: 14, padding: "12px 14px" }}>
        <audio src={url} controls preload="metadata" style={{ width: "100%", display: "block" }} />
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
        title={block.name || "PDF"}
        loading="lazy"
        style={{
          ...fill,
          height: "calc(100vh - 64px)",
          borderRadius: 14,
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

type AnswerValue = string | string[];
type AnswerMap = Record<string, AnswerValue>;

/* ================================ helpers ================================= */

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

/* ================================= icons ================================== */

const IconChevronLeft = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M15 18l-6-6 6-6" />
  </svg>
);

/* size is the drawn width in px; the defaults are the ones the option rows
   and the mark pills use, the completed view asks for a larger one. */
const IconCheck = ({ size = 18 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M20 6L9 17l-5-5" />
  </svg>
);

const IconCross = ({ size = 12 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
    <path d="M18 6L6 18M6 6l12 12" />
  </svg>
);

const IconClock = () => (
  <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3 2" />
  </svg>
);

const IconPhone = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M22 16.92v2a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.79 19.79 0 0 1 2.08 3.18 2 2 0 0 1 4.06 1h2a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L7.09 8.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z" />
  </svg>
);

const IconSkip = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 5l8 7-8 7z" />
    <path d="M19 5v14" />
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

/* ------------------------------ completed view ------------------------------ */

/* Every block on this page sits in a column of this width, centred: the
   module heading, the progress bar and the submit button before completion,
   and the three cards after it. */
const CONTENT_MAX = 816;

/* One recipe for the cards of the completed view, so the module card, the
   result card and the answers card share their corners, shadow and inner
   padding instead of each going its own way. The side padding shrinks on a
   phone so the text keeps most of the width. */
const RESULT_CARD: React.CSSProperties = {
  ...CARD,
  padding: "22px clamp(18px, 3.2vw, 26px)",
};

/* One tint per outcome, used for the icon disc, the score badge and the mark
   pill. The text colours are darker than the hue of the tint so the small
   labels stay readable on it. */
const TONE = {
  green: { soft: "rgba(52,199,89,0.14)", line: "rgba(52,199,89,0.55)", text: "#1B7A40" },
  red: { soft: "rgba(255,59,48,0.10)", line: "rgba(255,59,48,0.50)", text: "#D70015" },
  orange: { soft: "rgba(255,159,10,0.16)", line: "rgba(255,159,10,0.45)", text: "#8a5300" },
};
type Tone = keyof typeof TONE;

/* The outcome, at the end of the result card's title row: the score in large
   type with the result in words under it, or just the words when there is no
   score. It stays on the title row where there is room and drops to its own
   line, still at the right edge, once the row wraps on a phone. */
function ResultBadge({ tone, label, score }: { tone: Tone; label: string; score: number | null }) {
  const t = TONE[tone];
  return (
    <div
      style={{
        flex: "0 0 auto",
        marginLeft: "auto",
        minWidth: 132,
        boxSizing: "border-box",
        padding: score != null ? "12px 22px 13px" : "10px 20px",
        borderRadius: 14,
        background: t.soft,
        border: `1px solid ${t.line}`,
        color: t.text,
        textAlign: "center",
        fontFamily: FONT,
        whiteSpace: "nowrap",
      }}
    >
      {score != null && (
        <div style={{ fontSize: 30, fontWeight: 800, lineHeight: 1.1, letterSpacing: -0.6 }}>{score}%</div>
      )}
      <div style={{ fontSize: score != null ? 13 : 15, fontWeight: 700, lineHeight: 1.3, marginTop: score != null ? 3 : 0 }}>
        {label}
      </div>
    </div>
  );
}

/* Correct / incorrect pill at the end of a reviewed answer's "Question n" line. */
function MarkPill({ mark, auto, reason }: EffectiveMark) {
  const t = TONE[mark === "tick" ? "green" : "red"];
  return (
    <span
      title={auto ? reason || "Marked automatically from the answer key" : undefined}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        marginLeft: "auto",
        flexShrink: 0,
        padding: "5px 11px",
        borderRadius: 999,
        fontSize: 12,
        fontWeight: 700,
        whiteSpace: "nowrap",
        background: t.soft,
        color: t.text,
      }}
    >
      {mark === "tick" ? <IconCheck /> : <IconCross />}
      {mark === "tick" ? "Correct" : "Incorrect"}
      {auto ? " · auto" : ""}
    </span>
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
  /* Slide questions the trainee chose to dodge (skip) for now. */
  const [skipped, setSkipped] = useState<Record<string, boolean>>({});

  // Metric-compatible stand-ins for Calibri, Arial, Times etc. on devices
  // that lack the Microsoft fonts (only fetched when text actually uses them).
  useEffect(() => {
    ensureWebFonts();
  }, []);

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
  /* Module-level page setup; pages without their own orientation use it. */
  const page: PageSetup = useMemo(() => assignment?.content?.page ?? DEFAULT_PAGE, [assignment]);

  const questions = useMemo(
    () =>
      slides.flatMap((s, si) =>
        s.blocks.filter((b): b is QuestionBlock => b.type === "question").map((q) => ({ slideIndex: si, q }))
      ),
    [slides]
  );

  /* Module questions cannot be dodged; slide questions can. */
  const moduleQuestions = questions.filter((x) => isModuleQuestion(x.q));
  const slideQuestions = questions.filter((x) => !isModuleQuestion(x.q));
  const moduleAnswered = moduleQuestions.filter((x) => isAnswered(answers[x.q.id])).length;
  const slideAnswered = slideQuestions.filter((x) => isAnswered(answers[x.q.id])).length;
  const answeredCount = moduleAnswered + slideAnswered;
  const totalQuestions = questions.length;
  const pct = totalQuestions > 0 ? Math.round((answeredCount / totalQuestions) * 100) : 0;

  const questionNumber = useMemo(() => {
    const m: Record<string, number> = {};
    questions.forEach((x, i) => {
      m[x.q.id] = i + 1;
    });
    return m;
  }, [questions]);

  const missingModule = moduleQuestions.filter((x) => !isAnswered(answers[x.q.id]));

  const setAnswer = (qid: string, value: AnswerValue) => {
    setAnswers((prev) => ({ ...prev, [qid]: value }));
    setNotice(null);
  };

  /* Dodge a slide question: it collapses and stops counting as outstanding. */
  const markSkipped = (qid: string, skippedValue: boolean) => {
    setSkipped((prev) => ({ ...prev, [qid]: skippedValue }));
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
    if (missingModule.length > 0) {
      const first = missingModule[0];
      const n = missingModule.length;
      setShowMissing(true);
      setNotice(
        n === 1
          ? "1 module question still needs an answer before you can submit."
          : `${n} module questions still need answers before you can submit.`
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
         part of it. Empty or stale entries are dropped, so a slide question
         that was dodged simply has no answer (and earns no mark). */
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

  /* Module heading: shown once above the sheets, so a sheet holds only what
     the trainer put on that page. */
  const moduleHeading = (
    <div style={{ maxWidth: CONTENT_MAX, margin: "0 auto 18px" }}>
      <div style={{ ...TS.micro, color: C.sub, marginBottom: 6 }}>Assignment module</div>
      <h1 style={{ ...TS.title, fontFamily: FONT, fontSize: 25, lineHeight: 1.25, margin: "0 0 8px" }}>
        {assignment.title || "Untitled module"}
      </h1>
      {assignment.description && (
        <div style={{ ...TS.body, color: C.sub, lineHeight: 1.6 }}>{assignment.description}</div>
      )}
      {assignment.passmark > 0 && totalQuestions > 0 && (
        <div style={{ ...TS.caption, color: C.sub, marginTop: 8 }}>Pass mark: {assignment.passmark}%</div>
      )}
    </div>
  );

  const progress = totalQuestions > 0 && (
    <div style={{ maxWidth: CONTENT_MAX, margin: moduleHeading ? "0 auto 22px" : undefined }}>
      <div style={{ marginBottom: 6, display: "flex", flexDirection: "column", gap: 3 }}>
        <span style={{ ...TS.caption, color: C.sub }}>
          {answeredCount} of {totalQuestions} question{totalQuestions === 1 ? "" : "s"} answered
        </span>
        {moduleQuestions.length > 0 && slideQuestions.length > 0 && (
          <span style={{ ...TS.caption, color: C.sub, fontSize: 12 }}>
            Module questions (required): {moduleAnswered} of {moduleQuestions.length} · Slide questions (optional): {slideAnswered} of {slideQuestions.length}
          </span>
        )}
        {moduleQuestions.length === 0 && slideQuestions.length > 0 && (
          <span style={{ ...TS.caption, color: C.sub, fontSize: 12 }}>
            All questions on this module are optional — answer what you can, then submit.
          </span>
        )}
      </div>
      <div style={{ height: 6, borderRadius: 3, background: answeredCount === 0 ? "rgba(255,59,48,0.22)" : C.sep, overflow: "hidden" }}>
        <div style={{ height: "100%", width: `${pct}%`, borderRadius: 3, background: pct >= 100 ? C.green : C.orange, transition: "width .25s ease" }} />
      </div>
    </div>
  );

  /* -------------------------------- completed ------------------------------- */

  const submittedAt = formatDateTime(submission?.submitted_at ?? null);
  const markedAt = formatDateTime(submission?.graded_at ?? null);
  /* Of the answers that carry a mark, how many there are and how many are right. */
  const markedCount = questions.filter(({ q }) => marks[q.id]).length;
  const correctCount = questions.filter(({ q }) => marks[q.id]?.mark === "tick").length;

  const statusTitle = readingModule && graded ? "Completed" : graded ? "Reviewed" : "Submitted";
  const statusTone: Tone = !graded ? "orange" : failed ? "red" : "green";

  /* One line of facts under the title of the module card and of the result card. */
  const moduleMeta = [
    totalQuestions > 0 ? `${totalQuestions} question${totalQuestions === 1 ? "" : "s"}` : "Reading material",
    assignment.passmark > 0 && totalQuestions > 0 ? `Pass mark ${assignment.passmark}%` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const resultMeta = !graded
    ? "Your trainer marks your answers next — your marks will appear here automatically."
    : readingModule
    ? "Reading module — it counts as completed automatically, nothing to mark."
    : [
        markedCount > 0 ? `${correctCount} of ${markedCount} question${markedCount === 1 ? "" : "s"} correct` : null,
        passmark > 0 ? `Pass mark ${passmark}%` : null,
        markedAt ? `Marked ${markedAt}` : null,
      ]
      .filter(Boolean)
      .join(" · ");

  const moduleCard = (
    <div style={RESULT_CARD}>
      <div style={{ ...TS.micro, color: C.sub, marginBottom: 6 }}>Assignment module</div>
      <h1 style={{ ...TS.title, fontFamily: FONT, fontSize: 24, lineHeight: 1.25, margin: "0 0 6px" }}>
        {assignment.title || "Untitled module"}
      </h1>
      {assignment.description && (
        <div style={{ ...TS.body, color: C.sub, lineHeight: 1.6 }}>{assignment.description}</div>
      )}
      {moduleMeta && <div style={{ ...TS.caption, color: C.sub, marginTop: 8 }}>{moduleMeta}</div>}
    </div>
  );

  /* Icon, title and date at the start of the row, the outcome at the end of
     it. On a phone the outcome drops to its own line instead of squeezing
     the date. */
  const resultCard = (
    <div style={RESULT_CARD}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "16px 18px" }}>
        <div style={{ flex: "1 1 300px", minWidth: 0, display: "flex", alignItems: "center", gap: 16 }}>
          <div
            style={{
              width: 56,
              height: 56,
              borderRadius: 999,
              background: TONE[statusTone].soft,
              color: TONE[statusTone].text,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            {!graded ? <IconClock /> : failed ? <IconCross size={26} /> : <IconCheck size={26} />}
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ ...TS.title, lineHeight: 1.2, marginBottom: 3 }}>{statusTitle}</div>
            {submittedAt && <div style={{ ...TS.caption, color: C.sub }}>Submitted {submittedAt}</div>}
          </div>
        </div>
        {!graded && <ResultBadge tone="orange" label="Waiting for marking" score={null} />}
        {graded && !readingModule && (
          <ResultBadge
            tone={statusTone}
            score={gradeVal}
            label={passmark > 0 ? (passed ? "Passed" : "Below pass mark") : "Marked"}
          />
        )}
      </div>
      <div style={{ borderTop: `1px solid ${C.sep}`, margin: "16px 0 14px" }} />
      <div style={{ ...TS.caption, color: C.sub, lineHeight: 1.6 }}>{resultMeta}</div>
    </div>
  );

  const answersCard =
    questions.length > 0 ? (
      <div style={RESULT_CARD}>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "4px 12px", marginBottom: 14 }}>
          <div style={TS.headline}>{graded ? "Your answers and marks" : "Your answers"}</div>
          {graded && markedCount > 0 && (
            <div style={{ ...TS.caption, color: C.sub, marginLeft: "auto" }}>
              {correctCount} of {markedCount} correct
            </div>
          )}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {questions.map(({ q }, i) => {
            const eff = graded ? marks[q.id] ?? null : null;
            const dodged = !isAnswered(answers[q.id]);
            /* The stripe down the left edge carries the verdict at a glance. */
            const stripe = eff?.mark === "tick" ? C.green : eff?.mark === "cross" ? C.red : null;
            return (
              <div
                key={q.id}
                style={{
                  position: "relative",
                  overflow: "hidden",
                  background: C.bg,
                  border: `1px solid ${C.sep}`,
                  borderRadius: 12,
                  padding: "13px 17px 14px 14px",
                  fontFamily: FONT,
                }}
              >
                {/* A layer of its own inside the border, so the corners stay
                    round; a thick left border would notch into the thin top
                    and bottom borders at the corners. */}
                {stripe && <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 4, background: stripe }} />}
                <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 6 }}>
                  <div style={{ ...TS.caption, color: C.sub }}>Question {i + 1}</div>
                  {eff && <MarkPill {...eff} />}
                </div>
                {/* overflowWrap lets an unbroken string (a reference code, a URL)
                    wrap instead of being cut off: the row clips its content. */}
                <div style={{ ...TS.body, fontSize: 15.5, fontWeight: 600, lineHeight: 1.45, whiteSpace: "pre-wrap", overflowWrap: "break-word" }}>
                  {renderFormatted(q.prompt)}
                </div>
                <div style={{ ...TS.micro, color: C.sub, marginTop: 10 }}>Your answer</div>
                <div style={{ ...TS.body, color: dodged ? C.sub : C.text, whiteSpace: "pre-wrap", overflowWrap: "break-word", marginTop: 3 }}>
                  {dodged
                    ? !isModuleQuestion(q)
                      ? "Skipped — slide question, no answer given"
                      : "No answer"
                    : answerToText(answers[q.id])}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    ) : null;

  return (
    <div style={{ width: "100%", minHeight: "100vh", background: C.bg, fontFamily: FONT, color: C.text }}>
      <TakerAppBar business={business} userName={userName} onBack={() => navigate(-1)} />

      <div style={{ padding: "26px clamp(18px, 4vw, 44px) 80px", background: "#eef1f5", minHeight: "calc(100vh - 60px)" }}>
        <style>{`
          ${DOC_CSS}
          /* Each page prints on its own sheet with the orientation the trainer
             chose for the module; pages with an override use a named page. */
          @page { size: ${pagePrintSize(page.size, page.orientation)}; margin: 12mm; }
          @page portrait { size: ${pagePrintSize(page.size, "portrait")}; margin: 12mm; }
          @page landscape { size: ${pagePrintSize(page.size, "landscape")}; margin: 12mm; }
          @media print {
            body { background: #fff !important; }
            .assignment-no-print { display: none !important; }
            .assignment-document {
              width: 100% !important;
              aspect-ratio: auto !important;
              margin: 0 !important;
              border: 0 !important;
              border-radius: 0 !important;
              box-shadow: none !important;
              break-after: page;
              page-break-after: always;
            }
          }
        `}</style>

        {alreadySubmitted ? (
          /* --------------------------- Completed view ---------------------------
             Three cards of one width, one corner style and one inner padding,
             an equal distance apart. */
          <div style={{ display: "flex", flexDirection: "column", gap: 16, width: "100%", maxWidth: CONTENT_MAX, margin: "0 auto" }}>
            {moduleCard}
            {resultCard}

            {/* Answer review with the trainer's tick/cross marks. Question
                modules only — a reading module has nothing to review. */}
            {answersCard}
          </div>
        ) : slides.length === 0 ? (
          <div style={{ ...CARD, maxWidth: CONTENT_MAX, margin: "0 auto", padding: "48px 24px", textAlign: "center" }}>
            <div style={{ ...TS.headline, marginBottom: 6 }}>Nothing to do here yet</div>
            <div style={{ ...TS.body, color: C.sub }}>This module has no slides published.</div>
          </div>
        ) : (
          <>
            {moduleHeading}
            {progress}

            {/* Every page is a document sheet in the orientation the trainer
                chose: the module default, or this page's own override. */}
            <div style={{ display: "flex", flexDirection: "column", gap: 28 }}>
              {slides.map((slide, slideIndex) => {
                const orientation = pageOrientation(page, slide);
                return (
                  <React.Fragment key={slide.id}>
                    <div className="assignment-no-print" style={{ textAlign: "center", ...TS.caption, color: C.sub, marginBottom: -14 }}>
                      Page {slideIndex + 1} of {slides.length}
                    </div>
                    <section
                      className="assignment-document"
                      style={{
                        page: orientation,
                        fontFamily: DOC_FONT,
                        fontSize: DOC_BODY_SIZE,
                        lineHeight: 1.65,
                        color: DOC_TEXT_COLOR,
                        background: "#fff",
                        border: "1px solid #d8dce3",
                        borderRadius: 4,
                        boxShadow: "0 5px 22px rgba(20,35,60,.09)",
                        scrollMarginTop: 84,
                        ...pageFrameStyle(page, slide),
                      }}
                    >
                      {slide.title && (
                        <h2 style={{ fontFamily: FONT, fontSize: 28, fontWeight: 700, lineHeight: 1.25, color: "#202124", margin: "0 0 22px" }}>
                          {slide.title}
                        </h2>
                      )}

                      <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
                        {slide.blocks.map((block) => {
                          if (block.type === "text") {
                            return (
                              <div key={block.id} className="assignment-text-block" style={textBlockStyle(block)}>
                                {renderFormatted(block.text)}
                              </div>
                            );
                          }
                          if (block.type === "callout") return <CalloutView key={block.id} block={block} />;
                          if (block.type === "table") return <TableView key={block.id} block={block} />;
                          if (block.type === "divider") return <DividerView key={block.id} />;
                          if (block.type === "media") return <MediaView key={block.id} block={block} />;

                          const value = answers[block.id];
                          const answered = isAnswered(value);
                          const moduleQuestion = isModuleQuestion(block);
                          /* Only a slide question can be dodged. A module question
                             never collapses and always blocks submission. */
                          const flagged = showMissing && moduleQuestion && !answered;
                          const isSkipped = !moduleQuestion && !answered && Boolean(skipped[block.id]);
                          return (
                            <div
                              key={block.id}
                              id={`q-${block.id}`}
                              style={{
                                fontFamily: FONT,
                                background: "#FFFFFF",
                                border: flagged ? "1.5px solid rgba(255,59,48,0.55)" : "1px solid #D9E1EC",
                                borderLeft: flagged ? "4px solid #FF3B30" : "4px solid #007AFF",
                                borderRadius: 12,
                                padding: "20px clamp(16px, 2.8vw, 26px)",
                                boxShadow: "0 2px 10px rgba(25,45,75,0.045)",
                                transition: "border-color .2s, box-shadow .2s, opacity .2s",
                                opacity: isSkipped ? 0.68 : 1,
                              }}
                            >
                              <div style={{ display: "flex", alignItems: "flex-start", gap: 14 }}>
                                <div style={{ width: 34, height: 34, borderRadius: 9, background: answered ? "#E8F5EC" : "#EAF2FF", color: answered ? "#18864B" : "#075CC7", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 14, fontWeight: 800, flexShrink: 0 }}>
                                  {answered ? <IconCheck /> : questionNumber[block.id] ?? "?"}
                                </div>
                                <div style={{ flex: 1, minWidth: 0 }}>
                                  <div style={{ ...TS.body, fontSize: 16, fontWeight: 650, lineHeight: 1.55, whiteSpace: "pre-wrap", color: "#202938" }}>
                                    {renderFormatted(block.prompt)}
                                  </div>
                                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 9 }}>
                                    {flagged && <span style={{ ...TS.caption, fontSize: 12, color: C.red, fontWeight: 600 }}>Please answer this question before submitting.</span>}
                                    {!moduleQuestion && !answered && (
                                      <button
                                        type="button"
                                        onClick={() => markSkipped(block.id, !isSkipped)}
                                        style={{
                                          display: "inline-flex",
                                          alignItems: "center",
                                          gap: 5,
                                          marginLeft: "auto",
                                          border: "none",
                                          background: "transparent",
                                          color: isSkipped ? C.blue : C.sub,
                                          fontSize: 12.5,
                                          fontWeight: 700,
                                          fontFamily: FONT,
                                          cursor: "pointer",
                                          padding: "4px 2px",
                                        }}
                                      >
                                        {isSkipped ? "Answer anyway" : (<><IconSkip /> Skip</>)}
                                      </button>
                                    )}
                                  </div>
                                </div>
                              </div>

                              {isSkipped ? (
                                <div style={{ ...TS.caption, color: C.sub, marginTop: 10, marginLeft: 36 }}>
                                  Skipped — it's a slide question, so you can submit without it. You can still answer it before submitting.
                                </div>
                              ) : (
                                <div style={{ marginTop: 18, paddingTop: 16, borderTop: "1px solid #EDF0F5" }}>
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
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  </React.Fragment>
                );
              })}
            </div>

            <div className="assignment-no-print" style={{ maxWidth: CONTENT_MAX, margin: "22px auto 0", display: "flex", justifyContent: "flex-end" }}>
              <button
                onClick={handleSubmit}
                disabled={submitting}
                style={{
                  background: missingModule.length > 0 ? C.orange : C.green,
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

            {notice && (
              <div
                className="assignment-no-print"
                role="alert"
                style={{
                  maxWidth: CONTENT_MAX,
                  margin: "16px auto 0",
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

            <div className="assignment-no-print" style={{ maxWidth: CONTENT_MAX, ...TS.caption, color: C.sub, textAlign: "center", margin: "14px auto 0", fontFamily: FONT }}>
              {missingModule.length > 0
                ? `${missingModule.length} module question${missingModule.length === 1 ? "" : "s"} still to answer before you can submit.`
                : totalQuestions === 0
                ? "This module is reading material — finish it to unlock the next module."
                : slideQuestions.some((x) => !isAnswered(answers[x.q.id]))
                ? "All module questions answered. Remaining slide questions are optional — you can submit now."
                : "All questions answered — submit to finish the module."}
            </div>
          </>
        )}
      </div>
    </div>
  );
}


