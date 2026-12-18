// src/admin/AdminBookUpload.tsx (the import paths below assume this location,
// next to AdminDashboard.tsx — adjust if your screens live elsewhere).
// ---------------------------------------------------------------------------
// ADMIN screen for uploading books / reading materials and managing them:
//   * upload form — course, material type, title, author, description,
//     "allow downloads" checkbox, file picker;
//   * live list of every book of the tenant — allow / disable downloads,
//     download, soft-delete, download counts, per-course filter chips.
//
// MATERIAL 3 (Android) LOOK: all styling lives in the scoped <style> block
// below — every class is prefixed "abu-", zero external CSS, zero new
// dependencies, nothing leaks into the rest of the app. Behaviour and the
// public API are unchanged from the previous version (same props, same
// imports, same handlers), so this is a drop-in replacement.
//
// Everything goes through src/database/bookDB.ts (cloud RPCs + local Dexie
// cache in one file). Storage access (upload + download) works from the anon
// client too: the bucket policies gate on the books table itself (upload ->
// path reserved by create_book and live; download -> path of a live book),
// so no Supabase Auth session is needed. Errors are surfaced in red below.
//
// Self-contained: reads the admin identity (tenantId / username) from
// localStorage "currentUser" and loads courses via getCourses(), exactly like
// AdminDashboard does -- so it drops into the router with NO props:
//
//     <Route path="/admin/library" element={<AdminBookUpload />} />
//
// (Props are still accepted to override, e.g. for tests / storybook.)
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type Book, type MaterialType, formatFileSize,
  getBooks, uploadBookAndCache, authoriseBookAndRefresh,
  deleteBookAndRefresh, downloadBook, saveBlob,
} from "../database/bookDB";
import { getCourses } from "../database/courseDB";

export interface AdminCourseLite { id: string; name: string; }

interface Props {
  /** Optional override; otherwise read from localStorage "currentUser". */
  tenantId?: string;
  /** Optional override; otherwise read from localStorage "currentUser". */
  username?: string;
  /** Optional override; otherwise loaded via getCourses(). */
  courses?: AdminCourseLite[];
}

const MATERIAL_TYPES: { value: MaterialType; label: string }[] = [
  { value: "book", label: "Book" },
  { value: "reading_material", label: "Reading material" },
  { value: "presentation", label: "Presentation" },
  { value: "video", label: "Video" },
  { value: "other", label: "Other" },
];

const ACCEPTED = ".pdf,.epub,.mobi,.doc,.docx,.ppt,.pptx,.txt,.mp4,.mp3,.zip";

/** Leading icon + tint for each material type (Material "avatar" circle). */
const TYPE_ICON: Record<MaterialType, { emoji: string; bg: string }> = {
  book: { emoji: "📘", bg: "#e8f0fe" },
  reading_material: { emoji: "📄", bg: "#e6f4ea" },
  presentation: { emoji: "📊", bg: "#f3e8ff" },
  video: { emoji: "🎬", bg: "#fdeee0" },
  other: { emoji: "📦", bg: "#f1f3f4" },
};

// Scoped Material 3 stylesheet, rendered once inside .abu-root. Every rule
// is namespaced under an "abu-" class so nothing touches the host app.
const ABU_CSS = `
.abu-root{
  --abu-primary:#0b57d0; --abu-primary-dark:#0842a0;
  --abu-primary-cont:#d3e3fd; --abu-on-primary-cont:#041e49;
  --abu-surf-cont:#f0f4f9; --abu-surf-high:#e9eef6;
  --abu-ink:#1f1f1f; --abu-ink-2:#444746; --abu-ink-3:#5f6368;
  --abu-outline:#c4c7c5;
  --abu-error:#b3261e; --abu-error-cont:#fce8e6;
  --abu-green:#0d652d; --abu-green-cont:#e6f4ea;
  --abu-amber:#96601f; --abu-amber-cont:#fef7e0;
  max-width:960px; margin:0 auto; padding:8px 16px 48px;
  font-family:Roboto,'Segoe UI',system-ui,-apple-system,Arial,sans-serif;
  color:var(--abu-ink); line-height:1.45;
  -webkit-tap-highlight-color:transparent;
}
.abu-root, .abu-root *, .abu-root *::before, .abu-root *::after{box-sizing:border-box}

/* ---------- buttons ---------- */
.abu-btn{
  position:relative; overflow:hidden; display:inline-flex; align-items:center;
  justify-content:center; gap:8px; border:none; cursor:pointer; font:inherit;
  font-weight:600; border-radius:999px; user-select:none; text-transform:none;
  touch-action:manipulation; white-space:nowrap;
  transition:background .18s, color .18s, box-shadow .18s, transform .1s;
}
.abu-btn::after{
  content:""; position:absolute; inset:0; background:currentColor;
  opacity:0; transition:opacity .25s; border-radius:inherit; pointer-events:none;
}
.abu-btn:hover::after{opacity:.08}
.abu-btn:active::after{opacity:.16}
.abu-btn:active{transform:scale(.97)}
.abu-btn:focus-visible{outline:2px solid var(--abu-primary); outline-offset:2px}
.abu-btn:disabled{cursor:default; pointer-events:none}

.abu-btn-filled{
  height:44px; padding:0 26px; font-size:14px; letter-spacing:.2px;
  background:var(--abu-primary); color:#fff;
  box-shadow:0 1px 2px rgba(11,87,208,.35), 0 2px 6px rgba(11,87,208,.22);
}
.abu-btn-filled:hover{background:var(--abu-primary-dark)}
.abu-btn-filled:disabled{
  background:#e7ebf2; color:#75797f; box-shadow:none;
}
.abu-btn-tonal{
  height:44px; padding:0 22px; font-size:14px;
  background:var(--abu-primary-cont); color:var(--abu-on-primary-cont);
}
.abu-btn-tonal:hover{background:#c2d7fb}
.abu-btn-tonal:disabled{background:#e6ecf5; color:#9aa1ab; box-shadow:none}
.abu-btn-text{height:44px; padding:0 16px; font-size:14px; background:transparent; color:var(--abu-primary)}
.abu-btn-text:hover{background:rgba(11,87,208,.08)}
.abu-btn-text.abu-danger{color:var(--abu-error)}
.abu-btn-text.abu-danger:hover{background:rgba(179,38,30,.08)}
.abu-btn-filled-error{height:32px; padding:0 16px; font-size:12.5px; background:var(--abu-error); color:#fff}
.abu-btn-filled-error:hover{background:#96271f}

.abu-btn-sm{height:32px; padding:0 14px; font-size:12.5px}
.abu-btn-sm.abu-btn-tonal:hover{background:#c2d7fb}

/* spinner */
.abu-spin{
  flex:none; width:15px; height:15px; border-radius:50%;
  border:2px solid currentColor; opacity:.9;
  border-bottom-color:transparent; border-left-color:transparent;
  animation:abu-rot .7s linear infinite;
}
@keyframes abu-rot{to{transform:rotate(360deg)}}

/* ---------- header ---------- */
.abu-header{display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; padding:18px 2px 0}
.abu-header-title-row{display:flex; align-items:center; gap:13px}
.abu-header-icon{
  flex:none; width:44px; height:44px; border-radius:14px;
  background:var(--abu-primary-cont); display:flex; align-items:center;
  justify-content:center; font-size:22px;
}
.abu-header-title{font-size:22px; font-weight:600; margin:0; letter-spacing:-.2px; color:var(--abu-ink); line-height:1.2}
.abu-header-sub{margin:3px 0 0; font-size:13px; color:var(--abu-ink-3)}

/* ---------- upload card ---------- */
.abu-card{
  background:#fff; border-radius:20px; padding:20px 22px; margin-top:18px;
  box-shadow:0 1px 2px rgba(60,64,67,.10), 0 2px 10px rgba(60,64,67,.08);
}
.abu-card-title{font-size:16px; font-weight:600; margin:0; color:var(--abu-ink); line-height:1.3}

.abu-grid{display:grid; grid-template-columns:1fr 1fr; gap:14px 16px; margin-top:16px}
.abu-span2{grid-column:1/-1}
.abu-footrow{grid-column:1/-1; display:flex; align-items:center; gap:16px; flex-wrap:wrap}
.abu-footrow .abu-check{flex:1 1 260px; min-width:0}
.abu-mlauto{margin-left:auto}
.abu-field{display:flex; flex-direction:column; min-width:0}
.abu-label{font-size:11.5px; font-weight:600; letter-spacing:.25px; color:var(--abu-ink-2); margin:0 0 6px; padding:0 3px; line-height:1.4}

.abu-input{
  width:100%; box-sizing:border-box; height:44px; padding:0 14px;
  font-family:inherit; font-size:14px; color:var(--abu-ink); line-height:44px;
  background:var(--abu-surf-cont); border:1.5px solid transparent;
  border-radius:12px; outline:none;
  transition:border-color .15s, background .15s, box-shadow .15s;
}
.abu-input:hover{background:var(--abu-surf-high)}
.abu-input:focus{
  background:#fff; border-color:var(--abu-primary);
  box-shadow:0 0 0 3px rgba(11,87,208,.13);
}
.abu-input::placeholder{color:#80868b}
select.abu-input{
  appearance:none; -webkit-appearance:none; padding-right:38px; cursor:pointer;
  background-image:url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23474749' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'><path d='m6 9 6 6 6-6'/></svg>");
  background-repeat:no-repeat; background-position:right 13px center; background-size:17px;
}

/* file picker zone — dashed drop target */
.abu-file{
  display:flex; align-items:center; gap:12px; padding:11px 14px;
  border:1.5px dashed #a8adb5; border-radius:14px;
  background:#fbfcfe; cursor:pointer;
  transition:border-color .15s, background .15s;
}
.abu-file:hover{border-color:var(--abu-primary); background:#f5f9ff}
.abu-file-ico{
  flex:none; width:42px; height:42px; border-radius:13px;
  background:var(--abu-primary-cont); display:flex; align-items:center;
  justify-content:center; font-size:20px;
}
.abu-file-txt{min-width:0; flex:1}
.abu-file-txt strong{display:block; font-size:13.5px; font-weight:600; color:var(--abu-ink); overflow:hidden; text-overflow:ellipsis; white-space:nowrap}
.abu-file-txt small{display:block; font-size:11.5px; color:var(--abu-ink-3); margin-top:2px}
.abu-file-browse{
  flex:none; height:32px; padding:0 16px; border-radius:999px;
  background:var(--abu-primary-cont); color:var(--abu-on-primary-cont);
  font-size:12.5px; font-weight:600; display:flex; align-items:center;
}
.abu-file input{display:none}
.abu-file.has-file{border-style:solid; border-color:var(--abu-outline)}
.abu-file.has-file .abu-file-ico{background:var(--abu-green-cont)}

/* allow-downloads checkbox */
.abu-check{
  display:flex; gap:11px; align-items:center; padding:10px 14px;
  background:var(--abu-surf-cont); border-radius:14px; cursor:pointer;
  transition:background .15s; min-height:44px; box-sizing:border-box;
}
.abu-check:hover{background:var(--abu-surf-high)}
.abu-check input{width:18px; height:18px; margin:0; accent-color:var(--abu-primary); cursor:pointer; flex:none}
.abu-check strong{font-size:13.5px; font-weight:600; color:var(--abu-ink)}
.abu-check small{display:block; font-size:11.5px; color:var(--abu-ink-3); margin-top:1px}

/* ---------- toasts ---------- */
.abu-toast{
  display:flex; gap:10px; align-items:flex-start; margin-top:18px;
  padding:11px 14px; border-radius:14px; font-size:13px; line-height:1.5;
}
.abu-toast-ico{
  flex:none; width:19px; height:19px; border-radius:50%; margin-top:1px;
  display:flex; align-items:center; justify-content:center;
  font-size:11px; font-weight:700; color:#fff;
}
.abu-toast-ok{background:var(--abu-green-cont); color:var(--abu-green)}
.abu-toast-ok .abu-toast-ico{background:var(--abu-green)}
.abu-toast-err{background:var(--abu-error-cont); color:var(--abu-error)}
.abu-toast-err .abu-toast-ico{background:var(--abu-error)}

/* ---------- progress ---------- */
.abu-progress{position:relative; overflow:hidden; height:4px; border-radius:2px; background:var(--abu-primary-cont); margin-top:14px}
.abu-progress::after{
  content:""; position:absolute; left:-40%; width:40%; top:0; bottom:0;
  border-radius:2px; background:var(--abu-primary);
  animation:abu-slide 1.1s cubic-bezier(.4,0,.2,1) infinite;
}
@keyframes abu-slide{to{left:100%}}

/* ---------- chips ---------- */
.abu-chips{display:flex; gap:8px; overflow-x:auto; padding:12px 2px 4px; scrollbar-width:thin}
.abu-chip{
  flex:none; display:inline-flex; align-items:center; gap:5px; height:32px;
  padding:0 14px; border-radius:10px; border:1px solid var(--abu-outline);
  background:#fff; color:var(--abu-ink-2); font:inherit; font-size:13px;
  font-weight:500; cursor:pointer; white-space:nowrap; text-transform:none;
  transition:background .15s, border-color .15s, color .15s;
  -webkit-tap-highlight-color:transparent;
}
.abu-chip:hover{background:var(--abu-surf-cont); border-color:#9aa0a6}
.abu-chip.is-on{
  background:var(--abu-primary-cont); border-color:transparent;
  color:var(--abu-on-primary-cont); font-weight:600;
}
.abu-chip-check{display:none; font-size:12px; font-weight:700}
.abu-chip.is-on .abu-chip-check{display:inline}

/* ---------- book list ---------- */
.abu-list-head{display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; margin-top:26px}
.abu-count{
  display:inline-flex; align-items:center; justify-content:center;
  min-width:22px; height:22px; padding:0 7px; margin-left:8px;
  border-radius:999px; background:var(--abu-primary-cont);
  color:var(--abu-on-primary-cont); font-size:11.5px; font-weight:700;
  vertical-align:2px;
}
.abu-books{display:flex; flex-direction:column; gap:10px; margin-top:12px}
.abu-book{
  display:flex; gap:13px; padding:14px 16px;
  background:var(--abu-surf-cont); border-radius:18px;
  transition:background .15s, box-shadow .15s;
}
.abu-book:hover{background:var(--abu-surf-high)}
.abu-book-ico{
  flex:none; width:44px; height:44px; border-radius:14px;
  display:flex; align-items:center; justify-content:center; font-size:21px;
}
.abu-book-main{flex:1; min-width:0}
.abu-book-title-row{display:flex; align-items:flex-start; justify-content:space-between; gap:8px 12px; flex-wrap:wrap}
.abu-book-title{font-size:15px; font-weight:600; line-height:1.4; min-width:0; overflow-wrap:anywhere; color:var(--abu-ink)}
.abu-pill{
  flex:none; display:inline-block; padding:3px 10px; border-radius:999px;
  font-size:11px; font-weight:600; letter-spacing:.3px;
}
.abu-pill-ok{background:#d1f0dc; color:var(--abu-green)}
.abu-pill-pending{background:var(--abu-amber-cont); color:var(--abu-amber)}
.abu-book-sub{font-size:12.5px; color:var(--abu-ink-2); margin-top:3px; overflow-wrap:anywhere}
.abu-book-meta{font-size:12px; color:var(--abu-ink-3); margin-top:3px}
.abu-book-actions{display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:12px}
.abu-confirm{display:inline-flex; align-items:center; gap:8px; flex-wrap:wrap}
.abu-confirm-q{font-size:13px; font-weight:600; color:var(--abu-error)}

/* ---------- empty / list states ---------- */
.abu-liststate{font-size:13px; color:var(--abu-ink-3); padding:18px 4px; margin:0}
.abu-empty{text-align:center; padding:52px 20px; background:var(--abu-surf-cont); border-radius:18px; margin-top:12px}
.abu-empty-ico{font-size:36px}
.abu-empty-title{font-size:15px; font-weight:600; margin:12px 0 0; color:var(--abu-ink)}
.abu-empty-sub{font-size:13px; color:var(--abu-ink-3); margin:4px 0 0}

/* ---------- mobile ---------- */
@media (max-width:640px){
  .abu-root{padding:4px 12px 40px}
  .abu-card{padding:16px; border-radius:16px}
  .abu-header-icon{width:38px; height:38px; border-radius:12px; font-size:19px}
  .abu-header-title{font-size:19px}
  .abu-grid{grid-template-columns:1fr}
  .abu-header .abu-btn-tonal{margin-left:auto}
  .abu-footrow .abu-check{flex:1 1 100%}
  .abu-mlauto{margin-left:0; width:100%}
  .abu-mlauto .abu-btn-filled{width:100%}
  .abu-book{padding:12px}
  .abu-book-actions .abu-btn-sm{flex:1 1 auto}
}
`;

export default function AdminBookUpload(props: Props = {}) {
  const { tenantId: propTenantId, username: propUsername, courses: propCourses } = props;
  const [books, setBooks] = useState<Book[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Inline delete confirmation -- App.tsx suppresses window.confirm (it
  // returns false always), so the confirm must be a state-driven UI, not a
  // native dialog, or Delete would silently never fire.
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Self-load admin identity + courses so this screen needs no props in the
  // router (mirrors AdminDashboard). `ready` flips false->true once the local
  // read settles, so we never fire the books refresh against empty identity.
  const [loadedTenantId, setLoadedTenantId] = useState("");
  const [loadedUsername, setLoadedUsername] = useState("");
  const [loadedCourses, setLoadedCourses] = useState<AdminCourseLite[]>([]);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    try {
      const me = JSON.parse(localStorage.getItem("currentUser") || "{}");
      setLoadedTenantId(me?.tenantId || me?.tenant_id || "");
      setLoadedUsername(me?.username || "");
    } catch { /* not signed in -- handled by the ready && !tenantId guard below */ }
    getCourses()
      .then((cs: any[]) =>
        setLoadedCourses((cs || []).map((c: any) => ({ id: String(c.id), name: c.name || c.title || "Untitled" }))),
      )
      .catch(() => setLoadedCourses([]))
      .finally(() => setReady(true));
  }, []);

  // Effective values: a prop overrides the self-loaded value.
  const tenantId = propTenantId || loadedTenantId;
  const username = propUsername || loadedUsername;
  const courses = propCourses ?? loadedCourses;

  // upload form
  const [courseId, setCourseId] = useState("");
  const [materialType, setMaterialType] = useState<MaterialType>("book");
  const [title, setTitle] = useState("");
  const [author, setAuthor] = useState("");
  const [description, setDescription] = useState("");
  const [authoriseNow, setAuthoriseNow] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [courseFilter, setCourseFilter] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    if (!tenantId || !username) return;
    setLoading(true);
    setError(null);
    try {
      setBooks(await getBooks(tenantId, username, { force: true }));
    } catch (e: any) {
      setError(e?.message || "Failed to load books.");
    } finally {
      setLoading(false);
    }
  }, [tenantId, username]);

  useEffect(() => { refresh(); }, [refresh]);

  // default the upload course to the first available course
  useEffect(() => {
    if (!courseId && courses.length > 0) setCourseId(courses[0].id);
  }, [courses, courseId]);

  const courseName = useCallback(
    (id: string) => courses.find((c) => c.id === id)?.name ?? "—",
    [courses],
  );

  const typeLabel = useCallback(
    (t: MaterialType) => MATERIAL_TYPES.find((x) => x.value === t)?.label ?? t,
    [],
  );

  const visibleBooks = useMemo(
    () => (courseFilter ? books.filter((b) => b.courseId === courseFilter) : books),
    [books, courseFilter],
  );

  const handleUpload = async () => {
    if (!file) { setError("Choose a file first."); return; }
    if (!courseId) { setError("Choose the course this material belongs to."); return; }
    setUploading(true);
    setError(null);
    setNotice(null);
    try {
      const book = await uploadBookAndCache({
        tenantId, username, courseId, file,
        title: title.trim() || undefined,
        author: author.trim() || undefined,
        description: description.trim() || undefined,
        materialType,
        authorise: authoriseNow,
      });
      setBooks((prev) => [book, ...prev.filter((b) => b.id !== book.id)]);
      setNotice(authoriseNow
        ? `"${book.title}" uploaded — downloads are allowed for its course members.`
        : `"${book.title}" uploaded — members can see it, but downloads stay locked until you allow them.`);
      setTitle(""); setAuthor(""); setDescription("");
      setAuthoriseNow(false); setFile(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
    } catch (e: any) {
      setError(e?.message || "Upload failed.");
    } finally {
      setUploading(false);
    }
  };

  const toggleDownloads = async (book: Book) => {
    setBusyId(book.id);
    setError(null);
    setNotice(null);
    try {
      setBooks(await authoriseBookAndRefresh(tenantId, username, book.id, !book.isAuthorised));
      setNotice(book.isAuthorised
        ? `"${book.title}" — downloads disabled. Members still see it on their course shelf, but the Download button is locked.`
        : `"${book.title}" — downloads allowed. Members can now download it.`);
    } catch (e: any) {
      setError(e?.message || "Failed to change the download setting.");
    } finally {
      setBusyId(null);
    }
  };

  // Delete is a two-step inline confirm: click Delete -> the card swaps its
  // actions for "Delete this book? [Confirm] [Cancel]". No window.confirm --
  // it is suppressed globally in App.tsx (always returns false), which would
  // make the old confirm silently cancel every delete.
  const confirmDelete = async (book: Book) => {
    setBusyId(book.id);
    setError(null);
    setNotice(null);
    setConfirmDeleteId(null);
    try {
      setBooks(await deleteBookAndRefresh(tenantId, username, book.id));
      setNotice(`"${book.title}" deleted.`);
    } catch (e: any) {
      setError(e?.message || "Delete failed.");
    } finally {
      setBusyId(null);
    }
  };

  const download = async (book: Book) => {
    setBusyId(book.id);
    setError(null);
    try {
      const blob = await downloadBook(tenantId, username, book);
      saveBlob(blob, book.fileName);
    } catch (e: any) {
      setError(e?.message || "Download failed.");
    } finally {
      setBusyId(null);
    }
  };

  // Not signed in (or no tenant identity) -- show a clear message instead of
  // hanging on "Loading books…". All hooks above have already run, so this
  // early return keeps hook order stable.
  if (ready && !tenantId) {
    return (
      <div className="abu-root">
        <style>{ABU_CSS}</style>
        <div className="abu-empty" style={{ marginTop: 24 }}>
          <div className="abu-empty-ico" aria-hidden="true">🔒</div>
          <p className="abu-empty-title">Library</p>
          <p className="abu-empty-sub">Sign in as an admin to manage the book library.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="abu-root">
      <style>{ABU_CSS}</style>

      {/* ------------------------------- header ------------------------------- */}
      <header className="abu-header">
        <div className="abu-header-title-row">
          <span className="abu-header-icon" aria-hidden="true">📚</span>
          <div>
            <h2 className="abu-header-title">Reading materials</h2>
            <p className="abu-header-sub">Upload books and manage what your trainees can download</p>
          </div>
        </div>
        <button
          className="abu-btn abu-btn-tonal abu-btn-sm"
          disabled={loading}
          onClick={refresh}
        >
          {loading ? (<><span className="abu-spin" />Loading…</>) : "Refresh"}
        </button>
      </header>
      {loading && <div className="abu-progress" aria-hidden="true" />}

      {/* ------------------------------ upload form ----------------------------- */}
      <section className="abu-card">
        <h3 className="abu-card-title">Upload reading material / book</h3>

        <div className="abu-grid">
          <div className="abu-field">
            <label className="abu-label">Course *</label>
            <select className="abu-input" value={courseId} onChange={(e) => setCourseId(e.target.value)}>
              {courses.length === 0 && <option value="">No courses available</option>}
              {courses.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>

          <div className="abu-field">
            <label className="abu-label">Material type</label>
            <select
              className="abu-input"
              value={materialType}
              onChange={(e) => setMaterialType(e.target.value as MaterialType)}
            >
              {MATERIAL_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
            </select>
          </div>

          <div className="abu-field abu-span2">
            <label className="abu-label">Title</label>
            <input
              className="abu-input"
              value={title}
              placeholder="Defaults to the file name"
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>

          <div className="abu-field">
            <label className="abu-label">Author</label>
            <input className="abu-input" value={author} placeholder="Optional" onChange={(e) => setAuthor(e.target.value)} />
          </div>

          <div className="abu-field">
            <label className="abu-label">Description</label>
            <input className="abu-input" value={description} placeholder="Optional" onChange={(e) => setDescription(e.target.value)} />
          </div>

          <div className="abu-field abu-span2">
            <label className="abu-label">File *</label>
            <label className={`abu-file${file ? " has-file" : ""}`} htmlFor="abu-file-input">
              <span className="abu-file-ico" aria-hidden="true">{file ? "📄" : "📁"}</span>
              <span className="abu-file-txt">
                <strong>{file ? file.name : "Tap to choose a file"}</strong>
                <small>
                  {file
                    ? `${formatFileSize(file.size)} · tap to change`
                    : "PDF, EPUB, DOC, PPT, TXT, MP4, MP3 or ZIP · up to 100 MB"}
                </small>
              </span>
              <span className="abu-file-browse">Browse</span>
              <input
                id="abu-file-input"
                ref={fileInputRef}
                type="file"
                accept={ACCEPTED}
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              />
            </label>
          </div>

          <div className="abu-footrow">
            <label className="abu-check">
              <input
                type="checkbox"
                checked={authoriseNow}
                onChange={(e) => setAuthoriseNow(e.target.checked)}
              />
              <span>
                <strong>Allow downloads immediately</strong>
                <small>Members always see the book; while downloads are locked the Download button stays disabled.</small>
              </span>
            </label>
            <div className="abu-mlauto">
              <button
                className="abu-btn abu-btn-filled"
                disabled={uploading || !file || !courseId}
                onClick={handleUpload}
              >
                {uploading ? (<><span className="abu-spin" />Uploading…</>) : "Upload"}
              </button>
            </div>
          </div>
        </div>
      </section>

      {error && (
        <div className="abu-toast abu-toast-err" role="alert">
          <span className="abu-toast-ico" aria-hidden="true">!</span>
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="abu-toast abu-toast-ok">
          <span className="abu-toast-ico" aria-hidden="true">✓</span>
          <span>{notice}</span>
        </div>
      )}

      {/* ------------------------------ books list ------------------------------ */}
      <div className="abu-list-head">
        <h3 className="abu-card-title">
          Books &amp; materials<span className="abu-count">{visibleBooks.length}</span>
        </h3>
      </div>

      <div className="abu-chips" role="group" aria-label="Filter by course">
        <button
          className={`abu-chip${courseFilter === "" ? " is-on" : ""}`}
          onClick={() => setCourseFilter("")}
        >
          <span className="abu-chip-check" aria-hidden="true">✓</span>All courses
        </button>
        {courses.map((c) => (
          <button
            key={c.id}
            className={`abu-chip${courseFilter === c.id ? " is-on" : ""}`}
            onClick={() => setCourseFilter(c.id)}
          >
            <span className="abu-chip-check" aria-hidden="true">✓</span>{c.name}
          </button>
        ))}
      </div>

      {loading && books.length === 0 ? (
        <p className="abu-liststate">Loading books…</p>
      ) : visibleBooks.length === 0 ? (
        courseFilter ? (
          <p className="abu-liststate">No books in this course.</p>
        ) : (
          <div className="abu-empty">
            <div className="abu-empty-ico" aria-hidden="true">📚</div>
            <p className="abu-empty-title">No books yet</p>
            <p className="abu-empty-sub">Upload the first one above.</p>
          </div>
        )
      ) : (
        <div className="abu-books">
          {visibleBooks.map((b) => {
            const busy = busyId === b.id;
            const icon = TYPE_ICON[b.materialType] ?? TYPE_ICON.other;
            return (
              <article key={b.id} className="abu-book">
                <span className="abu-book-ico" style={{ background: icon.bg }} aria-hidden="true">
                  {icon.emoji}
                </span>
                <div className="abu-book-main">
                  <div className="abu-book-title-row">
                    <span className="abu-book-title">{b.title}</span>
                    {b.isAuthorised
                      ? <span className="abu-pill abu-pill-ok">Downloads ON</span>
                      : <span className="abu-pill abu-pill-pending">Downloads OFF</span>}
                  </div>
                  <div className="abu-book-sub">
                    {b.fileName}{b.author ? ` — ${b.author}` : ""}
                  </div>
                  <div className="abu-book-meta">
                    {typeLabel(b.materialType)} · {courseName(b.courseId)} · {formatFileSize(b.fileSize)} · ↓ {b.downloadCount ?? 0} downloads
                  </div>
                  <div className="abu-book-actions">
                    {confirmDeleteId === b.id ? (
                      <span className="abu-confirm">
                        <span className="abu-confirm-q">Delete this book?</span>
                        <button
                          className="abu-btn abu-btn-filled-error"
                          disabled={busy}
                          onClick={() => confirmDelete(b)}
                        >
                          Confirm
                        </button>
                        <button
                          className="abu-btn abu-btn-sm abu-btn-text"
                          disabled={busy}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          Cancel
                        </button>
                      </span>
                    ) : (
                      <>
                        <button
                          className="abu-btn abu-btn-sm abu-btn-tonal"
                          disabled={busy}
                          onClick={() => toggleDownloads(b)}
                        >
                          {b.isAuthorised ? "Disable downloads" : "Allow downloads"}
                        </button>
                        <button
                          className="abu-btn abu-btn-sm abu-btn-text"
                          disabled={busy}
                          onClick={() => download(b)}
                        >
                          Download
                        </button>
                        <button
                          className="abu-btn abu-btn-sm abu-btn-text abu-danger"
                          disabled={busy}
                          onClick={() => setConfirmDeleteId(b.id)}
                        >
                          Delete
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
