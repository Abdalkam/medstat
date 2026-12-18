import { useCallback, useEffect, useMemo, useState } from "react";
import {
  type ClinicalCase,
  uploadCase,
  fetchMyCases,
  fetchCasesForTrainer,
  deleteCase,
  caseVideoUrl,
  formatCaseFileSize,
  MAX_CASE_VIDEO_BYTES,
  looksLikeMissingSetup,
} from "../database/caseDB";

/* ------------------------------------------------------------------ */
/*  CaseGallery — "Case Gallery" section                                */
/*                                                                     */
/*  Shared by TrainerDashboard (theme="purple") and UserDashboard      */
/*  (theme="blue"). Material Design 3 (Android) styling: tonal color   */
/*  tokens, 8/12/28dp corner radii, filled + tonal buttons, filter     */
/*  chips with check state, elevated cards, bottom-sheet dialogs on    */
/*  phones, snackbar feedback.                                        */
/*                                                                     */
/*  mode="trainee": the trainee uploads clinical cases — every case    */
/*  is ONE video together with the clinical notes for it. They see     */
/*  and can delete only their own uploads.                             */
/*                                                                     */
/*  mode="trainer": the trainer's gallery. It reveals the cases        */
/*  uploaded by trainees enrolled in the trainer's own courses —       */
/*  and nobody else's. The scoping happens server-side in             */
/*  fetch_cases_for_trainer (SECURITY DEFINER, tenant param), so a    */
/*  tampered client cannot widen it.                                   */
/*                                                                     */
/*  Data strategy (same stale-while-revalidate as the dashboards):     */
/*   1. localStorage cache paints synchronously on mount;             */
/*   2. the cloud RPC refresh runs in the background and swaps the    */
/*      list in place; the cache is rewritten so the next visit is    */
/*      instant. A failure keeps the current paint.                    */
/* ------------------------------------------------------------------ */

type Theme = "purple" | "blue";

export interface CaseGalleryCourse {
  id: string;
  name: string;
}

function initialsOf(name: string): string {
  const parts = (name || "?").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function cacheKey(mode: string, tenantId?: string, userId?: string): string {
  return `cg_cases_cache_v1_${mode}_${tenantId || "t"}_${userId || "u"}`;
}

function readCachedCases(mode: string, tenantId?: string, userId?: string): ClinicalCase[] {
  if (!tenantId || !userId) return [];
  try {
    const raw = localStorage.getItem(cacheKey(mode, tenantId, userId));
    return raw ? (JSON.parse(raw) as ClinicalCase[]) : [];
  } catch {
    return [];
  }
}

function writeCachedCases(mode: string, tenantId: string, userId: string, cases: ClinicalCase[]): void {
  try {
    localStorage.setItem(cacheKey(mode, tenantId, userId), JSON.stringify(cases));
  } catch {}
}

/* Scoped M3 stylesheet — every rule prefixed "cg-", theme accents via
   Material 3 tonal tokens so the same component matches the purple
   (trainer) and blue (trainee) dashboards. */
const CG_CSS = `
.cg-root { font-family:'Roboto','Segoe UI',-apple-system,BlinkMacSystemFont,'Helvetica Neue',Arial,sans-serif;
  color:var(--cg-on-surface); margin-top:30px; min-width:0; -webkit-tap-highlight-color:transparent; }
.cg-root *, .cg-root *::before, .cg-root *::after { box-sizing:border-box; }
.cg-root.cg-purple {
  --cg-primary:#6750A4; --cg-on-primary:#FFFFFF; --cg-primary-container:#EADDFF; --cg-on-primary-container:#4F4587;
  --cg-secondary-container:#E8DEF8; --cg-on-secondary-container:#1D192B; --cg-surface:#FFFFFF; --cg-surface-2:#F4EFF9;
  --cg-outline:#79747E; --cg-outline-variant:#CAC4D0; --cg-on-surface:#1C1B1F; --cg-on-surface-variant:#49454F;
  --cg-error:#B3261E; --cg-error-container:#F9DEDC; --cg-inverse-surface:#322F35; --cg-inverse-on-surface:#F5EFF7;
  --cg-skel:#ECE6F1; --cg-hover:rgba(103,80,164,.08); --cg-press:rgba(103,80,164,.12); }
.cg-root.cg-blue {
  --cg-primary:#0878B9; --cg-on-primary:#FFFFFF; --cg-primary-container:#E8F4FB; --cg-on-primary-container:#075985;
  --cg-secondary-container:#DCEAF2; --cg-on-secondary-container:#0E2E3A; --cg-surface:#FFFFFF; --cg-surface-2:#EDF5FA;
  --cg-outline:#74777F; --cg-outline-variant:#DCE7EF; --cg-on-surface:#1A1C1E; --cg-on-surface-variant:#5F6A72;
  --cg-error:#B3261E; --cg-error-container:#F9DEDC; --cg-inverse-surface:#2F3135; --cg-inverse-on-surface:#F2F3F5;
  --cg-skel:#E3EEF6; --cg-hover:rgba(8,120,185,.08); --cg-press:rgba(8,120,185,.12); }

/* ---------------- header ---------------- */
.cg-head { display:flex; align-items:center; flex-wrap:wrap; gap:10px 12px; margin:0 0 16px; }
.cg-headbrand { display:flex; align-items:center; gap:12px; min-width:0; }
.cg-headicon { width:40px; height:40px; border-radius:12px; background:var(--cg-primary-container);
  color:var(--cg-on-primary-container); display:flex; align-items:center; justify-content:center; flex-shrink:0; }
.cg-title { margin:0; font-size:22px; font-weight:600; letter-spacing:0; color:var(--cg-on-surface);
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.cg-count { background:var(--cg-secondary-container); color:var(--cg-on-secondary-container);
  border-radius:8px; padding:4px 12px; font-size:12.5px; font-weight:600; font-variant-numeric:tabular-nums;
  white-space:nowrap; }
.cg-headactions { margin-left:auto; display:flex; align-items:center; gap:8px; }

.cg-upload { display:inline-flex; align-items:center; gap:8px; border:none; border-radius:999px; height:40px;
  padding:0 20px; background:var(--cg-primary); color:var(--cg-on-primary); font:inherit; font-size:14px;
  font-weight:600; cursor:pointer; white-space:nowrap; transition:box-shadow .15s ease, transform .12s ease; }
.cg-upload:hover { box-shadow:0 1px 3px rgba(0,0,0,.22), 0 1px 2px rgba(0,0,0,.14); }
.cg-upload:active { transform:scale(.97); }
.cg-refresh { width:40px; height:40px; border-radius:999px; border:none; background:transparent;
  color:var(--cg-on-surface-variant); display:flex; align-items:center; justify-content:center; cursor:pointer;
  transition:background .15s ease, color .15s ease; }
.cg-refresh:hover { background:var(--cg-hover); color:var(--cg-primary); }
.cg-refresh:active { background:var(--cg-press); }
.cg-refresh:disabled { opacity:.4; cursor:default; }
.cg-upload:focus-visible, .cg-refresh:focus-visible, .cg-chip:focus-visible, .cg-watch:focus-visible,
.cg-del:focus-visible, .cg-filebtn:focus-visible, .cg-filex:focus-visible, .cg-btn-primary:focus-visible,
.cg-thumbwrap:focus-visible, .cg-close:focus-visible { outline:2px solid var(--cg-primary); outline-offset:2px; }

/* ---------------- filter chips (M3) ---------------- */
.cg-chips { display:flex; gap:8px; flex-wrap:wrap; margin:0 0 16px; }
.cg-chip { display:inline-flex; align-items:center; gap:6px; height:32px; padding:0 14px;
  border:1px solid var(--cg-outline); border-radius:8px; background:transparent; color:var(--cg-on-surface-variant);
  font:inherit; font-size:13px; font-weight:600; cursor:pointer; max-width:220px; min-width:0;
  transition:background .13s ease, color .13s ease, border-color .13s ease; }
.cg-chip span { min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.cg-chip svg { flex-shrink:0; }
.cg-chip:hover { background:var(--cg-hover); }
.cg-chip:active { background:var(--cg-press); }
.cg-chip.active { background:var(--cg-secondary-container); color:var(--cg-on-secondary-container);
  border-color:transparent; }

/* ---------------- cards (M3 outlined + elevation) ---------------- */
.cg-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(290px,100%),1fr));
  gap:clamp(12px,1.6vw,16px); }
.cg-card { background:var(--cg-surface); border:1px solid var(--cg-outline-variant); border-radius:12px;
  overflow:hidden; display:flex; flex-direction:column; min-width:0;
  box-shadow:0 1px 2px rgba(0,0,0,.05); transition:box-shadow .2s ease, border-color .2s ease; }
.cg-card:hover { box-shadow:0 2px 6px rgba(0,0,0,.1), 0 1px 2px rgba(0,0,0,.06);
  border-color:var(--cg-outline); }

.cg-thumbwrap { position:relative; width:100%; aspect-ratio:16/9; border:0; padding:0; cursor:pointer;
  background:linear-gradient(135deg, var(--cg-surface-2) 0%, var(--cg-primary-container) 130%);
  display:grid; place-items:center; overflow:hidden; }
.cg-thumbico { color:var(--cg-on-surface-variant); opacity:.55; display:flex; }
.cg-thumb { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; display:block; }
.cg-playbadge { position:absolute; right:12px; bottom:12px; width:36px; height:36px; border-radius:50%;
  background:var(--cg-primary); color:var(--cg-on-primary); display:flex; align-items:center; justify-content:center;
  box-shadow:0 1px 3px rgba(0,0,0,.35); pointer-events:none; }

.cg-cardbody { padding:16px; flex:1; display:flex; flex-direction:column; gap:10px; min-width:0; }
.cg-title3 { margin:0; font-size:16px; font-weight:500; line-height:1.4; color:var(--cg-on-surface);
  display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden;
  overflow-wrap:anywhere; }

.cg-submitter { display:flex; align-items:center; gap:8px; font-size:13px; font-weight:500;
  color:var(--cg-on-surface-variant); min-width:0; }
.cg-submitter span { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.cg-submitter strong { color:var(--cg-on-surface); font-weight:700; }
.cg-avatar { width:28px; height:28px; border-radius:50%; background:var(--cg-secondary-container);
  color:var(--cg-on-secondary-container); display:flex; align-items:center; justify-content:center;
  font-size:11px; font-weight:700; letter-spacing:.02em; flex-shrink:0; }

.cg-pills { display:flex; align-items:center; flex-wrap:wrap; gap:6px; min-width:0; }
.cg-pill { display:inline-flex; align-items:center; gap:5px; background:var(--cg-primary-container);
  color:var(--cg-on-primary-container); border-radius:8px; padding:4px 10px; font-size:11.5px; font-weight:600;
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:100%; }
.cg-pill svg { flex-shrink:0; }

.cg-desc { margin:0; font-size:14px; line-height:1.5; color:var(--cg-on-surface-variant);
  display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden;
  overflow-wrap:anywhere; }
.cg-meta { display:flex; align-items:center; flex-wrap:wrap; gap:6px 8px; font-size:12px;
  color:var(--cg-on-surface-variant); font-variant-numeric:tabular-nums; margin-top:auto; }
.cg-dot { width:3px; height:3px; border-radius:50%; background:currentColor; opacity:.6; flex-shrink:0; }

.cg-actions { display:flex; gap:8px; padding:0 16px 16px; }
.cg-watch { flex:1; display:inline-flex; align-items:center; justify-content:center; gap:8px; border:none;
  border-radius:999px; height:40px; background:var(--cg-primary-container); color:var(--cg-on-primary-container);
  font:inherit; font-size:14px; font-weight:600; cursor:pointer;
  transition:background .13s ease, color .13s ease, transform .12s ease; }
.cg-watch:hover { background:var(--cg-primary); color:var(--cg-on-primary); }
.cg-watch:active { transform:scale(.97); }
.cg-del { width:40px; height:40px; border-radius:999px; border:none; background:transparent; color:var(--cg-error);
  display:inline-flex; align-items:center; justify-content:center; cursor:pointer; flex-shrink:0;
  transition:background .13s ease, transform .12s ease; }
.cg-del:hover { background:var(--cg-error-container); }
.cg-del:active { transform:scale(.95); }
.cg-del:disabled { opacity:.5; cursor:progress; }

.cg-skel { border-radius:12px;
  background:linear-gradient(100deg, var(--cg-skel) 40%, var(--cg-surface) 50%, var(--cg-skel) 60%);
  background-size:200% 100%; animation:cg-shimmer 1.3s infinite linear; }
@keyframes cg-shimmer { to { background-position:-200% 0; } }

.cg-empty { background:var(--cg-surface); border:1px solid var(--cg-outline-variant); border-radius:12px;
  padding:40px 24px; text-align:center; display:flex; flex-direction:column; align-items:center; gap:12px; }
.cg-empty-ico { width:48px; height:48px; border-radius:50%; background:var(--cg-secondary-container);
  color:var(--cg-on-secondary-container); display:flex; align-items:center; justify-content:center; margin:0; }
.cg-empty-sub { margin:0; font-size:14px; color:var(--cg-on-surface-variant); line-height:1.6;
  max-width:460px; }

/* ---------------- dialogs (M3, bottom sheet on phones) ---------------- */
.cg-overlay { position:fixed; inset:0; background:rgba(0,0,0,.45); display:flex; align-items:center;
  justify-content:center; z-index:1100; padding:20px; backdrop-filter:blur(2px); }
.cg-dialog { background:var(--cg-surface); border-radius:28px; width:100%; max-width:560px;
  max-height:88vh; max-height:88dvh; display:flex; flex-direction:column; overflow:hidden;
  box-shadow:0 24px 48px rgba(0,0,0,.22), 0 2px 12px rgba(0,0,0,.16); }
.cg-sheet-handle { display:none; }
.cg-dialog-head { padding:20px 20px 12px 24px; display:flex; align-items:flex-start; justify-content:space-between;
  gap:12px; }
.cg-dialog-title { margin:0; font-size:22px; font-weight:600; letter-spacing:0; color:var(--cg-on-surface); }
.cg-dialog-sub { margin:4px 0 0; font-size:13px; color:var(--cg-on-surface-variant); line-height:1.4;
  overflow-wrap:anywhere; }
.cg-dialog-body { padding:8px 24px 24px; overflow-y:auto; }
.cg-close { width:40px; height:40px; border-radius:999px; border:none; background:transparent;
  color:var(--cg-on-surface-variant); display:flex; align-items:center; justify-content:center; cursor:pointer;
  flex-shrink:0; transition:background .13s ease, color .13s ease; }
.cg-close:hover { background:var(--cg-hover); color:var(--cg-on-surface); }

.cg-label { font-size:13px; font-weight:600; color:var(--cg-on-surface-variant); margin:0 0 8px; display:block; }
.cg-field { width:100%; height:48px; padding:0 16px; border:1px solid var(--cg-outline); border-radius:4px;
  font-size:16px; font-family:inherit; color:var(--cg-on-surface); outline:none; background:transparent;
  margin-bottom:16px; transition:border-color .13s ease, box-shadow .13s ease; }
.cg-field:focus { border-color:var(--cg-primary); box-shadow:inset 0 0 0 1px var(--cg-primary); }
.cg-textarea { height:auto; min-height:104px; padding:12px 16px; line-height:1.5; resize:vertical; }

.cg-filebtn { display:flex; align-items:center; justify-content:center; gap:10px;
  border:1.5px dashed var(--cg-outline-variant); border-radius:12px; background:var(--cg-surface-2);
  color:var(--cg-on-surface-variant); padding:18px 16px; width:100%; cursor:pointer; font:inherit;
  font-size:14px; font-weight:600; transition:border-color .13s ease, color .13s ease, background .13s ease; }
.cg-filebtn:hover { border-color:var(--cg-primary); color:var(--cg-primary); background:var(--cg-hover); }
.cg-fileinput { display:none; }
.cg-filechip { display:flex; align-items:center; gap:8px; background:var(--cg-secondary-container);
  color:var(--cg-on-secondary-container); border-radius:12px; padding:10px 14px; margin:0 0 4px;
  font-size:13px; font-weight:600; min-width:0; }
.cg-filechip span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; }
.cg-filechip small { font-weight:500; opacity:.75; flex-shrink:0; }
.cg-filex { border:none; background:transparent; color:inherit; cursor:pointer; display:flex; padding:3px;
  border-radius:50%; flex-shrink:0; }
.cg-filex:hover { background:var(--cg-press); }
.cg-btn-primary { width:100%; height:48px; padding:0 18px; border:none; border-radius:999px;
  background:var(--cg-primary); color:var(--cg-on-primary); font-size:15px; font-weight:600; font-family:inherit;
  cursor:pointer; margin-top:20px; display:inline-flex; align-items:center; justify-content:center; gap:10px;
  transition:box-shadow .15s ease, transform .12s ease; }
.cg-btn-primary:hover { box-shadow:0 1px 3px rgba(0,0,0,.25); }
.cg-btn-primary:active { transform:scale(.98); }
.cg-btn-primary:disabled { opacity:.6; cursor:default; box-shadow:none; }
.cg-hint { font-size:12px; color:var(--cg-on-surface-variant); margin:8px 0 0; }

.cg-video { width:100%; max-height:56vh; background:#000; border-radius:12px; display:block; }
.cg-notes { white-space:pre-wrap; overflow-wrap:anywhere; font-size:14px; line-height:1.65;
  color:var(--cg-on-surface); background:var(--cg-surface-2); border-radius:12px; padding:16px; margin:16px 0 0; }

.cg-spinner { width:18px; height:18px; border-radius:50%; border:2.5px solid rgba(255,255,255,.4);
  border-top-color:#fff; animation:cg-spin .8s linear infinite; flex-shrink:0; }
@keyframes cg-spin { to { transform:rotate(360deg); } }

/* ---------------- snackbar ---------------- */
.cg-toast { position:fixed; left:50%; bottom:26px; transform:translateX(-50%); z-index:80;
  display:flex; align-items:center; gap:8px; background:var(--cg-inverse-surface); color:var(--cg-inverse-on-surface);
  border-radius:4px; padding:12px 16px; font-size:14px; font-weight:500;
  box-shadow:0 4px 12px rgba(0,0,0,.3); max-width:min(480px, calc(100vw - 32px)); animation:cg-rise .22s ease; }
.cg-toast-err { background:var(--cg-error); color:#FFFFFF; }
.cg-toast span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
@keyframes cg-rise { from { opacity:0; transform:translate(-50%, 8px); } to { opacity:1; transform:translate(-50%, 0); } }

@media (max-width:640px) {
  .cg-overlay { align-items:flex-end; padding:0; }
  .cg-dialog { max-width:100%; border-radius:28px 28px 0 0; max-height:92dvh; }
  .cg-sheet-handle { display:flex; width:32px; height:4px; border-radius:2px;
    background:var(--cg-outline-variant); margin:12px auto 0; }
  .cg-dialog-head { padding-top:12px; }
}
@media (max-width:520px) {
  .cg-grid { gap:12px; }
  .cg-chip { padding:0 12px; font-size:12.5px; }
  .cg-title { font-size:20px; }
}
@media (prefers-reduced-motion: reduce) {
  .cg-root *, .cg-root *::before, .cg-root *::after { animation:none !important; transition:none !important; }
}
`;

export default function CaseGallery({
  mode,
  tenantId,
  userId,
  username,
  courses,
  theme = "blue",
  showRefresh = true,
}: {
  mode: "trainee" | "trainer";
  tenantId?: string;
  userId?: string;
  username?: string;
  courses: CaseGalleryCourse[];
  theme?: Theme;
  /* Hides the manual cloud-refresh icon — the UserDashboard opens this
     section from its rail and data loads on mount. Default true keeps it
     on every other page. */
  showRefresh?: boolean;
}) {
  const [cases, setCases] = useState<ClinicalCase[]>(() => readCachedCases(mode, tenantId, userId));
  const [loading, setLoading] = useState<boolean>(() => cases.length === 0);
  const [refreshing, setRefreshing] = useState(false);
  const [setupMissing, setSetupMissing] = useState(false);
  const [activeCourse, setActiveCourse] = useState<string>("all");

  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [formCourse, setFormCourse] = useState<string>("");
  const [formTitle, setFormTitle] = useState("");
  const [formNotes, setFormNotes] = useState("");
  const [formFile, setFormFile] = useState<File | null>(null);

  const [watchCase, setWatchCase] = useState<ClinicalCase | null>(null);
  const [busyDeleteId, setBusyDeleteId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; kind: "ok" | "err" } | null>(null);

  const courseIds = useMemo(() => courses.map((c) => c.id), [courses]);

  const courseNameOf = useCallback(
    (courseId: string | null) => {
      if (!courseId) return "General";
      return courses.find((c) => c.id === courseId)?.name || "Other course";
    },
    [courses],
  );

  /* Load: cache (already painted) → background cloud refresh. */
  const loadCases = useCallback(
    async (force = false) => {
      if (!tenantId || !userId) {
        setLoading(false);
        return;
      }
      if (force) setRefreshing(true);
      if (typeof navigator === "undefined" || !navigator.onLine) {
        setRefreshing(false);
        return;
      }
      try {
        const fresh =
          mode === "trainer"
            ? await fetchCasesForTrainer(tenantId, userId)
            : await fetchMyCases(tenantId, userId);
        setCases(fresh);
        writeCachedCases(mode, tenantId, userId, fresh);
        setSetupMissing(false);
      } catch (e) {
        // Keep the current paint; flag a missing server setup so the empty
        // state can point at clinical_cases.sql instead of confusing users.
        setSetupMissing(looksLikeMissingSetup(String((e as Error)?.message ?? e)));
        console.warn("CaseGallery: cloud refresh failed — keeping local paint", e);
      }
      setLoading(false);
      setRefreshing(false);
    },
    [tenantId, userId, mode],
  );

  useEffect(() => {
    loadCases();
  }, [loadCases]);

  /* Toast auto-dismiss */
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3600);
    return () => clearTimeout(t);
  }, [toast]);

  const visibleCases = useMemo(() => {
    if (activeCourse === "all") return cases;
    return cases.filter((c) => c.courseId === activeCourse);
  }, [cases, activeCourse]);

  function applyCases(next: ClinicalCase[]) {
    setCases(next);
    if (tenantId && userId) writeCachedCases(mode, tenantId, userId, next);
  }

  function openUpload() {
    setFormCourse(courses[0]?.id || "");
    setFormTitle("");
    setFormNotes("");
    setFormFile(null);
    setUploadOpen(true);
  }

  async function handleUpload() {
    if (!tenantId || !userId || uploading) return;
    const title = formTitle.trim();
    const notes = formNotes.trim();
    if (!courses.length) {
      setToast({ text: "You need a course before uploading a case.", kind: "err" });
      return;
    }
    if (!formCourse || !title || !notes) {
      setToast({ text: "Course, title and clinical notes are all required.", kind: "err" });
      return;
    }
    if (!formFile) {
      setToast({ text: "Choose a video file for this case.", kind: "err" });
      return;
    }
    if (formFile.size > MAX_CASE_VIDEO_BYTES) {
      setToast({ text: `Video is too large — the limit is ${formatCaseFileSize(MAX_CASE_VIDEO_BYTES)}.`, kind: "err" });
      return;
    }
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      setToast({ text: "You are offline — try again with a connection.", kind: "err" });
      return;
    }
    setUploading(true);
    try {
      const created = await uploadCase({
        tenantId,
        userId,
        username: username || "Trainee",
        courseId: formCourse,
        title,
        notes,
        video: formFile,
      });
      applyCases([created, ...cases]);
      setUploadOpen(false);
      setToast({ text: `“${created.title}” uploaded to the Case Gallery.`, kind: "ok" });
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      setToast({
        text: looksLikeMissingSetup(msg)
          ? "Upload failed — the Case Gallery needs clinical_cases.sql run on the server first."
          : "Upload failed — check your connection and try again.",
        kind: "err",
      });
    } finally {
      setUploading(false);
    }
  }

  async function handleDelete(c: ClinicalCase) {
    if (!tenantId || !userId || busyDeleteId) return;
    if (!window.confirm(`Delete “${c.title}”? The video and its clinical notes will be removed.`)) return;
    setBusyDeleteId(c.id);
    try {
      await deleteCase(tenantId, userId, c.id);
      applyCases(cases.filter((x) => x.id !== c.id));
      if (watchCase?.id === c.id) setWatchCase(null);
      setToast({ text: "Case deleted.", kind: "ok" });
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      setToast({ text: looksLikeMissingSetup(msg) ? "Case Gallery isn't set up on the server yet." : "Delete failed — try again.", kind: "err" });
    } finally {
      setBusyDeleteId(null);
    }
  }

  const hasCourses = courseIds.length > 0;
  const showChips = hasCourses && courses.length > 1 && cases.length > 0;
  const isTrainee = mode === "trainee";

  return (
    <section id="case-gallery" className={`cg-root cg-${theme}`}>
      <style>{CG_CSS}</style>

      <header className="cg-head">
        <div className="cg-headbrand">
          <span className="cg-headicon" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18" /><line x1="7" y1="2" x2="7" y2="22" /><line x1="17" y1="2" x2="17" y2="22" /><line x1="2" y1="12" x2="22" y2="12" /><line x1="2" y1="7" x2="7" y2="7" /><line x1="2" y1="17" x2="7" y2="17" /><line x1="17" y1="17" x2="22" y2="17" /><line x1="17" y1="7" x2="22" y2="7" /></svg>
          </span>
          <h2 className="cg-title">Case Gallery</h2>
        </div>
        {!loading && cases.length > 0 && (
          <span className="cg-count">{visibleCases.length} of {cases.length}</span>
        )}
        <div className="cg-headactions">
          {isTrainee && hasCourses && (
            <button className="cg-upload" onClick={openUpload} title="Upload a clinical case">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="17 8 12 3 7 8" /><line x1="12" y1="3" x2="12" y2="15" /></svg>
              <span>Upload case</span>
            </button>
          )}
          {showRefresh && (
            <button
              className="cg-refresh"
              onClick={() => loadCases(true)}
              disabled={refreshing || loading}
              title="Refresh cases from cloud"
              aria-label="Refresh cases"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={refreshing ? { animation: "cg-spin .8s linear infinite" } : undefined}>
                <polyline points="23 4 23 10 17 10" />
                <polyline points="1 20 1 14 7 14" />
                <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
              </svg>
            </button>
          )}
        </div>
      </header>

      {/* course filter chips (M3 style, check mark on the selected one) */}
      {showChips && (
        <div className="cg-chips">
          <button
            className={`cg-chip${activeCourse === "all" ? " active" : ""}`}
            onClick={() => setActiveCourse("all")}
          >
            {activeCourse === "all" && (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12" /></svg>
            )}
            <span>All courses</span>
          </button>
          {courses.map((c) => (
            <button
              key={c.id}
              className={`cg-chip${activeCourse === c.id ? " active" : ""}`}
              onClick={() => setActiveCourse(c.id)}
              title={c.name}
            >
              {activeCourse === c.id && (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12" /></svg>
              )}
              <span>{c.name}</span>
            </button>
          ))}
        </div>
      )}

      {loading && (
        <div className="cg-grid">
          {[0, 1].map((i) => (
            <div className="cg-card" key={i} aria-hidden="true">
              <div className="cg-skel" style={{ aspectRatio: "16/9" }} />
              <div className="cg-cardbody">
                <div className="cg-skel" style={{ height: 16, width: "70%", borderRadius: 4 }} />
                <div className="cg-skel" style={{ height: 12, width: "45%", borderRadius: 4 }} />
                <div className="cg-skel" style={{ height: 40, borderRadius: 999, marginTop: 6 }} />
              </div>
            </div>
          ))}
        </div>
      )}

      {!loading && setupMissing && cases.length === 0 && (
        <div className="cg-empty">
          <div className="cg-empty-ico" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3" /><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" /></svg>
          </div>
          <p className="cg-empty-sub">
            The Case Gallery isn’t set up on the server yet — ask your administrator to run
            <strong> clinical_cases.sql</strong> in the Supabase SQL editor.
          </p>
        </div>
      )}

      {!loading && !setupMissing && !hasCourses && (
        <div className="cg-empty">
          <div className="cg-empty-ico" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><polygon points="23 7 16 12 23 17 23 7" /><rect x="1" y="5" width="15" height="14" rx="2" ry="2" /></svg>
          </div>
          <p className="cg-empty-sub">
            {isTrainee
              ? "No courses yet — once you are enrolled in a course you can upload clinical cases here."
              : "No courses assigned — cases uploaded by your trainees will appear here."}
          </p>
        </div>
      )}

      {!loading && cases.length > 0 && visibleCases.length === 0 && (
        <div className="cg-empty">
          <div className="cg-empty-ico" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" /></svg>
          </div>
          <p className="cg-empty-sub">No cases for this course.</p>
        </div>
      )}

      {!loading && visibleCases.length > 0 && (
        <div className="cg-grid">
          {visibleCases.map((c) => {
            const created = new Date(c.createdAt);
            const validDate = !isNaN(created.getTime());
            const busyDel = busyDeleteId === c.id;
            return (
              <div className="cg-card" key={c.id}>
                <button
                  className="cg-thumbwrap"
                  onClick={() => setWatchCase(c)}
                  aria-label={`Watch ${c.title}`}
                  title={`Watch ${c.title}`}
                >
                  <span className="cg-thumbico" aria-hidden="true">
                    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><polygon points="23 7 16 12 23 17 23 7" /><rect x="1" y="5" width="15" height="14" rx="2" ry="2" /></svg>
                  </span>
                  <video
                    className="cg-thumb"
                    src={caseVideoUrl(c.videoPath)}
                    preload="metadata"
                    muted
                    playsInline
                    tabIndex={-1}
                    onError={(e) => { e.currentTarget.style.display = "none"; }}
                  />
                  <span className="cg-playbadge" aria-hidden="true">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none"><polygon points="5 3 19 12 5 21 5 3" /></svg>
                  </span>
                </button>

                <div className="cg-cardbody">
                  <h3 className="cg-title3">{c.title}</h3>
                  {!isTrainee && (
                    <div className="cg-submitter" title={`Submitted by ${c.uploaderName}`}>
                      <span className="cg-avatar" aria-hidden="true">{initialsOf(c.uploaderName)}</span>
                      <span>Submitted by <strong>{c.uploaderName}</strong></span>
                    </div>
                  )}
                  <div className="cg-pills">
                    <span className="cg-pill" title={courseNameOf(c.courseId)}>
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" /><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" /></svg>
                      {courseNameOf(c.courseId)}
                    </span>
                  </div>
                  {c.notes ? <p className="cg-desc">{c.notes}</p> : null}
                  <div className="cg-meta">
                    <span>{formatCaseFileSize(c.videoSize)}</span>
                    <span className="cg-dot" aria-hidden="true" />
                    <span>{validDate ? created.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "—"}</span>
                  </div>
                </div>

                <div className="cg-actions">
                  <button className="cg-watch" onClick={() => setWatchCase(c)}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><polygon points="23 7 16 12 23 17 23 7" /><rect x="1" y="5" width="15" height="14" rx="2" ry="2" /></svg>
                    <span>Watch</span>
                  </button>
                  {isTrainee && (
                    <button
                      className="cg-del"
                      onClick={() => handleDelete(c)}
                      disabled={busyDel}
                      title={`Delete ${c.title}`}
                      aria-label={`Delete ${c.title}`}
                    >
                      {busyDel ? (
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M23 4v6h-6" /><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" /></svg>
                      ) : (
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></svg>
                      )}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* -------- upload dialog (trainee) — bottom sheet on phones -------- */}
      {uploadOpen && (
        <div className="cg-overlay" onClick={() => !uploading && setUploadOpen(false)}>
          <div className="cg-dialog" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Upload clinical case">
            <div className="cg-sheet-handle" aria-hidden="true" />
            <div className="cg-dialog-head">
              <div style={{ minWidth: 0 }}>
                <h3 className="cg-dialog-title">Upload clinical case</h3>
                <p className="cg-dialog-sub">One video, plus your clinical notes for it.</p>
              </div>
              <button className="cg-close" onClick={() => !uploading && setUploadOpen(false)} title="Close" aria-label="Close">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
              </button>
            </div>
            <div className="cg-dialog-body">
              <label className="cg-label" htmlFor="cg-course">Course</label>
              <select
                id="cg-course"
                className="cg-field"
                value={formCourse}
                onChange={(e) => setFormCourse(e.target.value)}
                disabled={uploading}
              >
                {courses.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>

              <label className="cg-label" htmlFor="cg-title">Case title</label>
              <input
                id="cg-title"
                className="cg-field"
                type="text"
                placeholder="e.g. 54-year-old with chest pain"
                value={formTitle}
                onChange={(e) => setFormTitle(e.target.value)}
                disabled={uploading}
                maxLength={120}
              />

              <label className="cg-label" htmlFor="cg-notes">Clinical notes</label>
              <textarea
                id="cg-notes"
                className="cg-field cg-textarea"
                placeholder="Presenting complaint, observations, assessment, actions taken…"
                value={formNotes}
                onChange={(e) => setFormNotes(e.target.value)}
                disabled={uploading}
              />

              <label className="cg-label" htmlFor="cg-video">Case video</label>
              {formFile ? (
                <div className="cg-filechip">
                  <span title={formFile.name}>{formFile.name}</span>
                  <small>{formatCaseFileSize(formFile.size)}</small>
                  {!uploading && (
                    <button
                      className="cg-filex"
                      onClick={() => setFormFile(null)}
                      title="Remove file"
                      aria-label="Remove file"
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
                    </button>
                  )}
                </div>
              ) : (
                <>
                  <label className="cg-filebtn" htmlFor="cg-video">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><polygon points="23 7 16 12 23 17 23 7" /><rect x="1" y="5" width="15" height="14" rx="2" ry="2" /></svg>
                    <span>Choose a video…</span>
                    <input
                      id="cg-video"
                      className="cg-fileinput"
                      type="file"
                      accept="video/*"
                      disabled={uploading}
                      onChange={(e) => setFormFile(e.target.files?.[0] || null)}
                    />
                  </label>
                  <p className="cg-hint">MP4, WebM or MOV — up to {formatCaseFileSize(MAX_CASE_VIDEO_BYTES)}.</p>
                </>
              )}

              <button className="cg-btn-primary" onClick={handleUpload} disabled={uploading}>
                {uploading ? (
                  <>
                    <span className="cg-spinner" aria-hidden="true" />
                    <span>Uploading…</span>
                  </>
                ) : (
                  <>
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="17 8 12 3 7 8" /><line x1="12" y1="3" x2="12" y2="15" /></svg>
                    <span>Upload case</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* -------- watch dialog — bottom sheet on phones -------- */}
      {watchCase && (
        <div className="cg-overlay" onClick={() => setWatchCase(null)}>
          <div className="cg-dialog" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={`Case: ${watchCase.title}`}>
            <div className="cg-sheet-handle" aria-hidden="true" />
            <div className="cg-dialog-head">
              <div style={{ minWidth: 0 }}>
                <h3 className="cg-dialog-title">{watchCase.title}</h3>
                <p className="cg-dialog-sub">
                  {!isTrainee ? `Submitted by ${watchCase.uploaderName} · ` : ""}
                  {courseNameOf(watchCase.courseId)}
                </p>
              </div>
              <button className="cg-close" onClick={() => setWatchCase(null)} title="Close" aria-label="Close">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
              </button>
            </div>
            <div className="cg-dialog-body">
              <video
                className="cg-video"
                src={caseVideoUrl(watchCase.videoPath)}
                controls
                autoPlay
                playsInline
                preload="metadata"
              />
              <div className="cg-meta" style={{ marginTop: 10 }}>
                <span>{formatCaseFileSize(watchCase.videoSize)}</span>
                <span className="cg-dot" aria-hidden="true" />
                <span>{watchCase.videoName}</span>
                <span className="cg-dot" aria-hidden="true" />
                <span>
                  {(() => { const d = new Date(watchCase.createdAt); return isNaN(d.getTime()) ? "—" : d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }); })()}
                </span>
              </div>
              {watchCase.notes ? <div className="cg-notes">{watchCase.notes}</div> : null}
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div className={`cg-toast${toast.kind === "err" ? " cg-toast-err" : ""}`} role="status" aria-live="polite">
          <span>{toast.text}</span>
        </div>
      )}
    </section>
  );
}
