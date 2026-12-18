import { useCallback, useEffect, useMemo, useState } from "react";
import type { Book, MaterialType } from "../database/db";
import {
  getBooksForCourses,
  syncBooks,
  downloadBook,
  saveBlob,
  formatFileSize,
  canDownloadBook,
} from "../database/bookDB";

/* ------------------------------------------------------------------ */
/*  CourseBooks — "Course Books & Materials" section                    */
/*                                                                     */
/*  Shared by TrainerDashboard (theme="purple") and UserDashboard      */
/*  (theme="blue"). Shows every book / reading material attached to    */
/*  the courses the current user belongs to.                           */
/*                                                                     */
/*  ADMIN DOWNLOAD CONTROL: every book carries an isAuthorised flag    */
/*  (the "Allow downloads" switch in the Admin Library). While it is   */
/*  OFF the book is still listed here, but the download button is      */
/*  locked — and the server re-checks it inside record_book_download,  */
/*  so a tampered client cannot fetch the bytes either.               */
/*                                                                     */
/*  Data strategy (same stale-while-revalidate as the dashboards):     */
/*   1. localStorage cache paints synchronously on mount;             */
/*   2. local Dexie rows (getBooksForCourses) paint next;              */
/*   3. syncBooks() refreshes from the cloud in the background and     */
/*      swaps the list in place; the cache is rewritten so the next    */
/*      visit is instant. A failure keeps the current paint.           */
/* ------------------------------------------------------------------ */

type Theme = "purple" | "blue";

export interface CourseBooksCourse {
  id: string;
  name: string;
}

const MATERIAL_META: Record<MaterialType, { label: string; icon: string }> = {
  book: { label: "Book", icon: "📘" },
  reading_material: { label: "Reading", icon: "📄" },
  presentation: { label: "Slides", icon: "📊" },
  video: { label: "Video", icon: "🎬" },
  other: { label: "File", icon: "📁" },
};

function cacheKey(tenantId?: string, username?: string): string {
  return `cb_books_cache_v1_${tenantId || "t"}_${username || "u"}`;
}

function readCachedBooks(tenantId?: string, username?: string): Book[] {
  if (!tenantId || !username) return [];
  try {
    const raw = localStorage.getItem(cacheKey(tenantId, username));
    return raw ? (JSON.parse(raw) as Book[]) : [];
  } catch {
    return [];
  }
}

function writeCachedBooks(tenantId: string, username: string, books: Book[]): void {
  try {
    localStorage.setItem(cacheKey(tenantId, username), JSON.stringify(books));
  } catch {}
}

/* Scoped stylesheet — every rule prefixed "cb-", theme accents via CSS
   variables so the same component matches the purple (trainer) and blue
   (trainee) dashboards. */
const CB_CSS = `
.cb-root { font-family:'Roboto','Segoe UI',-apple-system,BlinkMacSystemFont,'Helvetica Neue',Arial,sans-serif;
  color:#1C1B1F; margin-top:30px; min-width:0; }
.cb-root *, .cb-root *::before, .cb-root *::after { box-sizing:border-box; }
.cb-root.cb-purple { --cb-accent:#6750A4; --cb-accent-hover:#7965A8; --cb-tint:#EADDFF; --cb-accent-ink:#4F4587;
  --cb-canvas:#FEF7FF; --cb-stroke:#CAC4D0; --cb-ink:#1C1B1F; --cb-ink2:#49454F; }
.cb-root.cb-blue { --cb-accent:#0878B9; --cb-accent-hover:#0A6AA0; --cb-tint:#E8F4FB; --cb-accent-ink:#075985;
  --cb-canvas:#F3F8FC; --cb-stroke:#DCEAF2; --cb-ink:#242424; --cb-ink2:#616161; }

.cb-head { display:flex; align-items:center; flex-wrap:wrap; gap:10px; margin:0 0 14px; }
.cb-title { margin:0; font-size:clamp(17px,2vw,20px); font-weight:600; color:var(--cb-ink); letter-spacing:-.01em; }
.cb-count { background:#fff; border:1px solid var(--cb-stroke); border-radius:999px; padding:3px 11px;
  font-size:12px; font-weight:600; color:var(--cb-ink2); white-space:nowrap; }
.cb-refresh { margin-left:auto; width:32px; height:32px; border-radius:8px; border:1px solid var(--cb-stroke);
  background:#fff; color:var(--cb-ink2); display:flex; align-items:center; justify-content:center; cursor:pointer;
  transition:background .12s, color .12s; }
.cb-refresh:hover { background:var(--cb-canvas); color:var(--cb-accent); }
.cb-refresh:disabled { opacity:.5; cursor:default; }
.cb-refresh:focus-visible, .cb-chip:focus-visible, .cb-dl:focus-visible { outline:2px solid var(--cb-accent); outline-offset:2px; }

.cb-chips { display:flex; gap:8px; flex-wrap:wrap; margin:0 0 14px; }
.cb-chip { border:1px solid var(--cb-stroke); background:#fff; color:var(--cb-ink2); border-radius:999px;
  padding:6px 14px; font:inherit; font-size:12.5px; font-weight:600; cursor:pointer; max-width:200px;
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis; transition:background .12s, color .12s; }
.cb-chip:hover { background:var(--cb-canvas); }
.cb-chip.active { background:var(--cb-tint); color:var(--cb-accent-ink); border-color:var(--cb-tint); }

.cb-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(290px,100%),1fr));
  gap:clamp(12px,1.6vw,18px); }
.cb-card { background:#fff; border:1px solid var(--cb-stroke); border-radius:12px; padding:16px;
  display:flex; flex-direction:column; gap:10px; min-width:0; box-shadow:0 2px 8px rgba(15,55,80,.05);
  transition:box-shadow .18s ease, transform .18s ease; }
.cb-card:hover { transform:translateY(-2px); box-shadow:0 8px 20px rgba(15,55,80,.10); }

.cb-ico { width:44px; height:44px; border-radius:12px; background:var(--cb-tint); display:flex;
  align-items:center; justify-content:center; font-size:22px; flex-shrink:0; }
.cb-row1 { display:flex; align-items:center; gap:12px; min-width:0; }
.cb-titlerow { flex:1; min-width:0; }
.cb-title3 { margin:0; font-size:15px; font-weight:600; color:var(--cb-ink); line-height:1.35;
  display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden;
  overflow-wrap:anywhere; }
.cb-coursepill { display:inline-flex; align-items:center; gap:5px; background:var(--cb-tint);
  color:var(--cb-accent-ink); border-radius:999px; padding:2px 10px; font-size:11px; font-weight:600;
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:100%; }
.cb-desc { margin:0; font-size:12.5px; line-height:1.5; color:var(--cb-ink2);
  display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden;
  overflow-wrap:anywhere; }
.cb-meta { display:flex; align-items:center; flex-wrap:wrap; gap:6px 10px; font-size:12px;
  color:var(--cb-ink2); font-variant-numeric:tabular-nums; }
.cb-dot { width:3px; height:3px; border-radius:50%; background:var(--cb-ink2); opacity:.55; flex-shrink:0; }

.cb-dl { border:none; border-radius:999px; height:40px; display:inline-flex; align-items:center;
  justify-content:center; gap:8px; padding:0 18px; font:inherit; font-size:13px; font-weight:600;
  cursor:pointer; white-space:nowrap; transition:background .15s, color .15s; }
.cb-dl-allowed { background:var(--cb-accent); color:#fff; }
.cb-dl-allowed:hover { background:var(--cb-accent-hover); }
.cb-dl-allowed:active { transform:scale(.98); }
.cb-dl-locked { background:var(--cb-canvas); color:var(--cb-ink2); cursor:not-allowed; border:1px dashed var(--cb-stroke); }
.cb-dl-busy { background:var(--cb-accent); color:#fff; cursor:progress; opacity:.85; }
.cb-dlwrap { display:flex; flex-direction:column; gap:5px; margin-top:auto; }
.cb-locknote { font-size:11px; color:var(--cb-ink2); display:flex; align-items:center; gap:5px; }
.cb-spinner { width:15px; height:15px; border-radius:50%; border:2px solid rgba(255,255,255,.35);
  border-top-color:#fff; animation:cb-spin .8s linear infinite; flex-shrink:0; }
@keyframes cb-spin { to { transform:rotate(360deg); } }

.cb-skel { border-radius:10px; background:linear-gradient(100deg,#E8E4EB 40%,#F4F1F6 50%,#E8E4EB 60%);
  background-size:200% 100%; animation:cb-shimmer 1.3s infinite linear; }
@keyframes cb-shimmer { to { background-position:-200% 0; } }

.cb-empty { background:#fff; border:1px dashed var(--cb-stroke); border-radius:12px; padding:40px 24px;
  text-align:center; }
.cb-empty-ico { font-size:30px; margin:0 0 8px; }
.cb-empty-sub { margin:0; font-size:13.5px; color:var(--cb-ink2); line-height:1.6; }

.cb-toast { position:fixed; left:50%; bottom:26px; transform:translateX(-50%); z-index:80;
  display:flex; align-items:center; gap:8px; background:#1C1B1F; color:#fff; border-radius:999px;
  padding:10px 18px; font-size:13px; font-weight:600; box-shadow:0 8px 24px rgba(0,0,0,.28);
  max-width:min(420px, calc(100vw - 32px)); animation:cb-rise .25s ease; }
.cb-toast-err { background:#B3261E; }
.cb-toast span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
@keyframes cb-rise { from { opacity:0; transform:translate(-50%, 8px); } to { opacity:1; transform:translate(-50%, 0); } }

@media (max-width:520px) {
  .cb-grid { gap:10px; }
  .cb-card { padding:14px; }
  .cb-chip { padding:5px 12px; font-size:12px; }
}
@media (prefers-reduced-motion: reduce) {
  .cb-root *, .cb-root *::before, .cb-root *::after { animation:none !important; transition:none !important; }
}
`;

export default function CourseBooks({
  tenantId,
  username,
  role,
  courses,
  theme = "blue",
  showRefresh = true,
}: {
  tenantId?: string;
  username?: string;
  role?: string;
  courses: CourseBooksCourse[];
  theme?: Theme;
  /* Hides the manual cloud-refresh icon — the UserDashboard opens this
     section from its rail and data loads on mount, so the icon is noise
     there. Default true keeps it on every other page. */
  showRefresh?: boolean;
}) {
  const [books, setBooks] = useState<Book[]>(() => readCachedBooks(tenantId, username));
  const [loading, setLoading] = useState<boolean>(() => books.length === 0);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; kind: "ok" | "err" } | null>(null);
  const [activeCourse, setActiveCourse] = useState<string>("all");

  const courseIds = useMemo(() => courses.map((c) => c.id), [courses]);
  const courseKey = useMemo(() => [...courseIds].sort().join(","), [courseIds]);

  const courseNameOf = useCallback(
    (courseId: string) => courses.find((c) => c.id === courseId)?.name || "Course",
    [courses],
  );

  /* Load: cache (already painted) → local Dexie → background cloud sync. */
  const loadBooks = useCallback(
    async (force = false) => {
      if (!tenantId || !username || courseIds.length === 0) {
        setLoading(false);
        return;
      }
      if (force) setRefreshing(true);

      // 1) Local Dexie — instant, works fully offline. Only paints when the
      //    synchronous cache did not (never clobber a cached paint with
      //    a smaller list).
      try {
        const local = await getBooksForCourses(tenantId, courseIds);
        setBooks((prev) => (prev.length > 0 && !force ? prev : local));
      } catch (e) {
        console.warn("CourseBooks: local read failed", e);
      }
      setLoading(false);

      // 2) Cloud — SECURITY DEFINER fetch_books returns every live book of
      //    this user's courses (syncBooks merges it into Dexie, drops rows
      //    the cloud stopped returning). Failures keep the current paint.
      if (typeof navigator !== "undefined" && navigator.onLine) {
        try {
          await syncBooks(tenantId, username);
          const fresh = await getBooksForCourses(tenantId, courseIds);
          if (fresh.length > 0) {
            setBooks(fresh);
            writeCachedBooks(tenantId, username, fresh);
          }
        } catch (e) {
          console.warn("CourseBooks: cloud refresh failed — keeping local paint", e);
        }
      }
      setRefreshing(false);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tenantId, username, courseKey],
  );

  useEffect(() => {
    loadBooks();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [courseKey, tenantId, username]);

  /* Toast auto-dismiss */
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3600);
    return () => clearTimeout(t);
  }, [toast]);

  const visibleBooks = useMemo(() => {
    const byCourse = activeCourse === "all" ? books : books.filter((b) => b.courseId === activeCourse);
    return byCourse;
  }, [books, activeCourse]);

  async function handleDownload(book: Book) {
    if (!tenantId || !username || busyId) return;
    if (!canDownloadBook(role, book)) return; // locked by the admin — server re-checks anyway
    setBusyId(book.id);
    try {
      const blob = await downloadBook(tenantId, username, book);
      saveBlob(blob, book.fileName);
      setBooks((prev) =>
        prev.map((b) => (b.id === book.id ? { ...b, downloadCount: (b.downloadCount ?? 0) + 1 } : b)),
      );
      setToast({ text: `“${book.fileName}” downloaded`, kind: "ok" });
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      setToast({
        text: /not authorised/i.test(msg)
          ? "Downloads are disabled for this material — ask your administrator."
          : "Download failed — check your connection and try again.",
        kind: "err",
      });
    } finally {
      setBusyId(null);
    }
  }

  const hasCourses = courseIds.length > 0;
  const showChips = hasCourses && courses.length > 1 && books.length > 0;

  return (
    <section id="course-books" className={`cb-root cb-${theme}`}>
      <style>{CB_CSS}</style>

      <div className="cb-head">
        <h2 className="cb-title">Course Books &amp; Materials</h2>
        {!loading && hasCourses && books.length > 0 && (
          <span className="cb-count">{visibleBooks.length} of {books.length}</span>
        )}
        {showRefresh && hasCourses && (
          <button
            className="cb-refresh"
            onClick={() => loadBooks(true)}
            disabled={refreshing || loading}
            title="Refresh books from cloud"
            aria-label="Refresh books"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={refreshing ? { animation: "cb-spin .8s linear infinite" } : undefined}>
              <polyline points="23 4 23 10 17 10" />
              <polyline points="1 20 1 14 7 14" />
              <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
            </svg>
          </button>
        )}
      </div>

      {/* course filter chips — only when there is more than one course */}
      {showChips && (
        <div className="cb-chips">
          <button
            className={`cb-chip${activeCourse === "all" ? " active" : ""}`}
            onClick={() => setActiveCourse("all")}
          >
            All courses
          </button>
          {courses.map((c) => (
            <button
              key={c.id}
              className={`cb-chip${activeCourse === c.id ? " active" : ""}`}
              onClick={() => setActiveCourse(c.id)}
              title={c.name}
            >
              {c.name}
            </button>
          ))}
        </div>
      )}

      {loading && (
        <div className="cb-grid">
          <div className="cb-card"><div className="cb-row1"><div className="cb-skel" style={{ width: 44, height: 44, borderRadius: 12, flexShrink: 0 }} /><div style={{ flex: 1, minWidth: 0 }}><div className="cb-skel" style={{ height: 15, width: "70%", marginBottom: 8, borderRadius: 4 }} /><div className="cb-skel" style={{ height: 11, width: "40%", borderRadius: 4 }} /></div></div><div className="cb-skel" style={{ height: 40, borderRadius: 999, marginTop: 4 }} /></div>
          <div className="cb-card"><div className="cb-row1"><div className="cb-skel" style={{ width: 44, height: 44, borderRadius: 12, flexShrink: 0 }} /><div style={{ flex: 1, minWidth: 0 }}><div className="cb-skel" style={{ height: 15, width: "60%", marginBottom: 8, borderRadius: 4 }} /><div className="cb-skel" style={{ height: 11, width: "35%", borderRadius: 4 }} /></div></div><div className="cb-skel" style={{ height: 40, borderRadius: 999, marginTop: 4 }} /></div>
        </div>
      )}

      {!loading && !hasCourses && (
        <div className="cb-empty">
          <p className="cb-empty-ico" aria-hidden="true">📚</p>
          <p className="cb-empty-sub">No courses yet — books and materials attached to your courses will appear here.</p>
        </div>
      )}

      {!loading && hasCourses && books.length === 0 && (
        <div className="cb-empty">
          <p className="cb-empty-ico" aria-hidden="true">📚</p>
          <p className="cb-empty-sub">No books or reading materials have been attached to your courses yet.</p>
        </div>
      )}

      {!loading && books.length > 0 && visibleBooks.length === 0 && (
        <div className="cb-empty">
          <p className="cb-empty-ico" aria-hidden="true">🔎</p>
          <p className="cb-empty-sub">No materials for this course.</p>
        </div>
      )}

      {!loading && visibleBooks.length > 0 && (
        <div className="cb-grid">
          {visibleBooks.map((book) => {
            const meta = MATERIAL_META[book.materialType] ?? MATERIAL_META.other;
            const allowed = canDownloadBook(role, book);
            const busy = busyId === book.id;
            return (
              <div className="cb-card" key={book.id}>
                <div className="cb-row1">
                  <div className="cb-ico" aria-hidden="true">{meta.icon}</div>
                  <div className="cb-titlerow">
                    <h3 className="cb-title3">{book.title || book.fileName}</h3>
                  </div>
                </div>

                <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                  <span className="cb-coursepill" title={courseNameOf(book.courseId)}>
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" /><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" /></svg>
                    {courseNameOf(book.courseId)}
                  </span>
                </div>

                {book.description ? <p className="cb-desc">{book.description}</p> : null}

                <div className="cb-meta">
                  <span>{meta.label}</span>
                  <span className="cb-dot" aria-hidden="true" />
                  <span>{formatFileSize(book.fileSize)}</span>
                  <span className="cb-dot" aria-hidden="true" />
                  <span>{book.downloadCount ?? 0} download{(book.downloadCount ?? 0) === 1 ? "" : "s"}</span>
                </div>

                <div className="cb-dlwrap">
                  {!allowed && !busy && (
                    <span className="cb-locknote">
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><circle cx="12" cy="12" r="10" /><line x1="12" y1="8" x2="12" y2="12" /><line x1="12" y1="16" x2="12.01" y2="16" /></svg>
                      Your administrator can enable downloads.
                    </span>
                  )}
                  <button
                    className={`cb-dl ${busy ? "cb-dl-busy" : allowed ? "cb-dl-allowed" : "cb-dl-locked"}`}
                    onClick={() => handleDownload(book)}
                    disabled={busy || !allowed}
                    title={allowed ? `Download ${book.fileName}` : "Downloads are disabled by your administrator"}
                    aria-label={allowed ? `Download ${book.title || book.fileName}` : "Downloads disabled by administrator"}
                  >
                    {busy ? (
                      <>
                        <span className="cb-spinner" aria-hidden="true" />
                        <span>Downloading…</span>
                      </>
                    ) : allowed ? (
                      <>
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="7 10 12 15 17 10" /><line x1="12" y1="15" x2="12" y2="3" /></svg>
                        <span>Download</span>
                      </>
                    ) : (
                      <>
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><rect x="3" y="11" width="18" height="11" rx="2" ry="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></svg>
                        <span>Downloads disabled</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {toast && (
        <div className={`cb-toast${toast.kind === "err" ? " cb-toast-err" : ""}`} role="status" aria-live="polite">
          <span>{toast.text}</span>
        </div>
      )}
    </section>
  );
}
