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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* ================================= types ================================== */

type ModuleState = "new" | "awaiting" | "graded";

interface ModuleVM {
  id: string;
  title: string;
  description: string;
  passmark: number;
  questions: number;
  locked: boolean;
  unlockHint?: string;
  state: ModuleState;
  grade: number | null;
  submittedAt: string | null;
  isNext: boolean;
}

interface BusinessInfo {
  name: string;
  phone: string;
  logo: string | null;
}

/* ================================ helpers ================================= */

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

function initialOf(name: string): string {
  return (name || "?").trim().charAt(0).toUpperCase();
}

function docOf(m: any): Record<string, any> {
  return m?.data && typeof m.data === "object" ? m.data : {};
}

/* "any" = submitting the module unlocks the next one; anything else (or
   unset) = the trainer must mark it first. Same rule as the taker's
   pickNextModule, so the list and the auto-pick always agree. */
function unlockRuleOf(doc: any): string | undefined {
  if (typeof doc?.unlockNext === "string") return doc.unlockNext;
  if (doc?.content && typeof doc.content === "object" && typeof doc.content.unlockNext === "string") {
    return doc.content.unlockNext;
  }
  return undefined;
}

function questionCount(doc: any): number {
  const c = doc?.content;
  if (!c || !Array.isArray(c.slides)) return 0;
  let n = 0;
  for (const s of c.slides) {
    if (Array.isArray(s?.blocks)) {
      for (const b of s.blocks) if (b?.type === "question") n++;
    }
  }
  return n;
}

/* PostgREST hides a missing (or role-invisible) column behind a cryptic
   "Could not find the 'x' column ... in the schema cache" message — point
   the trainee at the SQL file that adds the submission columns. */
function schemaHint(msg: string): string {
  return /could not find the .* column/i.test(msg)
    ? `${msg} — run setup_submissions.sql (it adds the missing columns).`
    : msg;
}

/* The list view of the course's modules: status + lock per module and the
   Start/Continue pick, mirroring the taker's pickNextModule exactly (first
   unlocked module without a submission, else the first awaiting marks, else
   the first module — everything done keeps the review reachable). */
function buildList(all: any[], latest: Record<string, any>): ModuleVM[] {
  const rows = all.map((m, i) => {
    const sub = latest[m.id] ?? null;
    let locked = false;
    let unlockHint: string | undefined;
    if (i > 0) {
      const prev = all[i - 1];
      const prevSub = latest[prev.id];
      if (!prevSub) {
        locked = true;
        unlockHint = `Finish module ${i} to unlock this one`;
      } else {
        const unlock = unlockRuleOf(docOf(prev));
        if (unlock === "any" ? !prevSub.submitted_at : !prevSub.graded_at) {
          locked = true;
          unlockHint =
            unlock === "any"
              ? `Submit module ${i} to unlock this one`
              : `Module ${i} unlocks once your trainer has marked it`;
        }
      }
    }
    return { m, sub, locked, unlockHint };
  });

  let nextIdx = -1;
  let pendingIdx = -1;
  rows.forEach((r, i) => {
    if (r.locked) return;
    if (!r.sub) {
      if (nextIdx < 0) nextIdx = i;
    } else if (r.sub.submitted_at && !r.sub.graded_at) {
      if (pendingIdx < 0) pendingIdx = i;
    }
  });
  const pickIdx = nextIdx >= 0 ? nextIdx : pendingIdx >= 0 ? pendingIdx : 0;

  return rows.map((r, i) => {
    const doc = docOf(r.m);
    const state: ModuleState = !r.sub ? "new" : r.sub.graded_at ? "graded" : "awaiting";
    return {
      id: String(r.m.id),
      title: typeof doc.title === "string" && doc.title ? doc.title : "Untitled module",
      description: typeof doc.description === "string" ? doc.description : "",
      passmark: typeof doc.passmark === "number" ? doc.passmark : 0,
      questions: questionCount(doc),
      locked: r.locked,
      unlockHint: r.unlockHint,
      state,
      grade: typeof r.sub?.grade === "number" ? r.sub.grade : null,
      submittedAt: r.sub?.submitted_at ?? null,
      isNext: rows.length > 0 && i === pickIdx,
    };
  });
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

const IconLock = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="11" width="18" height="11" rx="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </svg>
);

const IconPhone = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M22 16.92v2a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.79 19.79 0 0 1 2.08 3.18 2 2 0 0 1 4.06 1h2a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L7.09 8.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z" />
  </svg>
);

/* ================================ app bar ================================= */

function AppBar({ business, userName, onBack }: { business: BusinessInfo; userName: string; onBack: () => void }) {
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

/* ============================== status chip =============================== */

function StatusChip({ vm }: { vm: ModuleVM }) {
  let bg = "rgba(0,122,255,0.12)";
  let fg = C.blue;
  let label: string;

  if (vm.locked) {
    bg = C.bg;
    fg = C.sub;
    label = "Locked";
  } else if (vm.state === "awaiting") {
    bg = "rgba(255,159,10,0.14)";
    fg = "#8a5300";
    label = "Waiting for marks";
  } else if (vm.state === "graded") {
    const passed = vm.passmark > 0 && vm.grade != null ? vm.grade >= vm.passmark : true;
    bg = passed ? "rgba(52,199,89,0.16)" : "rgba(255,59,48,0.10)";
    fg = passed ? "#1E8E4A" : C.red;
    label = vm.passmark > 0 ? (passed ? "Passed" : "Below pass mark") : "Marked";
    if (vm.grade != null) label += ` · ${vm.grade}%`;
  } else if (vm.isNext) {
    label = "Up next";
  } else {
    bg = C.bg;
    fg = C.sub;
    label = "Not started";
  }

  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        borderRadius: 999,
        padding: "3px 10px",
        fontSize: 12,
        fontWeight: 700,
        background: bg,
        color: fg,
        whiteSpace: "nowrap",
        flexShrink: 0,
      }}
    >
      {label}
    </span>
  );
}

/* ================================== page ================================== */

export default function UserAssignments() {
  const navigate = useNavigate();
  const params = useParams<{ courseId?: string }>();
  const routeCourseId = params.courseId;

  const [userName, setUserName] = useState("Trainee");
  const [business, setBusiness] = useState<BusinessInfo>(
    () => readLocalBusiness() ?? { name: "", phone: "", logo: null }
  );
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [modules, setModules] = useState<ModuleVM[]>([]);

  /* Marks can arrive while the trainee is away from the tab; re-check when
     the window regains focus so chips and lock states stay current. */
  const loadRef = useRef<(() => void) | null>(null);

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
    setUserName(displayName(user));
    if (!uid) {
      setErr("Your sign-in record is missing a user id. Please sign out and sign in again.");
      setLoading(false);
      return;
    }
    // Module DISCOVERY is tenant-scoped (only opening a module by its
    // unguessable id works cross-tenant, inside the taker) — so listing
    // requires a tenant.
    if (!tenantId) {
      setErr("No modules have been shared with you yet — ask your trainer to publish one.");
      setLoading(false);
      return;
    }

    let cancelled = false;

    const load = async () => {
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

        const { data: mods, error: merr } = await supabase
          .from("assignments")
          .select("id, tenant_id, course_id, assignment_id, data, updated_at")
          .eq("tenant_id", tenantId)
          .order("updated_at", { ascending: true });
        if (cancelled) return;
        if (merr) throw merr;

        const { data: subs, error: serr } = await supabase
          .from("assignment_submissions")
          .select("assignment_id, submitted_at, graded_at, grade")
          .eq("user_id", uid);
        if (cancelled) return;
        if (serr) throw serr;

        // Latest submission per module.
        const latest: Record<string, any> = {};
        for (const s of (subs ?? []) as any[]) {
          const ex = latest[s.assignment_id];
          if (!ex || (s.submitted_at ?? "") > (ex.submitted_at ?? "")) latest[s.assignment_id] = s;
        }

        const all = (mods ?? []) as any[];
        // The route is course-scoped, but stay tolerant: a junk or stale
        // courseId (or one whose modules were never tagged with it) falls
        // back to the tenant's first course — the exact default the taker's
        // auto-pick uses, so both screens agree on what opens next.
        let courseMods =
          routeCourseId && UUID_RE.test(routeCourseId)
            ? all.filter((m) => String(m.course_id ?? "") === routeCourseId)
            : [];
        if (courseMods.length === 0) {
          const firstCourse = Array.from(new Set(all.map((m) => String(m.course_id ?? "")).filter(Boolean)))[0];
          courseMods = firstCourse ? all.filter((m) => String(m.course_id ?? "") === firstCourse) : all;
        }

        setModules(buildList(courseMods, latest));
      } catch (e: any) {
        if (!cancelled) setErr(schemaHint(String(e?.message ?? "Failed to load your modules.")));
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    loadRef.current = () => {
      void load();
    };
    void load();

    return () => {
      cancelled = true;
    };
  }, [routeCourseId, navigate]);

  useEffect(() => {
    const onFocus = () => loadRef.current?.();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const completed = modules.filter((m) => m.state === "graded").length;

  const openModule = (id: string) => navigate(`/user/assignment-taker/${id}`);

  /* --------------------------------- render --------------------------------- */

  if (loading) {
    return (
      <div style={{ width: "100%", minHeight: "100vh", background: C.bg, fontFamily: FONT, display: "flex", alignItems: "center", justifyContent: "center", color: C.sub, fontSize: 15 }}>
        Loading modules…
      </div>
    );
  }

  if (err) {
    return (
      <div style={{ width: "100%", minHeight: "100vh", background: C.bg, fontFamily: FONT }}>
        <AppBar business={business} userName={userName} onBack={() => navigate("/user")} />
        <div style={{ padding: "48px 24px", textAlign: "center" }}>
          <div style={{ ...TS.headline, color: C.red, marginBottom: 8 }}>Could not load your modules</div>
          <div style={{ ...TS.body, color: C.sub, maxWidth: 460, margin: "0 auto" }}>{err}</div>
          <button
            onClick={() => navigate("/user")}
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

  return (
    <div style={{ width: "100%", minHeight: "100vh", background: C.bg, fontFamily: FONT, color: C.text }}>
      <AppBar business={business} userName={userName} onBack={() => navigate("/user")} />

      <div style={{ maxWidth: 720, margin: "0 auto", padding: "26px clamp(16px, 4vw, 32px) 60px" }}>
        {/* --------------------------- Page header ---------------------------- */}
        <div style={{ marginBottom: 18 }}>
          <div style={{ ...TS.micro, color: C.sub, marginBottom: 6 }}>Training</div>
          <h1 style={{ ...TS.title, fontSize: 24, margin: 0, marginBottom: 6 }}>Modules</h1>
          {modules.length > 0 && (
            <div style={{ ...TS.caption, color: C.sub }}>
              {modules.length} module{modules.length === 1 ? "" : "s"} · {completed} completed
            </div>
          )}
        </div>

        {modules.length === 0 ? (
          /* ---------------------------- Empty state --------------------------- */
          <div style={{ ...CARD, padding: "48px 24px", textAlign: "center" }}>
            <div style={{ ...TS.headline, marginBottom: 6 }}>No modules yet</div>
            <div style={{ ...TS.body, color: C.sub }}>
              No modules have been shared with you yet — ask your trainer to publish one.
            </div>
          </div>
        ) : (
          <>
            {/* ----------------------------- Modules ---------------------------- */}
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {modules.map((vm, i) => {
                const label = vm.state === "new" ? "Start" : vm.state === "awaiting" ? "Continue" : "Review";
                return (
                  <div
                    key={vm.id}
                    onClick={() => !vm.locked && openModule(vm.id)}
                    role="button"
                    tabIndex={vm.locked ? -1 : 0}
                    onKeyDown={(e) => {
                      if (!vm.locked && (e.key === "Enter" || e.key === " ")) openModule(vm.id);
                    }}
                    style={{
                      ...CARD,
                      padding: "16px 18px",
                      display: "flex",
                      alignItems: "center",
                      gap: 14,
                      opacity: vm.locked ? 0.62 : 1,
                      cursor: vm.locked ? "default" : "pointer",
                    }}
                  >
                    {/* number / lock / check circle */}
                    <div
                      style={{
                        width: 34,
                        height: 34,
                        borderRadius: 999,
                        flexShrink: 0,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        fontSize: 13,
                        fontWeight: 800,
                        background: vm.locked
                          ? C.bg
                          : vm.state === "graded"
                          ? "rgba(52,199,89,0.16)"
                          : vm.isNext
                          ? C.blue
                          : C.bg,
                        color: vm.locked
                          ? C.sub
                          : vm.state === "graded"
                          ? "#1E8E4A"
                          : vm.isNext
                          ? "#fff"
                          : C.sub,
                        border: `1px solid ${vm.locked || vm.state === "graded" ? C.sep : vm.isNext ? C.blue : C.sep}`,
                      }}
                    >
                      {vm.locked ? <IconLock /> : vm.state === "graded" ? <IconCheck /> : i + 1}
                    </div>

                    {/* title, description, meta */}
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ ...TS.headline, marginBottom: 3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {vm.title}
                      </div>
                      {vm.description && (
                        <div style={{ ...TS.caption, color: C.sub, marginBottom: 6 }}>{vm.description}</div>
                      )}
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <StatusChip vm={vm} />
                        <span style={{ ...TS.caption, color: C.sub }}>
                          {vm.questions > 0
                            ? `${vm.questions} question${vm.questions === 1 ? "" : "s"}${vm.passmark > 0 ? ` · pass ${vm.passmark}%` : ""}`
                            : "Reading material"}
                        </span>
                      </div>
                      {vm.locked && vm.unlockHint && (
                        <div style={{ ...TS.caption, color: C.sub, marginTop: 6 }}>{vm.unlockHint}</div>
                      )}
                    </div>

                    {/* action */}
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!vm.locked) openModule(vm.id);
                      }}
                      disabled={vm.locked}
                      style={{
                        background: vm.locked
                          ? C.bg
                          : vm.state === "new"
                          ? C.green
                          : C.blue,
                        color: vm.locked ? C.sub : "#fff",
                        border: `1px solid ${vm.locked ? C.sep : "transparent"}`,
                        borderRadius: 12,
                        padding: "10px 18px",
                        fontSize: 13.5,
                        fontWeight: 700,
                        fontFamily: FONT,
                        cursor: vm.locked ? "default" : "pointer",
                        flexShrink: 0,
                      }}
                    >
                      {vm.locked ? "Locked" : label}
                    </button>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
