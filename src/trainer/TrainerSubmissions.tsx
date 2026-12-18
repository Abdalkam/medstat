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

/* ============================ auto-mark engine ============================= */
/* Everything between ENGINE:BEGIN and ENGINE:END is pure logic — no React, no
   supabase — so it can be lifted out and unit-tested as-is. It reads the answer
   key the trainer authored in AssignmentBuilder (block.answer + block.autoMark,
   stored inside content jsonb) and marks a submission's answers.

   Submission answers jsonb layout:
     { [questionId]: answer,                       // the trainee's raw answer
       _auto?:  { [qid]: { mark, reason, at } },   // system marks (persisted on save)
       _marks?: { [qid]: "tick" | "cross" } }      // trainer marks (override _auto)
   A question's effective mark = trainer mark if present, else the auto mark. */

/* ENGINE:BEGIN */

type QuestionKind = "short" | "long" | "single" | "multi";
type Mark = "tick" | "cross";
type AnswerValue = string | string[];

/* How a text answer is compared with the accepted answers. */
type TextMatchMode = "exact" | "contains" | "keywords";

/* The trainer's answer key for one question (authored in the builder). */
interface AnswerKeyEntry {
  singleCorrect?: string;
  multiCorrect?: string[];
  accepted?: string[];
  matchMode?: TextMatchMode;
  minKeywords?: number;
  feedback?: string;
}

interface QuestionBlock {
  id: string;
  prompt: string;
  kind: QuestionKind;
  options: string[];
  required: boolean;
  /** true = system auto-marks; false = trainer marks by hand. */
  autoMark: boolean;
  /** Per-question weight. */
  marks: number;
  /** The answer key (trainer-authored). */
  answer?: AnswerKeyEntry;
}

interface AutoMarkResult {
  marked: boolean;
  mark?: Mark;
  reason?: string;
}

/* One persisted auto result: which mark the system gave and why. */
interface AutoMarkRecord {
  mark: Mark;
  reason: string;
  at?: string;
}
type AutoMap = Record<string, AutoMarkRecord>;
type MarkMap = Record<string, Mark>;

/* The answers blob: { [questionId]: answer } plus the two control maps under
   reserved keys. TypeScript requires every named property to be assignable to
   the index signature, so the signature has to admit the control maps too —
   use rawAnswerOf() for a typed read of a trainee's answer. */
interface SubmissionAnswers {
  [qid: string]: AnswerValue | AutoMap | MarkMap | undefined;
  _auto?: AutoMap;
  _marks?: MarkMap;
}

/* Typed read of ONE trainee's answer (never the control maps). */
function rawAnswerOf(
  answers: SubmissionAnswers | null | undefined,
  qid: string
): AnswerValue | undefined {
  const v = answers?.[qid];
  return typeof v === "string" || Array.isArray(v) ? v : undefined;
}

/* Lower-case, collapse whitespace, trim. All comparisons go through this so
   casing and stray spaces never cause a false "wrong". */
function norm(s: string): string {
  return String(s ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/* Split text into lower-case alphanumeric word tokens (order-independent). */
function tokens(s: string): Set<string> {
  return new Set(
    String(s ?? "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
  );
}

/* An accepted entry is "mentioned" when every word of it appears in the
   answer's token set — so "atrial enlargement" matches a sentence containing
   both words anywhere. */
function entryMatchesTokens(entry: string, textTokens: Set<string>): boolean {
  const et = tokens(entry);
  if (et.size === 0) return false;
  for (const w of et) {
    if (!textTokens.has(w)) return false;
  }
  return true;
}

function isAnswered(v: AnswerValue | undefined): boolean {
  if (Array.isArray(v)) return v.length > 0;
  return typeof v === "string" && v.trim().length > 0;
}

function answerToText(v: AnswerValue | undefined): string {
  if (Array.isArray(v)) return v.join(", ");
  return typeof v === "string" ? v : "";
}

/**
 * Auto-mark one question against its answer key.
 * Returns { marked: false } when the question is not auto-marked (the trainer
 * kept it) or the key is incomplete — in both cases the trainer marks it.
 */
function autoMarkQuestion(q: QuestionBlock, answer: AnswerValue | undefined): AutoMarkResult {
  const entry = q.answer;
  if (!q.autoMark) return { marked: false, reason: "Trainer marks this question" };
  if (!entry) return { marked: false, reason: "No answer key set — trainer marks" };

  if (q.kind === "single") {
    const correct = entry.singleCorrect;
    if (!correct) return { marked: false, reason: "No correct option set — trainer marks" };
    const chosen = Array.isArray(answer) ? answer[0] : answer;
    if (!isAnswered(chosen)) return { marked: true, mark: "cross", reason: "No answer given" };
    const ok = typeof chosen === "string" && norm(chosen) === norm(correct);
    return {
      marked: true,
      mark: ok ? "tick" : "cross",
      reason: ok ? "Correct option selected" : "Wrong option selected",
    };
  }

  if (q.kind === "multi") {
    const correct = (entry.multiCorrect ?? []).map(norm).filter(Boolean);
    if (correct.length === 0) return { marked: false, reason: "No correct options set — trainer marks" };
    const chosen = (Array.isArray(answer) ? answer : answer != null ? [answer] : [])
      .map((s) => norm(String(s)))
      .filter(Boolean);
    if (chosen.length === 0) return { marked: true, mark: "cross", reason: "No answer given" };
    const chosenSet = new Set(chosen);
    const correctSet = new Set(correct);
    const allCorrect = correct.every((c) => chosenSet.has(c));
    const noExtra = chosen.every((c) => correctSet.has(c));
    const ok = allCorrect && noExtra;
    return {
      marked: true,
      mark: ok ? "tick" : "cross",
      reason: ok
        ? "All correct options selected, none extra"
        : "Selection incomplete or includes a wrong option",
    };
  }

  // short / long (text)
  const accepted = (entry.accepted ?? []).filter(Boolean);
  if (accepted.length === 0) return { marked: false, reason: "No accepted answers set — trainer marks" };
  const text = typeof answer === "string" ? answer : Array.isArray(answer) ? answer.join(" ") : "";
  const nText = norm(text);
  if (!nText) return { marked: true, mark: "cross", reason: "No answer given" };

  const mode: TextMatchMode = entry.matchMode ?? "keywords";

  if (mode === "exact") {
    const ok = accepted.some((a) => norm(a) === nText);
    return { marked: true, mark: ok ? "tick" : "cross", reason: ok ? "Exact match" : "No exact match" };
  }

  if (mode === "contains") {
    const hit = accepted.find((a) => nText.includes(norm(a)));
    return {
      marked: true,
      mark: hit ? "tick" : "cross",
      reason: hit ? `Contains "${hit}"` : "Required phrase missing",
    };
  }

  // keywords: count how many accepted entries are mentioned in the answer;
  // tick when at least minKeywords of them are (default: all of them).
  const textTokens = tokens(text);
  const hits = accepted.filter((a) => entryMatchesTokens(a, textTokens));
  const min = Math.max(1, entry.minKeywords ?? accepted.length);
  const ok = hits.length >= min;
  return {
    marked: true,
    mark: ok ? "tick" : "cross",
    reason: ok
      ? `${hits.length} keyword(s) matched`
      : `Only ${hits.length}/${min} required keywords matched`,
  };
}

/** Trainer override wins; otherwise the stored/system mark applies. */
function effectiveMark(qid: string, answers: SubmissionAnswers | null | undefined): Mark | null {
  const a = answers ?? ({} as SubmissionAnswers);
  const manual = a._marks?.[qid];
  if (manual === "tick" || manual === "cross") return manual;
  const auto = a._auto?.[qid];
  if (auto?.mark === "tick" || auto?.mark === "cross") return auto.mark;
  return null;
}

/** Compute the auto results for every auto-markable question. */
function buildAutoMarks(questions: QuestionBlock[], answers: SubmissionAnswers): AutoMap {
  const out: AutoMap = {};
  const at = new Date().toISOString();
  for (const q of questions) {
    const res = autoMarkQuestion(q, rawAnswerOf(answers, q.id));
    if (res.marked && res.mark) {
      out[q.id] = { mark: res.mark, reason: res.reason ?? "", at };
    }
  }
  return out;
}

/** The auto result for a question: prefer what was stored on the submission
 *  (answers._auto); if missing (submission predates auto-marking), compute it
 *  on the fly from the answer key. undefined = not auto-marked. */
function autoOf(
  q: QuestionBlock,
  answer: AnswerValue | undefined,
  stored: { mark: Mark; reason: string } | undefined
): { mark: Mark; reason: string } | undefined {
  if (stored) return stored;
  if (!q.autoMark || !q.answer) return undefined;
  const r = autoMarkQuestion(q, answer);
  if (r.marked && r.mark) return { mark: r.mark, reason: r.reason ?? "" };
  return undefined;
}

/** Weighted score over the TOTAL weight (ungraded questions count as wrong),
 *  matching the original "ticks / total" semantics but with per-question marks. */
function computeScore(
  questions: QuestionBlock[],
  answers: SubmissionAnswers | null | undefined
): { score: number; ticks: number; total: number; gradedWeight: number; totalWeight: number } {
  if (questions.length === 0) {
    return { score: 0, ticks: 0, total: 0, gradedWeight: 0, totalWeight: 0 };
  }
  let ticks = 0;
  let gradedWeight = 0;
  let totalWeight = 0;
  let tickWeight = 0;
  for (const q of questions) {
    const w = q.marks > 0 ? q.marks : 1;
    totalWeight += w;
    const m = effectiveMark(q.id, answers);
    if (m) {
      gradedWeight += w;
      if (m === "tick") {
        ticks += 1;
        tickWeight += w;
      }
    }
  }
  const score = totalWeight > 0 ? Math.round((tickWeight / totalWeight) * 100) : 0;
  return { score, ticks, total: questions.length, gradedWeight, totalWeight };
}

/** Every question has an effective mark (auto or trainer). */
function isFullyGraded(questions: QuestionBlock[], answers: SubmissionAnswers | null | undefined): boolean {
  if (questions.length === 0) return true;
  return questions.every((q) => effectiveMark(q.id, answers) != null);
}

/** Strip the internal control keys, leaving only { questionId: answer }. */
function rawAnswers(answers: any): Record<string, AnswerValue> {
  const out: Record<string, AnswerValue> = {};
  if (!answers || typeof answers !== "object") return out;
  for (const [k, v] of Object.entries(answers)) {
    if (k === "_auto" || k === "_marks") continue;
    out[k] = v as AnswerValue;
  }
  return out;
}

/** Tolerant read of one raw question block (from content jsonb). */
function normalizeQuestion(raw: any): QuestionBlock | null {
  if (!raw || typeof raw !== "object" || raw.type !== "question") return null;
  const kind: QuestionKind = (["short", "long", "single", "multi"] as QuestionKind[]).includes(raw.kind)
    ? raw.kind
    : "long";
  const answerRaw = raw.answer && typeof raw.answer === "object" ? raw.answer : {};
  const answer: AnswerKeyEntry = {};
  if (typeof answerRaw.singleCorrect === "string" && answerRaw.singleCorrect) answer.singleCorrect = answerRaw.singleCorrect;
  if (Array.isArray(answerRaw.multiCorrect)) {
    const list = answerRaw.multiCorrect.map(String).filter(Boolean);
    if (list.length) answer.multiCorrect = list;
  }
  if (Array.isArray(answerRaw.accepted)) {
    const list = answerRaw.accepted.map(String).filter(Boolean);
    if (list.length) answer.accepted = list;
  }
  if (answerRaw.matchMode === "exact" || answerRaw.matchMode === "contains" || answerRaw.matchMode === "keywords") {
    answer.matchMode = answerRaw.matchMode;
  }
  if (typeof answerRaw.minKeywords === "number" && answerRaw.minKeywords > 0) answer.minKeywords = answerRaw.minKeywords;
  if (typeof answerRaw.feedback === "string" && answerRaw.feedback) answer.feedback = answerRaw.feedback;
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : `q-${Math.random().toString(36).slice(2)}`,
    prompt: typeof raw.prompt === "string" ? raw.prompt : "",
    kind,
    options: Array.isArray(raw.options) ? raw.options.map(String) : [],
    required: raw.required !== false,
    autoMark: typeof raw.autoMark === "boolean" ? raw.autoMark : kind === "single" || kind === "multi",
    marks: typeof raw.marks === "number" && raw.marks > 0 ? raw.marks : 1,
    answer: Object.keys(answer).length ? answer : undefined,
  };
}

/** Flatten all question blocks out of the content (preserving slide order). */
function parseQuestions(content: any): QuestionBlock[] {
  const slides: any[] = content && Array.isArray(content.slides) ? content.slides : [];
  return slides.flatMap((s: any) => {
    const blocks: any[] = Array.isArray(s?.blocks) ? s.blocks : [];
    return blocks
      .map(normalizeQuestion)
      .filter((b: QuestionBlock | null): b is QuestionBlock => b !== null);
  });
}

/* ENGINE:END */

/* PostgREST hides a missing (or role-invisible) column behind a cryptic
   "Could not find the 'x' column ... in the schema cache" message — point
   the trainer at the SQL file that adds the grading columns. */
function schemaHint(msg: string): string {
  return /could not find the .* column/i.test(msg)
    ? `${msg} — run setup_submissions.sql (it adds the missing columns).`
    : msg;
}

/* ================================= types ================================== */

interface AssignmentRow {
  id: string;
  title: string;
  passmark: number;
  course_id: string | null;
  content: { slides: { id: string; title: string; blocks: any[] }[] } | null;
}

interface SubRow {
  id: string;
  user_id: string | null;
  answers: any; // jsonb: { [qid]: answer, _auto?, _marks? }
  submitted_at: string | null;
  graded_at: string | null;
  grade: number | null;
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

function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString(undefined, {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

function extractMarks(answers: any): Record<string, Mark> {
  const raw = (answers as any)?._marks;
  const clean: Record<string, Mark> = {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) {
      if (v === "tick" || v === "cross") clean[k] = v;
    }
  }
  return clean;
}

/* ================================= icons ================================== */

const IconChevronLeft = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M15 18l-6-6 6-6" />
  </svg>
);

const IconCheck = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
    <path d="M20 6L9 17l-5-5" />
  </svg>
);

const IconCross = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
    <path d="M18 6L6 18M6 6l12 12" />
  </svg>
);

const IconClock = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3 2" />
  </svg>
);

const IconBolt = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" />
  </svg>
);

/* ============================== small pieces ============================== */

function StatusPill({ graded, grade }: { graded: boolean; grade: number | null }) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        background: graded ? "rgba(52,199,89,0.14)" : "rgba(255,159,10,0.16)",
        color: graded ? C.green : C.orange,
        borderRadius: 999,
        padding: "6px 12px",
        fontSize: 13,
        fontWeight: 700,
        whiteSpace: "nowrap",
      }}
    >
      {graded ? <IconCheck /> : <IconClock />}
      {graded ? `Marked · ${grade != null ? `${grade}%` : "—"}` : "To mark"}
    </span>
  );
}

function MarkButton({
  kind,
  active,
  onClick,
}: {
  kind: Mark;
  active: boolean;
  onClick: () => void;
}) {
  const color = kind === "tick" ? C.green : C.red;
  return (
    <button
      onClick={onClick}
      title={kind === "tick" ? "Correct" : "Incorrect"}
      style={{
        width: 42,
        height: 42,
        borderRadius: 21,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        background: active ? color : C.card,
        color: active ? "#FFFFFF" : color,
        border: `2px solid ${active ? color : "rgba(0,0,0,0.12)"}`,
        cursor: "pointer",
        transition: "background .15s, border .15s",
        flexShrink: 0,
      }}
    >
      {kind === "tick" ? <IconCheck /> : <IconCross />}
    </button>
  );
}

/* Badge shown on questions the system already graded. */
function AutoBadge({ mark, reason }: { mark: Mark; reason?: string }) {
  const tick = mark === "tick";
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        background: tick ? "rgba(52,199,89,0.12)" : "rgba(255,59,48,0.10)",
        color: tick ? C.green : C.red,
        borderRadius: 8,
        padding: "5px 10px",
        fontSize: 12,
        fontWeight: 700,
        fontFamily: FONT,
        whiteSpace: "nowrap",
      }}
      title={reason}
    >
      <IconBolt />
      Auto · {tick ? "Correct" : "Incorrect"}
    </span>
  );
}

/* Compact override control for auto-marked questions: leaving it empty keeps
   the system's result; choosing one replaces it. */
function OverrideControl({
  override,
  onSet,
}: {
  override: Mark | undefined;
  onSet: (m: Mark | undefined) => void;
}) {
  const btn = (kind: Mark) => {
    const active = override === kind;
    const color = kind === "tick" ? C.green : C.red;
    return (
      <button
        type="button"
        onClick={() => onSet(active ? undefined : kind)}
        title={kind === "tick" ? "Override as correct" : "Override as incorrect"}
        style={{
          padding: "5px 10px",
          borderRadius: 8,
          border: `1.5px solid ${active ? color : C.sep}`,
          background: active ? color : "transparent",
          color: active ? "#fff" : color,
          fontSize: 12,
          fontWeight: 700,
          fontFamily: FONT,
          cursor: "pointer",
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
        }}
      >
        {kind === "tick" ? <IconCheck /> : <IconCross />}
        {kind === "tick" ? "Correct" : "Wrong"}
      </button>
    );
  };
  return (
    <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
      <span style={{ ...TS.caption, color: C.sub }}>Override:</span>
      {btn("cross")}
      {btn("tick")}
    </div>
  );
}

/* Answer rendering for one question */
function AnswerView({ q, value }: { q: QuestionBlock; value: AnswerValue | undefined }) {
  if (!isAnswered(value)) {
    return (
      <div style={{ ...TS.body, color: C.sub, fontStyle: "italic" }}>
        No answer given{q.required ? " (required question)" : ""}
      </div>
    );
  }
  if (q.kind === "single" || q.kind === "multi") {
    const chosen = Array.isArray(value) ? value.map(String) : [String(value)];
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {q.options.map((opt, i) => {
          const on = chosen.includes(opt);
          return (
            <div
              key={i}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 10,
                padding: "9px 12px",
                borderRadius: 10,
                background: on ? "rgba(0,122,255,0.08)" : "transparent",
                border: `1px solid ${on ? "rgba(0,122,255,0.35)" : "transparent"}`,
                ...TS.body,
                fontWeight: on ? 600 : 400,
              }}
            >
              <span
                style={{
                  width: 18,
                  height: 18,
                  borderRadius: q.kind === "single" ? 9 : 5,
                  border: `2px solid ${on ? C.blue : "rgba(0,0,0,0.2)"}`,
                  background: on ? C.blue : "transparent",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "#fff",
                  flexShrink: 0,
                }}
              >
                {on && <IconCheck />}
              </span>
              {opt}
            </div>
          );
        })}
        {chosen.some((c) => !q.options.includes(c)) && (
          <div style={{ ...TS.caption, color: C.sub }}>
            Other answer: {chosen.filter((c) => !q.options.includes(c)).join(", ")}
          </div>
        )}
      </div>
    );
  }
  return (
    <div
      style={{
        ...TS.body,
        whiteSpace: "pre-wrap",
        background: C.bg,
        border: `1px solid ${C.sep}`,
        borderRadius: 10,
        padding: "12px 14px",
      }}
    >
      {answerToText(value)}
    </div>
  );
}

/* ================================== page =================================== */

export default function TrainerSubmissions() {
  const navigate = useNavigate();
  const params = useParams<{ assignmentId?: string; id?: string; moduleId?: string }>();
  const assignmentId = params.assignmentId ?? params.id ?? params.moduleId;

  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [assignment, setAssignment] = useState<AssignmentRow | null>(null);
  const [subs, setSubs] = useState<SubRow[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});

  const [selectedId, setSelectedId] = useState<string | null>(null);
  /* Trainer marks ONLY — for auto questions these are overrides of the
     system's result; for the rest they are the plain tick/cross marks. */
  const [marksBySub, setMarksBySub] = useState<Record<string, Record<string, Mark>>>({});
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);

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
    if (!assignmentId) {
      setErr("No module selected. Open marking from a module card.");
      setLoading(false);
      return;
    }
    if (!tenantId) {
      setErr("Your sign-in record is missing its tenant. Please sign out and sign in again.");
      setLoading(false);
      return;
    }

    let cancelled = false;

    (async () => {
      try {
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
          passmark: typeof doc.passmark === "number" ? doc.passmark : 0,
          course_id: a.course_id ?? null,
          content: (doc.content ?? null) as AssignmentRow["content"],
        });

        // Submissions for this module — tenant-scoped, tolerant of older rows.
        let list: SubRow[] = [];
        const sel = "id, user_id, answers, submitted_at, graded_at, grade";
        const scoped = await supabase
          .from("assignment_submissions")
          .select(sel)
          .eq("assignment_id", assignmentId)
          .or(`tenant_id.eq.${tenantId},tenant_id.is.null`)
          .order("submitted_at", { ascending: false });
        if (scoped.error) {
          const plain = await supabase
            .from("assignment_submissions")
            .select(sel)
            .eq("assignment_id", assignmentId)
            .order("submitted_at", { ascending: false });
          if (plain.error) throw plain.error;
          list = (plain.data ?? []) as SubRow[];
        } else {
          list = (scoped.data ?? []) as SubRow[];
        }
        if (cancelled) return;
        setSubs(list);

        // Friendly trainee names — best effort across common user tables.
        const ids = Array.from(
          new Set(list.map((s) => String(s.user_id ?? "")).filter(Boolean))
        );
        const found: Record<string, string> = {};
        if (ids.length > 0) {
          for (const table of ["users", "profiles"]) {
            const r = await supabase.from(table).select("*").in("id", ids);
            if (!r.error && r.data && r.data.length > 0) {
              for (const u of r.data as any[]) {
                const id = String(u?.id ?? "");
                if (!id) continue;
                found[id] =
                  u.name ??
                  u.full_name ??
                  u.fullName ??
                  u.username ??
                  (typeof u.email === "string" ? u.email.split("@")[0] : null) ??
                  "Trainee";
              }
              break;
            }
          }
        }
        if (cancelled) return;
        setNames(found);
      } catch (e: any) {
        if (!cancelled) setErr(schemaHint(String(e?.message ?? "Failed to load submissions.")));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [assignmentId, navigate]);

  const questions = useMemo(() => parseQuestions(assignment?.content ?? null), [assignment]);

  const selected = useMemo(
    () => subs.find((s) => s.id === selectedId) ?? null,
    [subs, selectedId]
  );

  const marks = selected ? marksBySub[selected.id] ?? {} : {};
  const totalQ = questions.length;

  /* The answers as they currently stand: raw answers + stored auto results +
     the trainer's marks (which override auto results). */
  const liveAnswers: SubmissionAnswers = selected
    ? { ...(selected.answers ?? {}), _marks: marks }
    : {};

  const breakdown = computeScore(questions, liveAnswers);
  const liveScore = breakdown.score;
  const needsMarkCount = questions.filter((q) => effectiveMark(q.id, liveAnswers) == null).length;
  const fullyGraded = totalQ === 0 || needsMarkCount === 0;
  const passmark = assignment?.passmark ?? 0;
  const willPass = totalQ > 0 && liveScore >= passmark;

  const gradedCount = subs.filter((s) => s.graded_at).length;
  const pendingCount = subs.length - gradedCount;

  // Submissions waiting for marking first, already-marked ones after.
  const orderedSubs = useMemo(
    () => [...subs].sort((a, b) => (a.graded_at ? 1 : 0) - (b.graded_at ? 1 : 0)),
    [subs]
  );

  function openSubmission(s: SubRow) {
    setSaveErr(null);
    setMarksBySub((prev) => ({ ...prev, [s.id]: extractMarks(s.answers) }));
    setSelectedId(s.id);
  }

  function toggleMark(qid: string, kind: Mark) {
    if (!selected) return;
    setMarksBySub((prev) => {
      const cur = { ...(prev[selected.id] ?? {}) };
      if (cur[qid] === kind) delete cur[qid];
      else cur[qid] = kind;
      return { ...prev, [selected.id]: cur };
    });
  }

  /** Set/clear an override on an auto-marked question. */
  function setOverride(qid: string, m: Mark | undefined) {
    if (!selected) return;
    setMarksBySub((prev) => {
      const cur = { ...(prev[selected.id] ?? {}) };
      if (m == null) delete cur[qid];
      else cur[qid] = m;
      return { ...prev, [selected.id]: cur };
    });
  }

  async function saveGrading() {
    if (!selected) return;
    setSaving(true);
    setSaveErr(null);
    const m = marksBySub[selected.id] ?? {};
    // Persist the auto results too — recompute from the key so submissions made
    // before a key existed (or before auto-marking) self-heal; stored results
    // win so their timestamps are kept.
    const base = rawAnswers(selected.answers);
    const computedAuto = buildAutoMarks(questions, base);
    const existingAuto = (selected.answers as SubmissionAnswers)?._auto ?? {};
    const merged: SubmissionAnswers = {
      ...base,
      _auto: { ...computedAuto, ...existingAuto },
      _marks: m,
    };
    // A module with no questions is pure reading material — nothing to mark,
    // so saving records it as fully completed (100) instead of a zero score.
    const score = questions.length === 0 ? 100 : computeScore(questions, merged).score;
    // graded_at — and therefore the trainee's next module — only lands once
    // EVERY question has an effective mark (auto or trainer).
    const gradedAt = isFullyGraded(questions, merged) ? new Date().toISOString() : null;

    let error: any = (
      await supabase
        .from("assignment_submissions")
        .update({ graded_at: gradedAt, grade: score, answers: merged })
        .eq("id", selected.id)
    ).error;
    if (error) {
      // Retry without touching the answers blob (RLS may restrict it)
      // so the grade itself still lands.
      error = (
        await supabase
          .from("assignment_submissions")
          .update({ graded_at: gradedAt, grade: score })
          .eq("id", selected.id)
      ).error;
    }
    setSaving(false);
    if (error) {
      setSaveErr(schemaHint(String(error.message ?? "Could not save the grading.")));
      return;
    }
    setSubs((prev) =>
      prev.map((s) =>
        s.id === selected.id ? { ...s, graded_at: gradedAt, grade: score, answers: merged } : s
      )
    );
    setSelectedId(null);
  }

  async function undoGrading() {
    if (!selected) return;
    setSaving(true);
    setSaveErr(null);
    const { error } = await supabase
      .from("assignment_submissions")
      .update({ graded_at: null, grade: null })
      .eq("id", selected.id);
    setSaving(false);
    if (error) {
      setSaveErr(schemaHint(String(error.message ?? "Could not undo the grading.")));
      return;
    }
    setSubs((prev) =>
      prev.map((s) => (s.id === selected.id ? { ...s, graded_at: null, grade: null } : s))
    );
    setSelectedId(null);
  }

  const nameOf = (s: SubRow) =>
    (s.user_id && names[s.user_id]) || "Trainee";

  const backToList = () => {
    setSelectedId(null);
    setSaveErr(null);
  };

  /* ------------------------------ render ------------------------------ */

  return (
    <div style={{ width: "100%", minHeight: "100vh", background: C.bg, fontFamily: FONT, color: C.text }}>
      {/* Top bar */}
      <div
        style={{
          position: "sticky",
          top: 0,
          zIndex: 20,
          background: "rgba(255,255,255,0.92)",
          backdropFilter: "saturate(180%) blur(16px)",
          borderBottom: `1px solid ${C.sep}`,
        }}
      >
        <div
          style={{
            width: "100%",
            boxSizing: "border-box",
            padding: "12px 20px",
            display: "flex",
            alignItems: "center",
            gap: 10,
          }}
        >
          <button
            onClick={() => (selected ? backToList() : navigate(assignment?.course_id ? `/trainer/assignments/${assignment.course_id}` : "/trainer"))}
            style={{
              width: 36,
              height: 36,
              borderRadius: 18,
              border: "none",
              background: "rgba(0,122,255,0.10)",
              color: C.blue,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            <IconChevronLeft />
          </button>
          <div style={{ minWidth: 0 }}>
            <div style={{ ...TS.headline, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {selected ? "Mark submission" : "Marking"}
            </div>
            <div style={{ ...TS.caption, color: C.sub, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {assignment?.title || "Module"}
            </div>
          </div>
        </div>
      </div>

      {/* Full-width body — no max-width container, matching the trainer console */}
      <div style={{ width: "100%", boxSizing: "border-box", padding: "24px clamp(18px, 4vw, 40px) 90px" }}>
        {err && (
          <div
            style={{
              background: "rgba(255,59,48,0.10)",
              border: "1px solid rgba(255,59,48,0.35)",
              color: C.red,
              borderRadius: 12,
              padding: "12px 16px",
              fontSize: 14,
              fontWeight: 600,
              marginBottom: 16,
            }}
          >
            {err}
          </div>
        )}

        {loading ? (
          <div style={{ padding: "64px 0", textAlign: "center", ...TS.body, color: C.sub }}>
            Loading submissions…
          </div>
        ) : !selected ? (
          /* ------------------------------ list view ----------------------------- */
          subs.length === 0 ? (
            <div
              style={{
                background: C.card,
                border: `1px solid ${C.sep}`,
                borderRadius: 20,
                boxShadow: SHADOW,
                padding: "56px 32px",
                textAlign: "center",
              }}
            >
              <div style={{ ...TS.headline, fontSize: 18 }}>No submissions yet</div>
              <div style={{ ...TS.body, color: C.sub, marginTop: 6 }}>
                When trainees submit this module, their answers appear here. Questions the trainer
                set to auto-mark are already graded when you open them — you only mark the rest.
              </div>
            </div>
          ) : (
            <>
              <div style={{ ...TS.caption, color: C.sub, marginBottom: 12 }}>
                {subs.length === 0
                  ? "No submissions"
                  : `${pendingCount} to mark · ${gradedCount} marked`}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {orderedSubs.map((s) => (
                  <div
                    key={s.id}
                    onClick={() => openSubmission(s)}
                    style={{
                      background: C.card,
                      border: `1px solid ${C.sep}`,
                      borderRadius: 16,
                      boxShadow: SHADOW,
                      padding: "16px 18px",
                      display: "flex",
                      alignItems: "center",
                      gap: 14,
                      cursor: "pointer",
                    }}
                  >
                    <div
                      style={{
                        width: 44,
                        height: 44,
                        borderRadius: 22,
                        background: "rgba(0,122,255,0.10)",
                        color: C.blue,
                        fontWeight: 800,
                        fontSize: 17,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                      }}
                    >
                      {nameOf(s).trim().charAt(0).toUpperCase()}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ ...TS.headline, fontSize: 16 }}>{nameOf(s)}</div>
                      <div style={{ ...TS.caption, color: C.sub, marginTop: 2 }}>
                        Submitted {formatDateTime(s.submitted_at)}
                      </div>
                    </div>
                    <StatusPill graded={!!s.graded_at} grade={s.grade} />
                  </div>
                ))}
              </div>
            </>
          )
        ) : (
          /* ----------------------------- marking view ---------------------------- */
          <>
            {/* Trainee header card */}
            <div
              style={{
                background: C.card,
                border: `1px solid ${C.sep}`,
                borderRadius: 16,
                boxShadow: SHADOW,
                padding: "16px 18px",
                display: "flex",
                alignItems: "center",
                gap: 14,
                marginBottom: 14,
              }}
            >
              <div
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 22,
                  background: "rgba(0,122,255,0.10)",
                  color: C.blue,
                  fontWeight: 800,
                  fontSize: 17,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                {nameOf(selected).trim().charAt(0).toUpperCase()}
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ ...TS.headline, fontSize: 16 }}>{nameOf(selected)}</div>
                <div style={{ ...TS.caption, color: C.sub, marginTop: 2 }}>
                  Submitted {formatDateTime(selected.submitted_at)}
                </div>
              </div>
              <StatusPill graded={!!selected.graded_at} grade={selected.grade} />
            </div>

            {/* Live score card */}
            <div
              style={{
                background: C.card,
                border: `1px solid ${C.sep}`,
                borderRadius: 16,
                boxShadow: SHADOW,
                padding: "16px 18px",
                marginBottom: 14,
              }}
            >
              <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                <div style={{ ...TS.headline, fontSize: 16 }}>
                  {breakdown.ticks} of {totalQ} correct
                  {needsMarkCount > 0 ? ` · ${needsMarkCount} still need${needsMarkCount === 1 ? "s" : ""} your mark` : " · all marked"}
                </div>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
                  <span style={{ fontSize: 22, fontWeight: 800, color: willPass ? C.green : C.orange }}>
                    {totalQ > 0 ? `${liveScore}%` : "—"}
                  </span>
                  {totalQ > 0 && (
                    <span
                      style={{
                        background: willPass ? "rgba(52,199,89,0.14)" : "rgba(255,159,10,0.16)",
                        color: willPass ? C.green : C.orange,
                        borderRadius: 999,
                        padding: "5px 12px",
                        fontSize: 13,
                        fontWeight: 700,
                      }}
                    >
                      {willPass ? "Pass" : "Below pass mark"}
                    </span>
                  )}
                </div>
              </div>
              {passmark > 0 && (
                <div style={{ ...TS.caption, color: C.sub, marginTop: 6 }}>
                  Pass mark {passmark}%. Auto-marked questions (⚡) are already graded — mark the
                  rest, then save. The next module unlocks once everything is graded.
                </div>
              )}
            </div>

            {/* Questions */}
            {totalQ === 0 ? (
              <div
                style={{
                  background: C.card,
                  border: `1px solid ${C.sep}`,
                  borderRadius: 16,
                  boxShadow: SHADOW,
                  padding: "24px 20px",
                  marginBottom: 14,
                  ...TS.body,
                  color: C.sub,
                }}
              >
                This module has no question slides, so there is nothing to tick or cross.
                The submitted answer data is shown below.
                <pre
                  style={{
                    marginTop: 12,
                    fontSize: 12,
                    background: C.bg,
                    borderRadius: 10,
                    padding: 12,
                    overflowX: "auto",
                  }}
                >
                  {JSON.stringify(selected.answers ?? {}, null, 2)}
                </pre>
              </div>
            ) : (
              /* Full width: question cards flow into columns on wide screens */
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 470px), 1fr))",
                  gap: 12,
                  alignItems: "start",
                  marginBottom: 16,
                }}
              >
                {questions.map((q, i) => {
                  const value = ((selected.answers ?? {}) as Record<string, AnswerValue>)[q.id];
                  const storedAuto = (selected.answers as SubmissionAnswers)?._auto?.[q.id];
                  const auto = autoOf(q, value, storedAuto);
                  const override = marks[q.id] ?? null;
                  const mark = effectiveMark(q.id, liveAnswers);
                  return (
                    <div
                      key={q.id}
                      style={{
                        background: C.card,
                        border: `1px solid ${mark === "tick" ? "rgba(52,199,89,0.45)" : mark === "cross" ? "rgba(255,59,48,0.4)" : C.sep}`,
                        borderRadius: 16,
                        boxShadow: SHADOW,
                        padding: "16px 18px",
                      }}
                    >
                      <div style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
                        <div
                          style={{
                            width: 26,
                            height: 26,
                            borderRadius: 13,
                            background: mark === "tick" ? C.green : mark === "cross" ? C.red : "rgba(0,122,255,0.10)",
                            color: mark ? "#fff" : C.blue,
                            fontSize: 13,
                            fontWeight: 800,
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            flexShrink: 0,
                            marginTop: 1,
                          }}
                        >
                          {i + 1}
                        </div>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ ...TS.headline, fontSize: 15, marginBottom: 8 }}>{q.prompt}</div>
                          <AnswerView q={q} value={value} />

                          {/* Model answer / marking note (trainer only) */}
                          {q.answer?.feedback && (
                            <div
                              style={{
                                marginTop: 10,
                                background: C.bg,
                                border: `1px solid ${C.sep}`,
                                borderRadius: 10,
                                padding: "9px 12px",
                              }}
                            >
                              <div style={{ ...TS.micro, color: C.sub, marginBottom: 4 }}>Model answer</div>
                              <div style={{ ...TS.body, color: C.text, whiteSpace: "pre-wrap" }}>{q.answer.feedback}</div>
                            </div>
                          )}

                          {auto ? (
                            /* Auto-marked: system result + optional override */
                            <div style={{ marginTop: 10, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                              <AutoBadge mark={auto.mark} reason={auto.reason} />
                              <OverrideControl override={override ?? undefined} onSet={(m) => setOverride(q.id, m)} />
                            </div>
                          ) : null}
                        </div>
                        {/* Manual questions keep the big tick/cross pair. */}
                        {!auto && (
                          <div style={{ display: "flex", flexDirection: "column", gap: 8, flexShrink: 0 }}>
                            <div style={{ display: "flex", gap: 8 }}>
                              <MarkButton kind="cross" active={mark === "cross"} onClick={() => toggleMark(q.id, "cross")} />
                              <MarkButton kind="tick" active={mark === "tick"} onClick={() => toggleMark(q.id, "tick")} />
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {saveErr && (
              <div
                style={{
                  background: "rgba(255,59,48,0.10)",
                  border: "1px solid rgba(255,59,48,0.35)",
                  color: C.red,
                  borderRadius: 12,
                  padding: "12px 16px",
                  fontSize: 14,
                  fontWeight: 600,
                  marginBottom: 12,
                }}
              >
                {saveErr}
              </div>
            )}

            {needsMarkCount > 0 && (
              <div
                style={{
                  background: "rgba(255,159,10,0.12)",
                  border: "1px solid rgba(255,159,10,0.35)",
                  color: "#8a5300",
                  borderRadius: 12,
                  padding: "12px 16px",
                  fontSize: 14,
                  fontWeight: 600,
                  marginBottom: 12,
                }}
              >
                {needsMarkCount} question{needsMarkCount === 1 ? "" : "s"} still need{needsMarkCount === 1 ? "s" : ""} your mark.
                Saving now keeps your progress; the submission stays "To mark" until every question
                is graded.
              </div>
            )}

            {/* Actions */}
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              <button
                onClick={saveGrading}
                disabled={saving}
                style={{
                  flex: 1,
                  minWidth: 200,
                  background: C.blue,
                  color: "#fff",
                  border: "none",
                  borderRadius: 12,
                  padding: "14px 18px",
                  fontSize: 15,
                  fontWeight: 700,
                  fontFamily: FONT,
                  cursor: saving ? "default" : "pointer",
                  opacity: saving ? 0.6 : 1,
                  boxShadow: "0 4px 14px rgba(0,122,255,0.28)",
                }}
              >
                {saving
                  ? "Saving…"
                  : fullyGraded
                  ? selected.graded_at
                    ? `Update grading · ${liveScore}%`
                    : `Save grading · ${totalQ > 0 ? `${liveScore}%` : ""}`
                  : `Save progress · ${totalQ > 0 ? `${liveScore}%` : ""}`}
              </button>
              {selected.graded_at && (
                <button
                  onClick={undoGrading}
                  disabled={saving}
                  style={{
                    background: C.card,
                    color: C.red,
                    border: `1px solid rgba(255,59,48,0.4)`,
                    borderRadius: 12,
                    padding: "14px 18px",
                    fontSize: 15,
                    fontWeight: 700,
                    fontFamily: FONT,
                    cursor: saving ? "default" : "pointer",
                  }}
                >
                  Undo marking
                </button>
              )}
            </div>
            <div style={{ ...TS.caption, color: C.sub, textAlign: "center", marginTop: 12 }}>
              {fullyGraded
                ? "All questions are graded — saving marks the submission as reviewed and the trainee's next module unlocks automatically."
                : "Auto-marked questions are already graded. Mark the remaining ones, then save to finish."}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
