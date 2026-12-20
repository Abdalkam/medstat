// src/trainer/AssignmentBuilder.tsx
// Builds/edits a training module: title & details, unlock rule, and pages of
// text / media / question blocks.
//
// Material can be pasted straight from Word, PowerPoint, a PDF or a web page
// (Ctrl+V in a text block, or "Paste special…" on the Home tab) and keeps its
// original design: fonts and sizes, colours, headings, lists and table designs.
// The page setup on the Layout tab (paper size, margins, portrait or landscape
// for the whole module, or for one page only) is saved with the module, and the
// trainee's AssignmentTaker renders every page with the same setup and the
// same design. Both files carry one shared copy of the sanitizer, the page
// geometry and the block renderers, so the trainee sees exactly what the
// trainer built.
//
// auto-marking: every question carries an answer key ("answer") and an autoMark
// flag the trainer controls per question:
//   autoMark = true  -> the system marks it automatically (MCQ by correct
//                       option; short/essay by keyword/phrase matching);
//   autoMark = false -> the trainer marks it by hand in the submissions view.
// The key lives inside content.slides[].blocks[].question.answer, so no schema
// change is needed. TrainerSubmissions.tsx contains the matching engine.
//
// Question scope (may be dodged / cannot be dodged):
//   "module" (required) — cannot be dodged: the trainee must answer it before the
//                       module can be submitted. Completing the module unlocks
//                       the next module (rule chosen in "Next module unlocks").
//   "slide"  (optional) — a checkpoint on its own page that the trainee may
//                       dodge (skip it and still submit).
import React, { useEffect, useRef, useState } from "react";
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


/* ============================ builder-only code ============================ */

/* Container for each block (text / media / question) inside a slide. */
const BLOCK_BOX: React.CSSProperties = {
  background: C.bg,
  border: `1px solid ${C.sep}`,
  borderRadius: 12,
  padding: 14,
};

/* Markup markers for the bold/italic/underline toolbar. */
const MARKERS: Record<"bold" | "italic" | "underline", string> = {
  bold: "**",
  italic: "*",
  underline: "__",
};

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

const IconClipboard = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M9 4h6a1 1 0 0 1 1 1v2H8V5a1 1 0 0 1 1-1z" />
    <path d="M15 5h3a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h3" />
  </svg>
);

const IconLandscape = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="2.5" y="5" width="19" height="14" rx="2" />
    <path d="M6 15l3.5-4 3 3.5L15 11l3 4z" />
  </svg>
);

const IconPortrait = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="5" y="2.5" width="14" height="19" rx="2" />
    <path d="M8 16l3.5-4 3 3.5L16 13l2.5 3z" />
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

const ribbonButton: React.CSSProperties = {
  height: 36, padding: "0 12px", border: "1px solid #dadce0", borderRadius: 5,
  background: "#fff", color: "#3c4043", font: "600 12px Arial, sans-serif", cursor: "pointer",
};

const ribbonSelect: React.CSSProperties = {
  height: 34, border: "1px solid #dadce0", borderRadius: 5, padding: "0 8px", background: "#fff",
  font: "600 12px Arial, sans-serif",
};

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

/* Segmented control: one highlighted option out of a short list. */
function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: { key: T; label: string; color?: string }[];
  onChange: (v: T) => void;
}) {
  return (
    <div style={{ display: "inline-flex", flexWrap: "wrap", background: C.bg, border: `1px solid ${C.sep}`, borderRadius: 10, padding: 3, gap: 2 }}>
      {options.map((o) => {
        const active = value === o.key;
        return (
          <button
            key={o.key}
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
              color: active ? o.color ?? C.blue : C.sub,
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

/* ============================ paste infrastructure ========================= */

type PasteMode = "design" | "plain" | "picture" | "media";
/* Everything one clipboard offers: its HTML and text flavours, plus files —
   pictures from Word and PowerPoint, or any copied document. */
interface PasteCapture {
  html: string;
  plain: string;
  files: File[];
}

const isImageFile = (file: File) => /^image\//i.test(file.type);

function readClipboard(dt: DataTransfer | null): PasteCapture {
  const out: PasteCapture = { html: "", plain: "", files: [] };
  if (!dt) return out;
  out.html = dt.getData("text/html") || "";
  out.plain = dt.getData("text/plain") || "";
  if (dt.items && dt.items.length) {
    for (const item of Array.from(dt.items)) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) out.files.push(file);
    }
  } else if (dt.files) {
    out.files.push(...Array.from(dt.files));
  }
  return out;
}

/* A plain Ctrl+V keeps the source design; copied documents (PDF, video, …)
   become media; text-only clipboards come in as paragraphs. */
function choosePasteMode(c: PasteCapture): PasteMode {
  if (c.files.some((f) => !isImageFile(f))) return "media";
  if (c.html || c.files.length) return "design";
  return "plain";
}

/* null when a mode can be used, otherwise the reason it cannot. */
function pasteModeAvailable(c: PasteCapture | null): Record<PasteMode, string | null> {
  const imageCount = c ? c.files.filter(isImageFile).length : 0;
  return {
    design: c?.html ? null : "Nothing formatted on the clipboard",
    plain: c?.plain ? null : "No text on the clipboard",
    picture: imageCount ? null : "No picture on the clipboard",
    media: c?.files.length ? null : "No file on the clipboard",
  };
}

function describeCapture(c: PasteCapture): string {
  const imageCount = c.files.filter(isImageFile).length;
  const others = c.files.length - imageCount;
  const words = c.plain.trim() ? c.plain.trim().split(/\s+/).length : 0;
  const bits: string[] = [];
  if (c.html) bits.push("formatted content");
  if (words) bits.push(`${words} word${words === 1 ? "" : "s"}`);
  if (imageCount) bits.push(`${imageCount} picture${imageCount === 1 ? "" : "s"}`);
  if (others) {
    const names = c.files.filter((f) => !isImageFile(f)).map((f) => f.name).filter(Boolean).slice(0, 4);
    bits.push(`${others} file${others === 1 ? "" : "s"}${names.length ? ` (${names.join(", ")})` : ""}`);
  }
  return bits.length ? `Clipboard: ${bits.join(" · ")}` : "The clipboard holds nothing this editor can insert.";
}

const PASTE_OPTIONS: { key: PasteMode; label: string; hint: string }[] = [
  {
    key: "design",
    label: "Keep original design",
    hint: "Fonts, font sizes, colours, tables and pictures exactly as in the source (Word, PowerPoint, a web page).",
  },
  {
    key: "plain",
    label: "Plain text only",
    hint: "Just the words, in this block's own style; lines wrapped by a PDF are rejoined into paragraphs.",
  },
  {
    key: "picture",
    label: "Pictures only",
    hint: "Insert the clipboard pictures at the caret, without any text.",
  },
  {
    key: "media",
    label: "Add files as media",
    hint: "The files become media blocks on the selected slide: PDF, video, audio, documents, pictures.",
  },
];

/* "Paste special": the trainer reads the clipboard into the box (a paste event
   must be read during a paste, so the dialog captures it there), then picks
   how the content goes in. */
function PasteSpecialDialog({
  initialCapture,
  pageNumber,
  onPaste,
  onClose,
}: {
  initialCapture: PasteCapture | null;
  pageNumber: number;
  onPaste: (mode: PasteMode, capture: PasteCapture) => void;
  onClose: () => void;
}) {
  const [capture, setCapture] = useState<PasteCapture | null>(initialCapture);
  const [mode, setMode] = useState<PasteMode>(() => (initialCapture?.html ? "design" : initialCapture?.files.length ? "media" : "design"));
  const unavailable = pasteModeAvailable(capture);
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Paste special"
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 90,
        background: "rgba(20,30,50,0.45)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
        fontFamily: FONT,
      }}
    >
      <div onClick={(e) => e.stopPropagation()} style={{ ...CARD, borderRadius: 14, width: "min(100%, 480px)", maxHeight: "calc(100vh - 40px)", overflowY: "auto", padding: 22 }}>
        <div style={{ ...TS.headline, fontSize: 17, marginBottom: 6 }}>Paste special</div>
        <div style={{ ...TS.body, fontSize: 13.5, color: C.sub, lineHeight: 1.5, marginBottom: 14 }}>
          Choose how the clipboard content goes into the page. A plain Ctrl+V in the text already keeps the original design.
        </div>
        <div
          tabIndex={0}
          autoFocus
          role="textbox"
          aria-label="Clipboard capture box: press Ctrl+V here to read the clipboard"
          onPaste={(e) => {
            e.preventDefault();
            const next = readClipboard(e.clipboardData);
            setCapture(next);
            setMode(next.html ? "design" : next.files.length ? "media" : "plain");
          }}
          style={{
            border: `1.5px dashed ${capture ? C.green : "#9aa0a6"}`,
            borderRadius: 10,
            padding: "14px 12px",
            textAlign: "center",
            background: C.bg,
            color: capture ? C.text : C.sub,
            fontSize: 13,
            lineHeight: 1.5,
            outline: "none",
            cursor: "text",
            marginBottom: 16,
          }}
        >
          {capture ? describeCapture(capture) : "Click here and press Ctrl+V to read the clipboard"}
        </div>
        <div role="radiogroup" aria-label="Paste options" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {PASTE_OPTIONS.map((o) => {
            const active = mode === o.key;
            const blocked = Boolean(unavailable[o.key]);
            return (
              <button
                key={o.key}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={blocked}
                onClick={() => setMode(o.key)}
                style={{
                  ...unlockOptionStyle(active),
                  opacity: blocked ? 0.55 : 1,
                  cursor: blocked ? "default" : "pointer",
                  textAlign: "left",
                }}
              >
                <div style={{ fontSize: 14, fontWeight: 700, color: active ? C.blue : C.text }}>{o.label}</div>
                <div style={{ fontSize: 12, color: C.sub, lineHeight: 1.45, marginTop: 2 }}>
                  {blocked ? unavailable[o.key] : o.key === "media" ? o.hint.replace("the selected slide", `page ${pageNumber}`) : o.hint}
                </div>
              </button>
            );
          })}
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 18 }}>
          <button
            type="button"
            onClick={onClose}
            style={{ ...ribbonButton, height: 38, padding: "0 16px", fontSize: 13 }}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!capture || Boolean(unavailable[mode])}
            onClick={() => capture && onPaste(mode, capture)}
            style={{
              height: 38,
              padding: "0 18px",
              border: "none",
              borderRadius: 6,
              background: !capture || unavailable[mode] ? "#9bbce8" : "#185abd",
              color: "#fff",
              font: `700 13px ${FONT}`,
              cursor: !capture || unavailable[mode] ? "default" : "pointer",
            }}
            >
            Paste
          </button>
        </div>
      </div>
    </div>
  );
}


/* ============================ pasted pictures ============================= */

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => resolve("");
    reader.readAsDataURL(blob);
  });
}

/* Pixels of a clipboard file as a data URL, shrunk to at most 2000px on the
   long side so a screenshot or a pasted photo never bloats the module. */
const PASTED_IMAGE_MAX_SIDE = 2000;

interface LoadedImage {
  url: string;
  width: number;
  height: number;
}

async function readImageAsDataUrl(file: File): Promise<LoadedImage | null> {
  if (!file.size || file.size > 30 * 1024 * 1024) return null;
  /* Animated GIFs are kept untouched: re-encoding would freeze them. */
  if (/^image\/gif$/i.test(file.type) && file.size <= 5 * 1024 * 1024) {
    const url = await blobToDataUrl(file);
    return url ? { url, width: 0, height: 0 } : null;
  }
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, PASTED_IMAGE_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const small = scale >= 1 && file.size <= 3 * 1024 * 1024 && /^image\/(png|jpeg|webp)$/i.test(file.type);
    if (small) {
      const url = await blobToDataUrl(file);
      const kept: LoadedImage = { url, width: bitmap.width, height: bitmap.height };
      bitmap.close();
      return kept.url ? kept : null;
    }
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    const out: LoadedImage = { url: "", width: canvas.width, height: canvas.height };
    if (ctx) {
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const type = /^image\/jpe?g$/i.test(file.type) ? "image/jpeg" : "image/png";
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.88));
      if (blob) out.url = await blobToDataUrl(blob);
    }
    bitmap.close();
    if (out.url) return out;
  } catch {
    /* not decodable as a bitmap: fall back to the raw bytes */
  }
  if (file.size > 5 * 1024 * 1024) return null;
  const url = await blobToDataUrl(file);
  return url ? { url, width: 0, height: 0 } : null;
}

function imageTag(img: LoadedImage): string {
  const size = img.width && img.height ? ` width="${img.width}" height="${img.height}"` : "";
  return `<img src="${img.url}"${size} alt=""/>`;
}

interface PastedImage {
  file: File;
  dataUrl: string;
}

/* Word and PowerPoint point their <img> elements at temporary local files;
   the pixels travel beside the HTML as clipboard image files. Fill the picture
   placeholders in order, then append pictures that have no placeholder. */
async function richPasteMarkup(html: string, images: File[]): Promise<{ markup: string; uploads: PastedImage[] }> {
  const items: { file: File; img: LoadedImage }[] = [];
  for (const file of images) {
    const img = await readImageAsDataUrl(file);
    if (img) items.push({ file, img });
  }
  const uploads = items.map((it) => ({ file: it.file, dataUrl: it.img.url }));
  const extraMarkup = items.map((it) => imageTag(it.img)).join("<br/>");
  if (!html) return { markup: extraMarkup, uploads };
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const placeholders = Array.from(parsed.querySelectorAll("img")).filter(
    (img) => !/^(https?:|data:image\/)/i.test(img.getAttribute("src") || "")
  );
  let next = 0;
  for (const img of placeholders) {
    const item = items[next];
    if (!item) break;
    img.setAttribute("src", item.img.url);
    if (!img.getAttribute("width") && item.img.width) {
      img.setAttribute("width", String(item.img.width));
      img.setAttribute("height", String(item.img.height));
    }
    next += 1;
  }
  const rest = items.slice(next).map((it) => imageTag(it.img)).join("<br/>");
  const body = sanitizeDocumentHtml(`${parsed.documentElement.outerHTML}${rest}`);
  return { markup: body, uploads };
}

/* Block elements that are split when something is inserted in their middle. */
const PARAGRAPH_TAGS = new Set(["P", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE", "DD", "DT", "TD", "TH"]);

/* Puts the nodes of `source` at a collapsed range and returns the last node
   inserted, so the caret can move behind it. A paragraph with text on both
   sides of the caret is split, so pasted material never lands inside someone
   else's paragraph. The nodes go in through the DOM, not through
   execCommand("insertHTML"): the browser command strips <style> elements, and
   the design of a pasted Word/PowerPoint document lives in them. */
function insertNodesAtRange(range: Range, source: Node): Node | null {
  const fragment = document.createDocumentFragment();
  const last = source.lastChild;
  while (source.firstChild) fragment.appendChild(source.firstChild);
  const start: Element | null =
    range.startContainer.nodeType === Node.TEXT_NODE ? range.startContainer.parentElement : (range.startContainer as Element);
  let paragraph: Element | null = null;
  for (let el = start; el; el = el.parentElement) {
    if (PARAGRAPH_TAGS.has(el.tagName)) {
      paragraph = el;
      break;
    }
  }
  if (!paragraph) {
    range.insertNode(fragment);
    return last;
  }
  const before = range.cloneRange();
  before.selectNodeContents(paragraph);
  before.setEnd(range.startContainer, range.startOffset);
  if (!before.toString().trim()) {
    paragraph.before(fragment);
    return last;
  }
  const after = range.cloneRange();
  after.selectNodeContents(paragraph);
  after.setStart(range.startContainer, range.startOffset);
  if (!after.toString().trim()) {
    paragraph.after(fragment);
    return last;
  }
  /* Text follows the caret: that tail moves into a copy of the paragraph
     placed behind the inserted material. */
  const tail = after.extractContents();
  paragraph.after(tail);
  if (tail.firstChild) tail.firstChild.before(fragment);
  else paragraph.after(fragment);
  return last;
}

/* ============================ editing components ========================== */

/* ContentEditable field: real inline rich-text editing, with the document
   ribbon above it controlling the browser's native editing commands. Pasting
   is handed to the page (onPasteRich), which keeps the source design. */
function RichTextField({
  value, onChange, style, placeholder, onFocus, onPasteRich, editorRef,
}: {
  value: string;
  onChange: (html: string) => void;
  style?: React.CSSProperties;
  placeholder?: string;
  onFocus?: (el: HTMLElement) => void;
  /* Always handles the paste itself (it calls preventDefault). */
  onPasteRich?: (e: React.ClipboardEvent<HTMLDivElement>) => void;
  /* Gives the page a handle to the editable element, for "Paste special". */
  editorRef?: (el: HTMLDivElement | null) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    /* While the trainer is typing in it, the DOM is the source of truth. */
    if (!el || document.activeElement === el) return;
    const html = toEditorHtml(value);
    if (el.innerHTML !== html) el.innerHTML = html;
  }, [value]);
  return (
    <div
      ref={(el) => {
        ref.current = el;
        editorRef?.(el);
      }}
      className="doc-rich"
      contentEditable
      suppressContentEditableWarning
      data-rich-editor="true"
      data-placeholder={placeholder || "Start typing your document…"}
      onFocus={(e) => onFocus?.(e.currentTarget)}
      onPaste={onPasteRich}
      onInput={(e) => {
        const html = sanitizeDocumentHtml(e.currentTarget.innerHTML);
        onChange(html);
      }}
      onBlur={(e) => {
        const html = sanitizeDocumentHtml(e.currentTarget.innerHTML);
        if (e.currentTarget.innerHTML !== html) e.currentTarget.innerHTML = html;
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
   **bold** markup so labels like **Audience:** render bold. The preview is the
   trainee's own CalloutView, so what the trainer sees is what gets published. */
function CalloutEditor({ block, onChange, onRemove }: { block: CalloutBlock; onChange: (patch: Record<string, unknown>) => void; onRemove: () => void }) {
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
        <div style={{ marginTop: 8 }}>
          <CalloutView block={block} />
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
  const cellInput: React.CSSProperties = { width: "100%", minWidth: 76, minHeight: 34, boxSizing: "border-box", border: "1px solid transparent", borderRadius: 2, padding: "7px 8px", fontSize: 13, fontFamily: DOC_FONT, color: C.text, outline: "none", background: "transparent" };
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
                <input value={row[ci] ?? ""} onFocus={() => setSelectedCell({ row: ri, col: ci })} onChange={(e) => setCell(ri, ci, e.target.value)} placeholder="Type here" aria-label={`Row ${ri + 1}, column ${ci + 1}`} style={{ ...cellInput, borderColor: active ? "#9bbce8" : "transparent" }} />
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
  return (
    <Segmented
      value={auto ? "auto" : "manual"}
      onChange={(v) => onChange(v === "auto")}
      options={[
        { key: "auto", label: "Auto-mark", color: C.green },
        { key: "manual", label: "I'll mark", color: C.blue },
      ]}
    />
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

/* Where the question sits in the module — the trainee's dodge rule:
     Slide question  = may be skipped; the module can still be submitted.
     Module question = cannot be dodged; submission waits for an answer. */
function ScopePicker({ scope, onChange }: { scope: QuestionScope; onChange: (s: QuestionScope) => void }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <Segmented
        value={scope}
        onChange={onChange}
        options={[
          { key: "slide", label: "Slide question", color: C.blue },
          { key: "module", label: "Module question", color: "#8a5300" },
        ]}
      />
      <span style={{ fontSize: 12, color: C.sub, lineHeight: 1.45 }}>
        {scope === "module"
          ? "Cannot be dodged: the trainee cannot submit until it is answered."
          : "Can be dodged: the trainee may skip it and still submit; unanswered, it earns no mark."}
      </span>
    </div>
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
  /* Page setup from the Layout tab: orientation, margins and paper size for
     every page of the module. A page may override the orientation
     (slide.orientation); the trainee sees each page exactly as set up here. */
  const [page, setPage] = useState<PageSetup>(DEFAULT_PAGE);

  const [loading, setLoading] = useState(Boolean(assignmentId));
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [business, setBusiness] = useState<BusinessInfo>(
    () => readLocalBusiness() ?? { name: "", phone: "", logo: null }
  );

  /* "Paste special" dialog, and the short result notices of a paste. */
  const [pasteDialogOpen, setPasteDialogOpen] = useState(false);
  const [pasteDialogCapture, setPasteDialogCapture] = useState<PasteCapture | null>(null);
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  /* Pasted pictures still being copied to storage; saving waits for them. */
  const [imageUploads, setImageUploads] = useState(0);

  const fileRef = useRef<HTMLInputElement | null>(null);
  const targetSlideRef = useRef<number>(0);
  const taRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const [ribbonTab, setRibbonTab] = useState<"Home" | "Insert" | "Layout" | "Review" | "View">("Home");
  const [dividerDragOver, setDividerDragOver] = useState<number | null>(null);
  const lastRichEditorRef = useRef<HTMLElement | null>(null);
  /* Editable text elements by block id, and the block last clicked in — the
     destination of "Paste special". */
  const richEditorRefs = useRef<Record<string, HTMLElement | null>>({});
  const lastRichTargetRef = useRef<{ si: number; blockId: string } | null>(null);
  const pasteDialogTargetRef = useRef<{ si: number; blockId: string }>({ si: 0, blockId: "" });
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

  /* Metric-compatible stand-ins for Calibri, Cambria, Times etc., for devices
     without the Microsoft fonts (only fetched when pasted text uses them). */
  useEffect(() => {
    ensureWebFonts();
  }, []);

  /* Clipboard events carry no modifier keys (they extend Event, not
     KeyboardEvent), so the Shift key is tracked separately for Ctrl+Shift+V. */
  const shiftHeldRef = useRef(false);
  useEffect(() => {
    const track = (e: KeyboardEvent) => {
      shiftHeldRef.current = e.shiftKey;
    };
    const release = () => {
      shiftHeldRef.current = false;
    };
    window.addEventListener("keydown", track);
    window.addEventListener("keyup", track);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", track);
      window.removeEventListener("keyup", track);
      window.removeEventListener("blur", release);
    };
  }, []);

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
            const parsed = parseContent(rawContent);
            setSlides(parsed.slides);
            setPage(parsed.page ?? DEFAULT_PAGE);
            setUnlockNext(parsed.unlockNext === "any" ? "any" : "completed");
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

  const addSidebarBlock = (kind: "text" | "heading" | "callout" | "table" | "divider" | "slideQuestion" | "moduleQuestion") => {
    const slideIndex = Math.min(activeSlideIndex, Math.max(0, slides.length - 1));
    if (!slides.length) {
      addSlide();
      return;
    }
    /* A new question starts in the scope it was inserted as: slide questions
       may be dodged by the trainee, module questions may not. */
    const question = (scope: QuestionScope): QuestionBlock => ({
      type: "question", id: uid(), prompt: "", kind: "long", options: [], required: scope === "module", scope, autoMark: false, marks: 1,
    });
    const block = {
      text: { type: "text", id: uid(), text: "", align: "left" },
      heading: { type: "text", id: uid(), text: "", align: "left", level: "h2" },
      callout: { type: "callout", id: uid(), variant: "info", title: "", body: "", align: "left" },
      table: { type: "table", id: uid(), headers: ["", "", ""], rows: [["", "", ""], ["", "", ""], ["", "", ""]], striped: true, align: "left" },
      divider: { type: "divider", id: uid() },
      slideQuestion: question("slide"),
      moduleQuestion: question("module"),
    }[kind] as Block;
    addBlock(slideIndex, block);
    document.getElementById(`assignment-slide-${slideIndex}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  /* Opens the file picker for the selected slide — several files at once. */
  const pickFiles = () => {
    if (uploading) return;
    targetSlideRef.current = Math.min(activeSlideIndex, Math.max(0, slides.length - 1));
    fileRef.current?.click();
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

  const addBlock = (slideIdx: number, block: Block) => {
    setSaveSuccess(null);
    setSlides((prev) => {
      // Media and pasted files can arrive before a first page exists: make one.
      if (!prev.length) return [{ id: uid(), title: "", blocks: [block] }];
      const idx = Math.max(0, Math.min(slideIdx, prev.length - 1));
      return prev.map((s, i) => (i === idx ? { ...s, blocks: [...s.blocks, block] } : s));
    });
  };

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

  /* ------------------------------- notices --------------------------------- */

  const showPasteNotice = (text: string) => {
    setPasteNotice(text);
    window.setTimeout(() => setPasteNotice((current) => (current === text ? null : current)), 8000);
  };

  /* ------------------------------- pasting --------------------------------- */

  /* Insert sanitized markup at the caret of an editor — without one, at the
     end of the block. The nodes are placed through the DOM (see
     insertNodesAtRange): the pasted document's <style> rules must survive. It
     fires the editor's own input event, so the result passes through the same
     sanitizer as typed text. */
  const insertIntoEditor = (editor: HTMLElement | null | undefined, markup: string): boolean => {
    if (!editor || !markup) return false;
    const host = document.createElement("div");
    host.innerHTML = markup;
    if (!host.firstChild) return false;
    editor.focus();
    const selection = window.getSelection();
    if (!selection) return false;
    const current = selection.rangeCount ? selection.getRangeAt(0) : null;
    const saved = savedEditorRangeRef.current;
    const range = document.createRange();
    if (current && editor.contains(current.commonAncestorContainer)) {
      range.setStart(current.startContainer, current.startOffset);
    } else if (saved && editor.contains(saved.commonAncestorContainer)) {
      range.setStart(saved.startContainer, saved.startOffset);
    } else {
      range.setStart(editor, editor.childNodes.length);
    }
    range.collapse(true);
    const last = insertNodesAtRange(range, host);
    if (last) {
      range.setStartAfter(last);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    rememberEditorSelection();
    return true;
  };

  /* A stored picture replaces its inline preview in the block's HTML and in
     the live editor (React does not re-render an editor that has the focus). */
  const swapImageSource = (from: string, to: string, si: number, blockId: string) => {
    setSlide(si, (s) => ({
      ...s,
      blocks: s.blocks.map((b) =>
        b.id === blockId && b.type === "text" && b.text.includes(from) ? { ...b, text: b.text.split(from).join(to) } : b
      ),
    }));
    const editor = richEditorRefs.current[blockId];
    if (editor) {
      editor.querySelectorAll("img").forEach((img) => {
        if (img.getAttribute("src") === from) img.setAttribute("src", to);
      });
    }
  };

  /* A pasted picture shows immediately from its data URL and is copied to
     storage in the background. The preview changes only once the stored copy
     has loaded, so the picture never breaks while storage catches up; if
     storage cannot serve it, the inline picture stays in the module. If the
     copy itself fails, the inline picture stays too. */
  const uploadInlineImage = async (file: File, dataUrl: string, si: number, blockId: string) => {
    const raw = localStorage.getItem("currentUser");
    const user = raw ? JSON.parse(raw) : null;
    if (!user?.tenantId || !courseId) return;
    setImageUploads((n) => n + 1);
    try {
      const path = `${user.tenantId}/${courseId}/${uid()}-${file.name || "pasted-image"}`;
      const { error } = await supabase.storage
        .from(MEDIA_BUCKET)
        .upload(path, file, { contentType: file.type || "image/png", cacheControl: "3600", upsert: false });
      if (error) throw error;
      const stored = mediaUrl(path);
      let settled = false;
      const settle = (toStorage: boolean) => {
        if (settled) return;
        settled = true;
        if (toStorage) swapImageSource(dataUrl, stored, si, blockId);
        else showPasteNotice("A pasted picture could not be loaded from storage and is kept inside the module.");
      };
      const probe = new Image();
      probe.onload = () => settle(true);
      probe.onerror = () => settle(false);
      probe.src = stored;
      /* A bucket that answers very slowly still gets its stored copy. */
      window.setTimeout(() => settle(true), 8000);
    } catch {
      showPasteNotice("A pasted picture could not be stored and is kept inside the module.");
    } finally {
      setImageUploads((n) => Math.max(0, n - 1));
    }
  };

  /* One clipboard, inserted one way. "design" keeps the source design (Word,
     PowerPoint, a web page); "plain" is text only; "picture" is the clipboard
     pictures; "media" turns copied documents into media blocks. */
  const applyPaste = async (mode: PasteMode, capture: PasteCapture, si: number, blockId: string, editor?: HTMLElement | null) => {
    if (mode === "media") {
      await uploadMany(capture.files, si);
      return;
    }
    const images = capture.files.filter(isImageFile);
    let markup = "";
    const uploads: PastedImage[] = [];
    if (mode === "design" || (mode === "picture" && images.length)) {
      const built = await richPasteMarkup(mode === "picture" ? "" : capture.html, images);
      markup = built.markup;
      uploads.push(...built.uploads);
      if (!markup && capture.plain) markup = sanitizeDocumentHtml(plainTextToHtml(capture.plain));
    } else if (capture.plain) {
      markup = sanitizeDocumentHtml(plainTextToHtml(capture.plain));
    }
    if (!markup) return;
    if (insertIntoEditor(editor ?? richEditorRefs.current[blockId], markup)) {
      uploads.forEach((u) => {
        void uploadInlineImage(u.file, u.dataUrl, si, blockId);
      });
    }
  };

  /* Ctrl+V in a text block. Ctrl+Shift+V pastes as plain text, as usual. */
  const handleRichPaste = (e: React.ClipboardEvent<HTMLDivElement>, si: number, blockId: string) => {
    e.preventDefault();
    const capture = readClipboard(e.clipboardData);
    if (shiftHeldRef.current) capture.html = "";
    void applyPaste(choosePasteMode(capture), capture, si, blockId, e.currentTarget);
  };

  /* "Paste special" inserts into the text block the trainer last clicked in,
     else the first text block of the selected slide (one is added if the page
     has none). Files always go to the selected slide. */
  const openPasteDialog = () => {
    const si = Math.min(activeSlideIndex, Math.max(0, slides.length - 1));
    const slide = slides[si];
    const last = lastRichTargetRef.current;
    const existing =
      slide?.blocks.find((b) => b.type === "text" && b.id === last?.blockId && last?.si === si) ??
      slide?.blocks.find((b) => b.type === "text");
    let blockId = existing?.id;
    if (!blockId) {
      blockId = uid();
      addBlock(si, { type: "text", id: blockId, text: "", align: "left" });
    }
    pasteDialogTargetRef.current = { si, blockId };
    setPasteDialogCapture(null);
    setPasteDialogOpen(true);
  };

  const pasteFromDialog = (mode: PasteMode, capture: PasteCapture) => {
    const target = pasteDialogTargetRef.current;
    setPasteDialogOpen(false);
    void applyPaste(mode, capture, target.si, target.blockId, richEditorRefs.current[target.blockId]);
  };

  /* ------------------------------- media upload ----------------------------- */

  /* Uploads one file and appends it as a media block to the page. */
  const uploadFile = async (file: File, slideIndex: number): Promise<boolean> => {
    const raw = localStorage.getItem("currentUser");
    const user = raw ? JSON.parse(raw) : null;
    if (!user?.tenantId || !courseId) {
      setSaveErr("Cannot upload media: missing course or account context.");
      return false;
    }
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
      addBlock(slideIndex, {
        type: "media",
        id: uid(),
        path,
        name: file.name,
        mime: file.type || "application/octet-stream",
        size: file.size,
        kind: kindOf(file.type || ""),
      });
      return true;
    } catch (e: any) {
      setSaveErr(
        String(e?.message ?? "Upload failed.").toLowerCase().includes("bucket")
          ? `Upload failed: storage bucket "${MEDIA_BUCKET}" not found — run the included SQL setup first.`
          : String(e?.message ?? "Upload failed.")
      );
      return false;
    }
  };

  /* Several files in a row, in order: each becomes a media block on the page. */
  const uploadMany = async (files: File[], slideIndex: number) => {
    if (!files.length || uploading) return;
    setUploading(true);
    setSaveErr(null);
    let added = 0;
    for (const file of files) {
      if (await uploadFile(file, slideIndex)) added += 1;
    }
    setUploading(false);
    if (added) {
      showPasteNotice(
        `${added} file${added === 1 ? "" : "s"} added as media on slide ${Math.max(0, Math.min(slideIndex, slides.length - 1)) + 1}.`
      );
    }
  };

  /* ---------------------------------- save ---------------------------------- */

  const allQuestions = slides.flatMap((s) =>
    s.blocks.filter((b): b is QuestionBlock => b.type === "question")
  );
  const questionCount = allQuestions.length;
  const autoCount = allQuestions.filter((q) => q.autoMark).length;
  const manualCount = questionCount - autoCount;
  /* Module questions cannot be dodged by the trainee; slide questions can. */
  const moduleQuestionCount = allQuestions.filter(isModuleQuestion).length;
  const slideQuestionCount = questionCount - moduleQuestionCount;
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
    if (imageUploads > 0) {
      setSaveErr("Pasted pictures are still being stored — save again in a moment.");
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
        // Question blocks carry their own answer key ("answer") + autoMark and
        // their scope ("slide" = may be dodged, "module" = must be answered).
        // `page` is the Layout setup the trainee page renders every page with.
        content: { slides, unlockNext, page } as AssignmentContent,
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
        if (!saving && !uploading && !loading && imageUploads === 0) void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSave, saving, uploading, loading, imageUploads]);

  /* --------------------------------- render --------------------------------- */

  const logoInitial = (business.name || "B").trim().charAt(0).toUpperCase();
  const activeIdx = Math.min(activeSlideIndex, Math.max(0, slides.length - 1));
  const activeSlide = slides[activeIdx];
  const selectControl: React.CSSProperties = { ...inputStyle, fontSize: 12, padding: "8px 10px", appearance: "none", cursor: "pointer" };

  return (
    <div style={{ width: "100%", minHeight: "100vh", background: C.bg, fontFamily: FONT, color: C.text }}>
      {/* ------------------------------- App bar ------------------------------ */}
      <div
        style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          height: 61,
          zIndex: 130,
          width: "100%",
          boxSizing: "border-box",
          background: "#ffffff",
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
          {!uploading && imageUploads > 0 && (
            <span style={{ ...TS.caption, color: C.orange, fontWeight: 700 }}>Storing {imageUploads} pasted picture{imageUploads === 1 ? "" : "s"}…</span>
          )}
          {saveSuccess && <span role="status" style={{ ...TS.caption, color: C.green, fontWeight: 700 }}>{saveSuccess}</span>}
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={saving || uploading || loading || imageUploads > 0}
            title="Save module (Ctrl+S)"
            style={{
              display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 8,
              minWidth: 112, height: 40, padding: "0 16px", border: "none", borderRadius: 9,
              background: saving || uploading || loading || imageUploads > 0 ? "#9bbce8" : "#185abd", color: "#fff",
              font: `700 13px ${FONT}`, cursor: saving || uploading || loading || imageUploads > 0 ? "default" : "pointer",
              boxShadow: "0 2px 6px rgba(24,90,189,.22)",
            }}
          >
            <span aria-hidden="true" style={{ fontSize: 16 }}>▣</span>
            {saving ? "Saving…" : assignmentId ? "Save" : "Create & save"}
          </button>

        </div>
      </div>
      <div aria-hidden="true" style={{ height: 61, width: "100%" }} />

      {/* -------------------------- Body: full width --------------------------- */}
      <div style={{ display: "flex", alignItems: "flex-start", gap: 0, width: "100%", maxWidth: "100%", minWidth: 0, boxSizing: "border-box", minHeight: "calc(100vh - 60px)" }}>
        <div aria-hidden="true" style={{ width: 252, flex: "0 0 252px" }} />
        <aside
          aria-label="Slide and content controls"
          style={{
            width: 252,
            flex: "0 0 252px",
            position: "fixed",
            top: 61,
            left: 0,
            zIndex: 90,
            height: "calc(100vh - 61px)",
            overflowY: "auto",
            boxSizing: "border-box",
            padding: "22px 14px 28px",
            background: "#FFFFFF",
            borderRight: `1px solid ${C.sep}`,
          }}
        >
          <div style={{ ...TS.micro, color: C.sub, padding: "0 8px", marginBottom: 10 }}>Document slides</div>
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
            <span style={{ fontSize: 18, lineHeight: 1 }}>＋</span> Add slide
          </button>

          <div style={{ ...TS.micro, color: C.sub, padding: "0 8px", margin: "22px 0 9px" }}>
            Slides · {slides.length}
          </div>
          {slides.length === 0 ? (
            <div style={{ padding: "12px 9px", color: C.sub, fontSize: 12, lineHeight: 1.5 }}>
              Your document slides will appear here. Add a slide to begin.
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
                        {pageOrientation(page, slide)} · {slide.blocks.length} item{slide.blocks.length === 1 ? "" : "s"}
                        {slide.orientation ? " · own orientation" : ""}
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
              <select value={status} onChange={(e) => setStatus(e.target.value)} style={selectControl}>
                <option value="published">Published</option>
                <option value="draft">Draft</option>
              </select>
            </div>
            <div>
              <FieldLabel>Next module unlocks</FieldLabel>
              <select value={unlockNext} onChange={(e) => setUnlockNext(e.target.value as "completed" | "any")} style={selectControl}>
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
                value={activeSlide?.title ?? ""}
                onChange={(e) => setSlide(activeIdx, (slide) => ({ ...slide, title: e.target.value }))}
                placeholder={`Slide ${activeIdx + 1} heading`}
                aria-label={`Slide ${activeIdx + 1} heading`}
                style={{ ...inputStyle, fontSize: 12, padding: "9px 10px" }}
                onFocus={(e) => focusBorder(true, e)}
                onBlur={(e) => focusBorder(false, e)}
              />
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8, marginBottom: 8 }}>
                {pageOrientation(page, activeSlide) === "landscape" ? (
                  <span title="Landscape" style={{ display: "inline-flex", color: "#5f6368" }}><IconLandscape /></span>
                ) : (
                  <span title="Portrait" style={{ display: "inline-flex", color: "#5f6368" }}><IconPortrait /></span>
                )}
                <select
                  aria-label="Orientation of the selected slide"
                  value={activeSlide.orientation ?? ""}
                  onChange={(e) => {
                    const v = e.target.value as PageOrientation | "";
                    setSlide(activeIdx, (s) => {
                      if (!v) {
                        const copy = { ...s };
                        delete copy.orientation;
                        return copy;
                      }
                      return { ...s, orientation: v };
                    });
                  }}
                  style={{ ...selectControl, flex: 1 }}
                >
                  <option value="">Module default ({page.orientation})</option>
                  <option value="portrait">Portrait</option>
                  <option value="landscape">Landscape</option>
                </select>
              </div>
              <div style={{ display: "flex", gap: 6, marginTop: 2 }}>
                <button type="button" title="Move slide up" disabled={activeIdx <= 0} onClick={() => moveSlide(activeIdx, -1)} style={{ ...{ background: C.bg, color: C.text, border: "none", borderRadius: 9, padding: "8px 10px", font: `600 11px ${FONT}`, cursor: "pointer" }, flex: 1, padding: "8px 4px", opacity: activeIdx <= 0 ? .4 : 1 }}>↑ Move up</button>
                <button type="button" title="Move slide down" disabled={activeIdx >= slides.length - 1} onClick={() => moveSlide(activeIdx, 1)} style={{ ...{ background: C.bg, color: C.text, border: "none", borderRadius: 9, padding: "8px 10px", font: `600 11px ${FONT}`, cursor: "pointer" }, flex: 1, padding: "8px 4px", opacity: activeIdx >= slides.length - 1 ? .4 : 1 }}>↓ Move down</button>
              </div>
              <button type="button" onClick={() => removeSlide(activeIdx)} style={{ ...{ background: C.bg, color: C.text, border: "none", borderRadius: 9, padding: "8px 10px", font: `600 11px ${FONT}`, cursor: "pointer" }, width: "100%", marginTop: 7, color: C.red, background: "rgba(255,59,48,.08)" }}>Delete selected slide</button>
            </div>
          ) : (
            <div style={{ padding: "0 8px", color: C.sub, fontSize: 11.5 }}>Create a slide to access its settings.</div>
          )}

          {/* Content insertion and saving are intentionally kept in the main
              Word-style ribbon/header only. The sidebar is for page navigation
              and document/module settings, avoiding duplicate controls. */}
        </aside>

        <main style={{ flex: "1 1 0%", width: 0, maxWidth: "100%", minWidth: 0, boxSizing: "border-box", padding: "0 0 96px", background: "#f3f4f6" }}>
        <style>{`
          ${DOC_CSS}
          [data-rich-editor="true"]:empty:before{content:attr(data-placeholder);color:#9aa0a6;pointer-events:none}
          [data-document-page]{print-color-adjust:exact;-webkit-print-color-adjust:exact}
          @page { size: ${pagePrintSize(page.size, page.orientation)}; margin: 12mm; }
          @page portrait { size: ${pagePrintSize(page.size, "portrait")}; margin: 12mm; }
          @page landscape { size: ${pagePrintSize(page.size, "landscape")}; margin: 12mm; }
          @media print {
            body { background: #fff !important; }
            [data-document-page] {
              box-shadow: none !important; border: 0 !important; margin: 0 auto !important;
              width: 100% !important; aspect-ratio: auto !important;
              break-after: page; page-break-after: always;
            }
          }
        `}</style>
        <div style={{ position: "fixed", top: 61, left: 252, zIndex: 100, isolation: "isolate", width: "calc(100vw - 252px)", maxWidth: "calc(100vw - 252px)", minWidth: 0, boxSizing: "border-box", background: "#ffffff", borderBottom: "1px solid #dfe3e8", boxShadow: "0 2px 8px rgba(0,0,0,.04)" }}>
          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 4, width: "100%", maxWidth: "100%", minWidth: 0, boxSizing: "border-box", padding: "8px 20px 0", borderBottom: "1px solid #edf0f3" }}>
            {(["Home", "Insert", "Layout", "Review", "View"] as const).map((tab) => (
              <button key={tab} type="button" onClick={() => setRibbonTab(tab)} style={{ border: 0, borderBottom: ribbonTab === tab ? "3px solid #185abd" : "3px solid transparent", background: "transparent", color: ribbonTab === tab ? "#185abd" : "#3c4043", padding: "9px 14px 10px", font: `600 13px ${FONT}`, cursor: "pointer" }}>{tab}</button>
            ))}
            <span style={{ marginLeft: "auto", flex: "0 1 auto", whiteSpace: "nowrap", color: "#6b7280", fontSize: 12, paddingBottom: 8 }}>Document editor</span>
          </div>
          <div style={{ minHeight: 74, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", width: "100%", maxWidth: "100%", minWidth: 0, boxSizing: "border-box", padding: "10px 20px" }}>
            {ribbonTab === "Home" && <>
              <button type="button" onClick={openPasteDialog} disabled={loading} title="Choose how clipboard content goes in: keep the original design, plain text, pictures only, or files as media" style={{ ...ribbonButton, display: "inline-flex", alignItems: "center", gap: 6, border: "1px solid #c6daf3", background: "#f4f8fd" }}>
                <IconClipboard /> Paste special…
              </button>
              <span style={{ flex: "1 1 260px", minWidth: 0, fontSize: 12, color: "#5f6368" }}>
                Ctrl+V in the text keeps the original design · Ctrl+Shift+V pastes plain text
              </span>
              <span style={{ width: 1, height: 34, background: "#e5e7eb", margin: "0 4px" }} />
              <select aria-label="Text style" onChange={(e) => runEditorCommand("formatBlock", e.target.value)} defaultValue="P" style={{ height: 34, border: "1px solid #dadce0", borderRadius: 5, padding: "0 8px", background: "#fff", minWidth: 116 }}>
                <option value="P">Normal</option><option value="H1">Heading 1</option><option value="H2">Heading 2</option><option value="H3">Heading 3</option><option value="BLOCKQUOTE">Quote</option>
              </select>
              <select aria-label="Font family" onChange={(e) => runEditorCommand("fontName", e.target.value)} defaultValue="Arial" style={{ height: 34, border: "1px solid #dadce0", borderRadius: 5, padding: "0 8px", background: "#fff", width: 140 }}>
                <option>Arial</option><option>Calibri</option><option>Cambria</option><option>Georgia</option><option>Times New Roman</option><option>Verdana</option><option>Courier New</option><option>Aptos</option>
              </select>
              <select aria-label="Font size" onMouseDown={rememberEditorSelection} onKeyDown={rememberEditorSelection} onChange={(e) => { runEditorCommand("fontSize", e.target.value); e.currentTarget.blur(); }} defaultValue="3" style={{ height: 34, border: "1px solid #dadce0", borderRadius: 5, padding: "0 8px", background: "#fff", width: 66 }}>
                <option value="1">10</option><option value="2">13</option><option value="3">16</option><option value="4">18</option><option value="5">24</option><option value="6">32</option><option value="7">48</option>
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
              <button type="button" draggable title="Drag the horizontal line onto a page, or click to insert it on the selected slide" onDragStart={(e) => { e.dataTransfer.setData("application/x-medstat-block", "divider"); e.dataTransfer.effectAllowed = "copy"; }} onClick={() => addSidebarBlock("divider")} style={{ ...ribbonButton, display: "inline-flex", alignItems: "center", gap: 7, cursor: "grab", border: "1px dashed #9aa0a6", background: "#fff" }}><span aria-hidden="true" style={{ display: "inline-flex", width: 29, height: 22, alignItems: "center", justifyContent: "center", border: "1px solid #c9cdd3", borderRadius: 4, color: "#3c4043", fontSize: 18, lineHeight: 1 }}>━</span> Horizontal line <span style={{ fontSize: 10, color: C.sub }}>↕ drag</span></button>
              <button type="button" onClick={() => addSlide()} title="Insert a new document page" style={ribbonButton}>▤ Page break</button>
              <button type="button" onClick={() => addSidebarBlock("slideQuestion")} title="A checkpoint on this page. The trainee may dodge it (skip it and still submit)." style={ribbonButton}>? Slide question</button>
              <button type="button" onClick={() => addSidebarBlock("moduleQuestion")} title="Cannot be dodged: the trainee must answer it before submitting the module." style={{ ...ribbonButton, border: "1px solid #f0cf9a", background: "#fffaf0" }}>? Module question</button>
              <button type="button" onClick={pickFiles} disabled={uploading} title="Pictures, video, audio, PDF or documents — several at once; each becomes a media block on the selected slide. You can also drop files on a page or paste copied files." style={{ ...ribbonButton, display: "inline-flex", alignItems: "center", gap: 6, opacity: uploading ? 0.6 : 1, cursor: uploading ? "default" : "pointer" }}><IconUpload /> Picture / Media</button>
              <button type="button" onClick={() => runEditorCommand("createLink", window.prompt("Enter link URL") || "")} style={ribbonButton}>↗ Link</button>
            </>}
            {ribbonTab === "Layout" && <>
              <span style={{ fontSize: 12, color: "#5f6368", fontWeight: 700, marginRight: 2 }}>Module pages</span>
              <Segmented
                value={page.orientation}
                onChange={(orientation) => setPage((p) => ({ ...p, orientation }))}
                options={[{ key: "portrait", label: "Portrait" }, { key: "landscape", label: "Landscape" }]}
              />
              <Segmented
                value={page.margin}
                onChange={(margin) => setPage((p) => ({ ...p, margin }))}
                options={[{ key: "narrow", label: "Narrow margins" }, { key: "normal", label: "Normal margins" }, { key: "wide", label: "Wide margins" }]}
              />
              <select aria-label="Paper size" value={page.size} onChange={(e) => setPage((p) => ({ ...p, size: e.target.value as PageSize }))} style={{ ...ribbonSelect, minWidth: 74 }}>
                <option value="A4">A4</option>
                <option value="Letter">Letter</option>
                <option value="A3">A3</option>
              </select>
              <span style={{ width: 1, height: 34, background: "#e5e7eb", margin: "0 4px" }} />
              <span style={{ fontSize: 12, color: "#5f6368", fontWeight: 700, marginRight: 2 }}>Selected page</span>
              <select
                aria-label="Orientation of the selected slide"
                value={activeSlide?.orientation ?? ""}
                disabled={!activeSlide}
                onChange={(e) => {
                  const v = e.target.value as PageOrientation | "";
                  setSlide(activeIdx, (s) => {
                    if (!v) {
                      const copy = { ...s };
                      delete copy.orientation;
                      return copy;
                    }
                    return { ...s, orientation: v };
                  });
                }}
                style={{ ...ribbonSelect, minWidth: 200 }}
              >
                <option value="">Use module default ({page.orientation})</option>
                <option value="portrait">Portrait</option>
                <option value="landscape">Landscape</option>
              </select>
              <span style={{ fontSize: 12, color: "#5f6368" }}>
                Every slide uses {pageSizeLabel(page.size)} {page.orientation} unless it has its own orientation
                {activeSlide?.orientation ? ` — slide ${activeIdx + 1} is ${activeSlide.orientation}` : ""}
              </span>
            </>}
            {ribbonTab === "Review" && <>
              <button type="button" onClick={() => window.print()} style={ribbonButton}>Print / Save PDF</button>
              <span style={{ fontSize: 12, color: "#5f6368" }}>
                {questionCount === 0
                  ? "Review content before publishing. Questions and answer keys are managed below each slide."
                  : `${moduleQuestionCount} module question${moduleQuestionCount === 1 ? "" : "s"} (must answer) · ${slideQuestionCount} slide question${slideQuestionCount === 1 ? "" : "s"} (trainee may dodge) · ${autoCount} auto-marked.`}
              </span>
            </>}
            {ribbonTab === "View" && <>
              <button type="button" onClick={() => document.querySelector("[data-document-page]")?.scrollIntoView({ behavior: "smooth" })} style={ribbonButton}>First slide</button>
              <span style={{ fontSize: 12, color: "#5f6368" }}>{pageSizeLabel(page.size)} {page.orientation} slide view · {slides.length} slide{slides.length === 1 ? "" : "s"} · margins: {page.margin}</span>
            </>}
          </div>
        </div>
        <div aria-hidden="true" style={{ height: 145 }} />
        <div style={{ padding: "24px clamp(18px, 3vw, 42px) 96px" }}>
        <div style={{ ...TS.micro, color: C.sub, marginBottom: 6, maxWidth: 816, marginLeft: "auto", marginRight: "auto" }}>
          {assignmentId ? "Editing module" : "New module"}
        </div>
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", flexWrap: "wrap", gap: 8, marginBottom: 22 }}>
          <h1 style={{ ...TS.title, fontSize: 26, margin: 0, color: "#202124" }}>{title || "Untitled document"}</h1>
          <span style={{ ...TS.caption, color: C.sub }}>
            {slides.length} slide{slides.length === 1 ? "" : "s"} · {pageSizeLabel(page.size)} {page.orientation}
            {questionCount > 0 && (
              <>
                {" · "}
                {questionCount} question{questionCount === 1 ? "" : "s"}
                {" · "}
                <span style={{ color: "#8a5300", fontWeight: 700 }}>{moduleQuestionCount} must answer</span>
                {" / "}
                <span style={{ color: C.blue, fontWeight: 700 }}>{slideQuestionCount} may dodge</span>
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
          <div role="alert" style={{ background: "rgba(255,59,48,0.10)", border: "1px solid rgba(255,59,48,0.35)", color: C.red, borderRadius: 12, padding: "12px 16px", fontSize: 14, fontWeight: 600, marginBottom: 16, display: "flex", gap: 10, alignItems: "flex-start" }}>
            <span style={{ flex: 1 }}>{saveErr}</span>
            <button type="button" onClick={() => setSaveErr(null)} aria-label="Dismiss" style={{ border: "none", background: "transparent", color: C.red, cursor: "pointer", fontSize: 16, lineHeight: 1, padding: 0 }}>×</button>
          </div>
        )}
        {saveErr === null && pasteNotice && (
          <div role="status" style={{ background: "rgba(0,122,255,0.06)", border: "1px solid rgba(0,122,255,0.25)", color: "#185abd", borderRadius: 12, padding: "11px 16px", fontSize: 13.5, fontWeight: 600, marginBottom: 16, display: "flex", gap: 10, alignItems: "center" }}>
            <span style={{ flex: 1 }}>{pasteNotice}</span>
            <button type="button" onClick={() => setPasteNotice(null)} aria-label="Dismiss" style={{ border: "none", background: "transparent", color: "#185abd", cursor: "pointer", fontSize: 16, lineHeight: 1, padding: 0 }}>×</button>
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
                  Slides are numbered automatically. Add learning material, paste from Word, PowerPoint or PDF, or insert media and questions.
                </div>
                <div style={{ ...TS.caption, color: C.blue, fontWeight: 700 }}>
                  Use “Add slide” in the left sidebar to begin.
                </div>
              </div>
            )}

            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              {slides.map((slide, si) => {
                const orientation = pageOrientation(page, slide);
                return (
                <div
                  key={slide.id}
                  id={`assignment-slide-${si}`}
                  data-document-page="true"
                  onClick={() => setActiveSlideIndex(si)}
                  onDragOver={(e) => {
                    const types = Array.from(e.dataTransfer.types);
                    if (types.includes("application/x-medstat-block") || types.includes("Files")) {
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "copy";
                      if (types.includes("application/x-medstat-block")) setDividerDragOver(si);
                    }
                  }}
                  onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDividerDragOver(null); }}
                  onDrop={(e) => {
                    const kind = e.dataTransfer.getData("application/x-medstat-block");
                    if (kind === "divider") {
                      e.preventDefault();
                      insertDividerAtEnd(si);
                    } else if (e.dataTransfer.files && e.dataTransfer.files.length) {
                      e.preventDefault();
                      void uploadMany(Array.from(e.dataTransfer.files), si);
                    }
                    setDividerDragOver(null);
                  }}
                  style={{
                    ...pageFrameStyle(page, slide),
                    margin: "0 auto 28px",
                    /* Prints on its own sheet, in its own orientation. */
                    page: orientation,
                    fontFamily: FONT,
                    background: "#fff",
                    outline: dividerDragOver === si ? "3px dashed #007AFF" : "none",
                    outlineOffset: 4,
                    border: `1px solid ${activeSlideIndex === si ? "#9bbce8" : "#d8dce3"}`,
                    borderRadius: 4,
                    boxShadow: activeSlideIndex === si ? "0 0 0 2px rgba(0,122,255,.10), 0 8px 28px rgba(0,0,0,.10)" : "0 4px 18px rgba(20,35,60,.08)",
                    scrollMarginTop: 82,
                  }}
                >
                  {/* Quiet page controls */}
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 5, marginBottom: 22, opacity: 0.62 }}>
                    {dividerDragOver === si && <span style={{ color: C.blue, fontSize: 11, fontWeight: 700, marginRight: "auto" }}>Drop to insert a divider or add media on this slide</span>}
                    <span style={{ ...TS.caption, color: C.sub, marginRight: "auto" }}>
                      Slide {si + 1}{slide.orientation ? ` · ${orientation} (own orientation)` : ""}
                    </span>
                    <MiniIconBtn title="Move slide up" onClick={() => moveSlide(si, -1)} disabled={si === 0}><IconArrowUp /></MiniIconBtn>
                    <MiniIconBtn title="Move slide down" onClick={() => moveSlide(si, 1)} disabled={si === slides.length - 1}><IconArrowDown /></MiniIconBtn>
                    <MiniIconBtn title="Delete slide" danger onClick={() => removeSlide(si)}><IconTrash /></MiniIconBtn>
                  </div>

                  <input
                    value={slide.title}
                    onChange={(e) => setSlide(si, (s) => ({ ...s, title: e.target.value }))}
                    placeholder={`Slide ${si + 1} heading`}
                    aria-label={`Slide ${si + 1} heading`}
                    style={{ ...inputStyle, marginBottom: 22, border: "none", borderBottom: "1px solid #e6e8eb", borderRadius: 0, background: "transparent", fontSize: 28, fontWeight: 700, padding: "8px 0", color: "#202124" }}
                    onFocus={(e) => focusBorder(true, e)}
                    onBlur={(e) => focusBorder(false, e)}
                  />

                  {/* Blocks */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
                    {slide.blocks.map((block) => {
                      if (block.type === "text") {
                        const lvl = block.level ?? "body";
                        return (
                          <div key={block.id} style={{ position: "relative", margin: "0 0 18px", padding: "2px 0" }}>
                            <div contentEditable={false} style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 8, opacity: 0.72, marginBottom: 3, flexWrap: "wrap" }}>
                              <span style={{ ...TS.micro, color: C.sub, marginRight: 4 }}>{lvl === "body" ? "Paragraph" : `Heading ${lvl.slice(1)}`}</span>
                              <StyleBar block={block} onChange={(patch) => updateBlock(si, block.id, patch)} />
                              <MiniIconBtn title="Remove text" danger onClick={() => removeBlock(si, block.id)}><IconTrash /></MiniIconBtn>
                            </div>
                            <RichTextField
                              value={block.text}
                              onChange={(html) => updateBlock(si, block.id, { text: html })}
                              onFocus={(el) => {
                                lastRichEditorRef.current = el;
                                lastRichTargetRef.current = { si, blockId: block.id };
                                rememberEditorSelection();
                              }}
                              editorRef={(el) => { richEditorRefs.current[block.id] = el; }}
                              onPasteRich={(e) => handleRichPaste(e, si, block.id)}
                              placeholder={lvl === "body" ? "Start writing, or paste from Word, PowerPoint or a PDF…" : "Enter heading…"}
                              style={textBlockStyle(block)}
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
                              <span style={{ ...TS.caption, color: C.sub, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 220 }}>
                                {block.name} · {formatBytes(block.size)}
                              </span>
                              <div style={{ flex: 1 }} />
                              <MiniIconBtn title="Remove media" danger onClick={() => removeBlock(si, block.id)}>
                                <IconTrash />
                              </MiniIconBtn>
                            </div>
                            {block.kind === "image" && (
                              <img src={url} alt={block.name} style={{ width: "100%", maxHeight: 280, objectFit: "contain", borderRadius: 10, display: "block" }} />
                            )}
                            {block.kind === "video" && (
                              <video src={url} controls playsInline preload="metadata" style={{ width: "100%", borderRadius: 10, display: "block", background: "#000" }} />
                            )}
                            {block.kind === "audio" && (
                              <audio src={url} controls preload="metadata" style={{ width: "100%", display: "block" }} />
                            )}
                            {block.kind === "pdf" && (
                              /* Compact preview — the trainee's viewer fills
                                 the screen edge-to-edge. */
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
                            <BlockTag tone={isModuleQuestion(block) ? "purple" : "green"}>
                              {isModuleQuestion(block) ? "Module question" : "Slide question"}
                            </BlockTag>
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
                            aria-label="Question"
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
                                background: C.card,
                                border: `1px solid ${C.sep}`,
                                borderRadius: 10,
                                padding: "12px 14px",
                                minHeight: 47,
                                boxSizing: "border-box",
                              }}
                            >
                              <ScopePicker
                                scope={block.scope}
                                onChange={(scope) => updateBlock(si, block.id, { scope, required: scope === "module" })}
                              />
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
                                    aria-label="Minimum number of key terms"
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
                                        aria-label={`Accepted answer ${ai + 1}`}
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
                );
              })}
            </div>

            {/* Hidden media input: several files at once */}
            <input
              ref={fileRef}
              type="file"
              multiple
              accept="image/*,audio/*,video/*,.pdf,.doc,.docx,.ppt,.pptx,.txt"
              style={{ display: "none" }}
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = "";
                void uploadMany(files, targetSlideRef.current);
              }}
            />
          </>
        )}
        </div>
        </main>
      </div>

      {pasteDialogOpen && (
        <PasteSpecialDialog
          initialCapture={pasteDialogCapture}
          pageNumber={Math.min(pasteDialogTargetRef.current.si, Math.max(0, slides.length - 1)) + 1}
          onPaste={pasteFromDialog}
          onClose={() => setPasteDialogOpen(false)}
        />
      )}
    </div>
  );
}
