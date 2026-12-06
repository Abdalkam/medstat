// src/admin/CourseManagement.tsx — v1: single-screen course CRUD + member assignment


import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";

import { db } from "../database/db";
import { getDeletedIds } from "../database/deletedIdsTracker";
import { supabase } from "../auth/supabase";
import type { Course } from "../types";
import {
  addCourse,
  updateCourse,
  deleteCourse,
  fetchTenantUsers,
  pullEnrollmentsFromCloud,
} from "../database/courseDB";
import {
  getEnrollments,
  applyCourseAssignments,
  syncPendingEnrollments,
  reconcileAllEnrollments,
  pushUserAssignmentsMirror,
} from "../database/enrollmentDB";

/* ============================================================================
   MATERIAL DESIGN 3 (MD3) DESIGN SYSTEM — Material You, light scheme
============================================================================ */

const C = {
  primary: "#0B57D0",
  onPrimary: "#FFFFFF",
  primaryContainer: "#D3E3FD",
  onPrimaryContainer: "#041E49",

  surface: "#FFFFFF",
  background: "#F8FAFD",

  onSurface: "#1F1F1F",
  onSurfaceVariant: "#444746",

  secondaryContainer: "#DAE2F2",
  surfaceVariant: "#E9EEF6",

  outline: "#747775",
  outlineVariant: "#C4C7C5",

  inset: "#F0F4F9",
  skeletonBase: "#E1E6ED",

  separatorLight: "#E1E6ED",

  green: "#146C2E",
  greenBg: "#E6F4EA",

  orange: "#B06000",
  orangeBg: "#FEF7E0",

  red: "#B3261E",
  redBg: "#F9DEDC",

  blue: "#0B57D0",
  blueBg: "#D3E3FD",

  inverseSurface: "#2D2F31",
  inverseOnSurface: "#F0F4F9",

  errorContainer: "#F9DEDC",
  scrim: "rgba(0,0,0,0.40)",
};

const font =
  "'Google Sans', 'Roboto', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

const S = {
  level1: "0 1px 2px 0 rgba(0,0,0,0.10), 0 1px 3px 1px rgba(0,0,0,0.07)",
  level2: "0 1px 2px 0 rgba(0,0,0,0.12), 0 2px 6px 2px rgba(0,0,0,0.08)",
};

const R = { sm: 8, md: 12, lg: 16, xl: 28 };

const gutter = "clamp(14px, 3vw, 28px)";
const PAGE_MAX = 1440;
const motion = "all 0.2s cubic-bezier(0.2, 0, 0, 1)";

const cardBase: CSSProperties = {
  background: C.surface,
  borderRadius: R.md,
  boxShadow: S.level1,
  boxSizing: "border-box",
  minWidth: 0,
};

/* ============================================================================
   HELPERS
============================================================================ */

function getAvatarColor(str: string) {
  const colors = ["#0B57D0", "#B3261E", "#146C2E", "#B06000", "#8430CE", "#444746"];
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = str.charCodeAt(i) + ((hash << 5) - hash);
  }
  return colors[Math.abs(hash) % colors.length];
}

/** MD3 ripple — transient ink wash spawned at the click point. Purely
 *  presentational; rows using it are position:relative + overflow:hidden. */
function spawnRipple(e: { currentTarget: Element; clientX: number; clientY: number }) {
  const rect = e.currentTarget.getBoundingClientRect();
  const ripple = document.createElement("div");
  ripple.style.cssText = `position:absolute;left:${e.clientX - rect.left}px;top:${e.clientY - rect.top}px;width:40px;height:40px;margin-left:-20px;margin-top:-20px;border-radius:50%;background:${C.primary};pointer-events:none;animation:cmRipple 0.6s cubic-bezier(0.2,0,0,1) forwards;`;
  e.currentTarget.appendChild(ripple);
  setTimeout(() => ripple.remove(), 600);
}

/** Uganda Shillings formatter. */
function formatCurrency(amount: number | string | undefined | null): string {
  if (amount === null || amount === undefined || amount === "") return "0";
  const num = typeof amount === "string" ? parseFloat(amount.replace(/,/g, "")) : amount;
  if (!Number.isFinite(num)) return "0";
  return num.toLocaleString("en-UG", { minimumFractionDigits: 0, maximumFractionDigits: 0 });
}

function formatDate(iso: unknown): string {
  if (!iso) return "";
  const d = new Date(String(iso));
  if (isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

function makeId(): string {
  try {
    if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  } catch {
    /* fall through */
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/* ------------------------------------------------------------------------
   CLOUD COURSE RPC BRIDGE (v1.2)
   The browser Supabase client runs as the ANON role (MedStat tokens, not
   Supabase Auth), so the direct .from("courses") writes/reads behind the
   courseDB push/pull are blocked by RLS. These helpers go through the
   SECURITY DEFINER RPCs instead (upsert_tenant_course /
   delete_tenant_course / fetch_tenant_courses — see
   download/anon-cloud-rpc-users.sql) — the same fix that already worked
   for users (fetchTenantUsers). All writes are best-effort: on failure
   the row stays synced:false and the sync queue retries the same RPC.
-------------------------------------------------------------------------- */

/** Envelope / local-only keys — never part of the cloud `data` document. */
const COURSE_ENVELOPE_KEYS = new Set([
  "id",
  "tenantId",
  "tenant_id",
  "courseId",
  "course_id",
  "assignmentId",
  "assignment_id",
  "data",
  "synced",
  "syncedAt",
  "created_at",
  "createdAt",
  "updated_at",
  "updatedAt",
]);

function cloudTenantId(): string {
  try {
    const cu = JSON.parse(localStorage.getItem("currentUser") || "{}");
    return cu?.tenantId || cu?.tenant_id || "";
  } catch {
    return "";
  }
}

/** Flat local course row -> doc-model payload {id, course_id, data, ...}.
 *  The cloud table stores the whole course inside `data` jsonb (name is a
 *  GENERATED column), so nothing else may be sent as a column. */
function toCourseCloudPayload(row: any): Record<string, any> {
  const data: Record<string, any> = {};
  for (const [k, v] of Object.entries(row || {})) {
    if (COURSE_ENVELOPE_KEYS.has(k)) continue;
    data[k] = v;
  }
  return {
    id: row?.id,
    course_id: row?.course_id ?? row?.courseId ?? null,
    assignment_id: row?.assignment_id ?? row?.assignmentId ?? null,
    data,
    created_at: row?.created_at ?? row?.createdAt ?? null,
    updated_at: row?.updated_at ?? row?.updatedAt ?? null,
  };
}

/** Create/update one course in the cloud. Throws on failure — the caller
 *  decides whether to surface it (the local write already succeeded). */
async function pushCourseRowToCloud(row: any, tenantId: string): Promise<void> {
  if (!tenantId) throw new Error("tenant_id is required to sync a course");
  if (!row?.id) throw new Error("course id is required to sync a course");

  const { error } = await supabase.rpc("upsert_tenant_course", {
    p_row: toCourseCloudPayload(row),
    p_tenant_id: tenantId,
  });

  if (error) throw new Error(`upsert_tenant_course: ${error.message}`);
}

/** Cloud delete through the tenant RPC. Throws on failure — the local
 *  tombstone (deletedIdsTracker) keeps retrying as the fallback. */
async function deleteCourseRowFromCloud(courseId: string, tenantId: string): Promise<void> {
  if (!tenantId) throw new Error("tenant_id is required to delete a course");
  if (!courseId) throw new Error("course id is required to delete a course");

  const { error } = await supabase.rpc("delete_tenant_course", {
    p_course_id: courseId,
    p_tenant_id: tenantId,
  });

  if (error) throw new Error(`delete_tenant_course: ${error.message}`);
}

/** All cloud courses in the tenant, mapped back to the local Course shape
 *  this screen merges into Dexie. Returns null on failure (never throws) —
 *  same contract fetchTenantUsers has. */
async function fetchCourseRowsFromCloud(tenantId: string): Promise<any[] | null> {
  if (!tenantId) return null;

  const { data, error } = await supabase.rpc("fetch_tenant_courses", {
    p_tenant_id: tenantId,
  });

  if (error) {
    console.warn("fetch_tenant_courses RPC failed:", error.message);
    return null;
  }

  const rows: any[] = Array.isArray(data) ? data : [];
  return rows.map((r: any) => ({
    ...(r?.data && typeof r.data === "object" ? r.data : {}),
    id: r?.id,
    tenantId: r?.tenant_id,
    courseId: r?.course_id ?? undefined,
    dailyRoomUrl: r?.daily_room_url ?? undefined,
    createdAt: r?.created_at,
    updatedAt: r?.updated_at,
    synced: true,
  }));
}

/** Tenant match tolerant of camelCase (local writes) and snake_case (rows
 *  mirrored straight from Supabase). Rows with NO tenant at all count as
 *  this tenant's legacy rows — same policy as enrollmentDB.sameTenant. */
function sameTenantLoose(row: any, tenantId: string): boolean {
  if (!tenantId) return true;
  return (
    row?.tenantId === tenantId ||
    row?.tenant_id === tenantId ||
    (!row?.tenantId && !row?.tenant_id)
  );
}

function mapUserFromSupabase(u: any): any {
  return {
    ...u,
    id: u.id,
    username: u.username || "",
    phone: u.phone || "",
    email: u.email || "",
    role: u.role || "trainee",
    profilePic: u.profile_pic || u.profilePic || "",
    tenantId: u.tenant_id || u.tenantId,
    synced: true,
  };
}

interface CourseForm {
  name: string;
  description: string;
  tuitionType: "free" | "paid";
  amount: string;
  startDate: string; // YYYY-MM-DD from <input type="date">
  period: string;
  logo: string;
}

const EMPTY_COURSE_FORM: CourseForm = {
  name: "",
  description: "",
  tuitionType: "free",
  amount: "",
  startDate: "",
  period: "",
  logo: "",
};

function fromCourse(c: any): CourseForm {
  const raw = c?.startDate ? String(c.startDate) : "";
  const date = raw && !isNaN(Date.parse(raw)) ? raw.slice(0, 10) : "";
  return {
    name: c?.name || "",
    description: c?.description || "",
    tuitionType: c?.tuitionType === "paid" ? "paid" : "free",
    amount: c?.amount === 0 || c?.amount ? String(c.amount) : "",
    startDate: date,
    period: c?.period || "",
    logo: c?.logo || "",
  };
}

/** Returns an error message, or null when the form is valid. */
function validateCourseForm(form: CourseForm): string | null {
  if (!form.name.trim()) return "The course needs a name.";
  if (form.tuitionType === "paid") {
    const amount = parseFloat(form.amount.replace(/,/g, ""));
    if (!Number.isFinite(amount) || amount < 0) {
      return "Paid courses need a valid amount in UGX (0 or more).";
    }
  }
  return null;
}

function isoFromFormDate(date: string): string {
  if (!date) return "";
  const parsed = new Date(`${date}T00:00:00`);
  return isNaN(parsed.getTime()) ? "" : parsed.toISOString();
}

/* ============================================================================
   SMALL UI COMPONENTS
============================================================================ */

const ICON_PATHS = {
  refresh: "M23 4v6h-6M20.49 15a9 9 0 1 1-2.12-9.33L23 10",
  add: "M12 5v14M5 12h14",
  edit: "M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z",
  people: "M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75",
  delete: "M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M10 11v6M14 11v6",
  close: "M18 6L6 18M6 6l12 12",
};

function Icon({ path, size = 20 }: { path: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={path} />
    </svg>
  );
}

function Chip({ label, bg, fg }: { label: string; bg: string; fg: string }) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        padding: "3px 10px",
        borderRadius: R.sm,
        background: bg,
        color: fg,
        fontSize: 12,
        fontWeight: 500,
        letterSpacing: "0.02em",
        whiteSpace: "nowrap",
        flexShrink: 0,
      }}
    >
      {label}
    </span>
  );
}

function SectionHeader({
  title,
  right,
}: {
  title: string;
  right?: ReactNode;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        padding: "12px 8px 6px 16px",
      }}
    >
      <span
        style={{
          fontSize: 14,
          color: C.onSurfaceVariant,
          fontWeight: 500,
          letterSpacing: "0.01em",
        }}
      >
        {title}
      </span>
      {right}
    </div>
  );
}

/** MD3 text button — transparent pill with 8% state layer on hover. */
function MiniTextButton({
  label,
  onClick,
  disabled,
  danger,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      style={{
        border: "none",
        background: "transparent",
        color: disabled ? C.outlineVariant : danger ? C.red : C.primary,
        fontSize: 14,
        fontWeight: 500,
        letterSpacing: "0.01em",
        fontFamily: font,
        cursor: disabled ? "default" : "pointer",
        padding: "0 16px",
        minHeight: 40,
        borderRadius: R.xl,
        transition: motion,
        whiteSpace: "nowrap",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
      }}
      onMouseEnter={(e) => {
        if (!disabled) e.currentTarget.style.background = danger ? "rgba(179,38,30,0.08)" : "rgba(11,87,208,0.08)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = "transparent";
      }}
    >
      {label}
    </button>
  );
}

/** MD3 filled button. */
function FilledButton({
  label,
  onClick,
  disabled,
  danger,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  const bg = danger ? C.red : C.primary;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      style={{
        border: "none",
        background: disabled ? C.surfaceVariant : bg,
        color: disabled ? C.outline : C.onPrimary,
        fontSize: 14,
        fontWeight: 500,
        letterSpacing: "0.01em",
        fontFamily: font,
        cursor: disabled ? "default" : "pointer",
        padding: "0 22px",
        minHeight: 40,
        borderRadius: R.xl,
        transition: motion,
        whiteSpace: "nowrap",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        boxShadow: disabled ? "none" : S.level1,
      }}
    >
      {label}
    </button>
  );
}

/** MD3 icon button — 40dp circular, transparent, 8% state layer on hover. */
function IconButton({
  onClick, label, disabled, danger, children,
}: {
  onClick: () => void;
  label: string;
  disabled?: boolean;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      style={{
        border: "none",
        background: "transparent",
        color: disabled ? C.outlineVariant : danger ? C.red : C.onSurfaceVariant,
        width: 40,
        height: 40,
        borderRadius: "50%",
        cursor: disabled ? "default" : "pointer",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        transition: motion,
        fontFamily: font,
      }}
      onMouseEnter={(e) => { if (!disabled) e.currentTarget.style.background = danger ? "rgba(179,38,30,0.08)" : "rgba(11,87,208,0.08)"; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
    >
      {children}
    </button>
  );
}

/** MD3 checkbox — 20dp, 4dp corners, primary fill + white check when ticked. */
function CheckSquare({ checked }: { checked: boolean }) {
  return (
    <div
      style={{
        width: 20,
        height: 20,
        borderRadius: 4,
        boxSizing: "border-box",
        flexShrink: 0,
        border: checked ? "none" : `2px solid ${C.outlineVariant}`,
        background: checked ? C.primary : "transparent",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        transition: motion,
      }}
    >
      {checked && (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={C.onPrimary} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="20 6 9 17 4 12" />
        </svg>
      )}
    </div>
  );
}

function Avatar({ name, pic, size = 40 }: { name: string; pic?: string; size?: number }) {
  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: "50%",
        background: C.surfaceVariant,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
        flexShrink: 0,
      }}
    >
      {pic ? (
        <img src={pic} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
      ) : (
        <div
          style={{
            width: "100%",
            height: "100%",
            background: getAvatarColor(name || "?"),
            color: C.onPrimary,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: size * 0.42,
            fontWeight: 500,
          }}
        >
          {(name || "?").charAt(0).toUpperCase()}
        </div>
      )}
    </div>
  );
}

/** MD3 leading icon tile — 40dp, 12dp corners, container color. */
function CourseIcon({ logo, size = 40 }: { logo?: string; size?: number }) {
  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: R.md,
        background: logo ? "transparent" : C.primaryContainer,
        overflow: "hidden",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      {logo ? (
        <img src={logo} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
      ) : (
        <svg
          width={size * 0.48}
          height={size * 0.48}
          viewBox="0 0 24 24"
          fill="none"
          stroke={C.primary}
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
          <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
        </svg>
      )}
    </div>
  );
}

const rowBase: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 12,
  padding: "14px 20px 14px 16px",
  minHeight: 64,
  borderBottom: `1px solid ${C.separatorLight}`,
  cursor: "pointer",
  transition: motion,
  position: "relative",
  overflow: "hidden",
};

/** Tickable person row — MD3 list item with ripple + state layers. */
function PersonRow({
  user,
  checked,
  onToggle,
}: {
  user: any;
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <div
      onClick={(e) => {
        spawnRipple(e);
        onToggle();
      }}
      role="checkbox"
      aria-checked={checked}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onToggle();
        }
      }}
      style={{
        ...rowBase,
        background: checked ? C.primaryContainer : C.surface,
      }}
      onMouseEnter={(e) => {
        if (!checked) {
          e.currentTarget.style.background = C.surfaceVariant;
          e.currentTarget.style.boxShadow = "inset 0 0 0 9999px rgba(11,87,208,0.08)";
        }
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = checked ? C.primaryContainer : C.surface;
        e.currentTarget.style.boxShadow = "none";
      }}
    >
      <CheckSquare checked={checked} />
      <Avatar name={user.username} pic={user.profilePic} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          style={{
            fontSize: 15,
            color: checked ? C.onPrimaryContainer : C.onSurface,
            fontWeight: 500,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {user.username}
        </div>
        <div
          style={{
            fontSize: 13,
            fontWeight: 400,
            color: checked ? C.onPrimaryContainer : C.onSurfaceVariant,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
            marginTop: 3,
          }}
        >
          {user.phone || user.email || "No contact information"}
        </div>
      </div>
    </div>
  );
}

/** Selectable course row for the master list. */
function CourseListRow({
  course,
  selected,
  memberCount,
  onSelect,
}: {
  course: any;
  selected: boolean;
  memberCount: number;
  onSelect: () => void;
}) {
  const paid = course.tuitionType === "paid";
  return (
    <div
      onClick={(e) => {
        spawnRipple(e);
        onSelect();
      }}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      style={{
        ...rowBase,
        background: selected ? C.secondaryContainer : C.surface,
      }}
      onMouseEnter={(e) => {
        if (!selected) {
          e.currentTarget.style.background = C.surfaceVariant;
          e.currentTarget.style.boxShadow = "inset 0 0 0 9999px rgba(11,87,208,0.08)";
        }
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = selected ? C.secondaryContainer : C.surface;
        e.currentTarget.style.boxShadow = "none";
      }}
    >
      <CourseIcon logo={course.logo} size={40} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          style={{
            fontSize: 15,
            color: selected ? C.onPrimaryContainer : C.onSurface,
            fontWeight: 500,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {course.name || "Untitled course"}
        </div>
        <div
          style={{
            fontSize: 13,
            fontWeight: 400,
            color: selected ? C.onPrimaryContainer : C.onSurfaceVariant,
            marginTop: 3,
          }}
        >
          {paid ? `UGX ${formatCurrency(course.amount)}` : "Free course"}
          {` · ${memberCount} ${memberCount === 1 ? "member" : "members"}`}
        </div>
      </div>
    </div>
  );
}

function SkeletonRow() {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        padding: "14px 20px 14px 16px",
        minHeight: 64,
        borderBottom: `1px solid ${C.separatorLight}`,
      }}
    >
      <div
        style={{
          width: 40,
          height: 40,
          borderRadius: R.md,
          background: C.skeletonBase,
          animation: "cmShimmer 1.5s ease-in-out infinite",
          flexShrink: 0,
          marginRight: 12,
        }}
      />
      <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 7 }}>
        <div style={{ width: "40%", height: 12, borderRadius: 4, background: C.skeletonBase, animation: "cmShimmer 1.5s ease-in-out infinite" }} />
        <div style={{ width: "60%", height: 10, borderRadius: 4, background: C.skeletonBase, animation: "cmShimmer 1.5s ease-in-out infinite" }} />
      </div>
    </div>
  );
}

/** MD3 search bar — 48dp tonal pill, leading icon, trailing clear. */
function SearchBox({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
}) {
  return (
    <div style={{ position: "relative", height: 48, boxSizing: "border-box" }}>
      <svg
        style={{
          position: "absolute",
          left: 14,
          top: "50%",
          transform: "translateY(-50%)",
          pointerEvents: "none",
          color: C.onSurfaceVariant,
        }}
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <circle cx="11" cy="11" r="8" />
        <line x1="21" y1="21" x2="16.65" y2="16.65" />
      </svg>
      <input
        type="text"
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        style={{
          width: "100%",
          height: 48,
          paddingLeft: 46,
          paddingRight: value ? 44 : 16,
          backgroundColor: C.surfaceVariant,
          border: "1px solid transparent",
          borderRadius: 24,
          fontSize: 14,
          color: C.onSurface,
          outline: "none",
          fontFamily: font,
          boxSizing: "border-box",
          transition: motion,
        }}
        onFocus={(e) => {
          e.currentTarget.style.background = C.separatorLight;
        }}
        onBlur={(e) => {
          e.currentTarget.style.background = C.surfaceVariant;
        }}
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange("")}
          aria-label="Clear search"
          style={{
            position: "absolute",
            right: 6,
            top: "50%",
            transform: "translateY(-50%)",
            width: 32,
            height: 32,
            borderRadius: "50%",
            border: "none",
            background: "transparent",
            color: C.onSurfaceVariant,
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontFamily: font,
            fontSize: 16,
          }}
        >
          ×
        </button>
      )}
    </div>
  );
}

function EmptyState({ title, description }: { title: string; description: string }) {
  return (
    <div
      style={{
        padding: "65px 24px",
        textAlign: "center",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
      }}
    >
      <div
        style={{
          width: 64,
          height: 64,
          borderRadius: R.xl,
          background: C.primaryContainer,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          marginBottom: 17,
        }}
      >
        <svg width="29" height="29" viewBox="0 0 24 24" fill="none" stroke={C.primary} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
          <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
        </svg>
      </div>
      <div style={{ color: C.onSurface, fontSize: 15, fontWeight: 500 }}>{title}</div>
      <div
        style={{
          color: C.onSurfaceVariant,
          fontSize: 13,
          fontWeight: 400,
          marginTop: 7,
          lineHeight: 1.6,
          maxWidth: 300,
        }}
      >
        {description}
      </div>
    </div>
  );
}

/** MD3 filled text field — floating label, 2dp primary indicator on focus,
 *  trailing suffix, supporting text, multiline support. Matches the Android
 *  Material 3 controls used across Google's own apps. */
function TextField({
  label,
  value,
  onChange,
  type = "text",
  placeholder,
  disabled,
  inputMode,
  suffix,
  supporting,
  multiline,
  rows = 3,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  placeholder?: string;
  disabled?: boolean;
  inputMode?: "numeric" | "text" | "tel" | "email" | "url";
  suffix?: string;
  supporting?: string;
  multiline?: boolean;
  rows?: number;
}) {
  const [focused, setFocused] = useState(false);
  // Date and multiline fields float permanently — the native hint text and
  // the first text line would otherwise collide with the resting label.
  const alwaysFloat = type === "date" || multiline;
  const floated = focused || value !== "" || alwaysFloat;

  const labelStyle: CSSProperties = {
    position: "absolute",
    left: 14,
    right: 14,
    top: floated ? 6 : multiline ? 15 : 17,
    fontSize: floated ? 11 : 15,
    fontWeight: floated ? 500 : 400,
    letterSpacing: floated ? "0.04em" : "0.01em",
    color: focused ? C.primary : C.onSurfaceVariant,
    opacity: disabled ? 0.45 : 1,
    pointerEvents: "none",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    transition: motion,
    fontFamily: font,
  };

  const text: CSSProperties = {
    display: "block",
    width: "100%",
    boxSizing: "border-box",
    border: "none",
    outline: "none",
    background: "transparent",
    fontFamily: font,
    fontSize: 15,
    color: disabled ? "rgba(31,31,31,0.38)" : C.onSurface,
    caretColor: C.primary,
    transition: motion,
  };

  return (
    <div style={{ minWidth: 0 }}>
      <div
        style={{
          position: "relative",
          background: disabled ? "rgba(31,31,31,0.04)" : C.surfaceVariant,
          borderRadius: "12px 12px 0 0",
          transition: motion,
        }}
      >
        <span style={labelStyle}>{label}</span>
        {multiline ? (
          <textarea
            rows={rows}
            value={value}
            disabled={disabled}
            placeholder={focused ? placeholder : undefined}
            onChange={(e) => onChange(e.target.value)}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            style={{
              ...text,
              padding: floated ? "24px 14px 8px" : "14px",
              resize: "vertical",
              minHeight: rows * 22 + 30,
            }}
          />
        ) : (
          <div style={{ display: "flex", alignItems: "center" }}>
            <input
              type={type}
              value={value}
              disabled={disabled}
              inputMode={inputMode}
              placeholder={focused ? placeholder : undefined}
              onChange={(e) => onChange(e.target.value)}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              style={{ ...text, flex: 1, minWidth: 0, padding: "22px 14px 10px" }}
            />
            {suffix ? (
              <span
                style={{
                  flexShrink: 0,
                  paddingRight: 14,
                  paddingBottom: 12,
                  fontSize: 13,
                  fontWeight: 500,
                  color: disabled ? "rgba(31,31,31,0.38)" : C.onSurfaceVariant,
                  userSelect: "none",
                  fontFamily: font,
                }}
              >
                {suffix}
              </span>
            ) : null}
          </div>
        )}
      </div>
      <div style={{ height: 2, display: "flex", alignItems: "flex-end" }}>
        <div
          style={{
            height: focused ? 2 : 1,
            width: "100%",
            background: focused ? C.primary : C.outlineVariant,
            transition: motion,
          }}
        />
      </div>
      {supporting ? (
        <div
          style={{
            fontSize: 11.5,
            lineHeight: 1.45,
            color: disabled ? "rgba(31,31,31,0.38)" : C.onSurfaceVariant,
            padding: "4px 14px 0",
            fontFamily: font,
          }}
        >
          {supporting}
        </div>
      ) : null}
    </div>
  );
}

/** MD3 segmented button pair — Free / Paid. Full-radius outline, selected
 *  segment fills with the secondary container colour and gains a check. */
function TuitionSegmented({
  value,
  onChange,
}: {
  value: "free" | "paid";
  onChange: (v: "free" | "paid") => void;
}) {
  return (
    <div
      style={{
        display: "flex",
        height: 44,
        border: `1px solid ${C.outlineVariant}`,
        borderRadius: 999,
        overflow: "hidden",
        minWidth: 0,
      }}
    >
      {(["free", "paid"] as const).map((k, i) => {
        const on = value === k;
        return (
          <button
            key={k}
            type="button"
            onClick={() => onChange(k)}
            style={{
              flex: 1,
              minWidth: 0,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              border: "none",
              borderLeft: i === 1 ? `1px solid ${C.outlineVariant}` : "none",
              background: on ? C.secondaryContainer : "transparent",
              color: on ? C.onSurface : C.onSurfaceVariant,
              fontSize: 13.5,
              fontWeight: on ? 600 : 500,
              fontFamily: font,
              cursor: "pointer",
              transition: motion,
              padding: "0 8px",
            }}
          >
            {on ? (
              <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M20 6 9 17l-5-5" />
              </svg>
            ) : null}
            {k === "free" ? "Free" : "Paid"}
          </button>
        );
      })}
    </div>
  );
}

/** Reads an image file and returns a compact PNG data URI (256px max edge,
 *  aspect preserved) that can live directly inside the course `data` jsonb
 *  — no storage bucket, no URL typing. */
async function fileToLogoDataUrl(file: File): Promise<string> {
  if (!/^image\/(png|jpeg|webp|gif)$/i.test(file.type)) {
    throw new Error("Use a PNG, JPG, WEBP or GIF image.");
  }
  if (file.size > 15 * 1024 * 1024) {
    throw new Error("That image is larger than 15 MB — pick a smaller one.");
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error("That file could not be read as an image."));
      im.src = url;
    });
    const maxEdge = 256;
    const w0 = img.naturalWidth || maxEdge;
    const h0 = img.naturalHeight || maxEdge;
    const scale = Math.min(1, maxEdge / Math.max(w0, h0));
    const w = Math.max(1, Math.round(w0 * scale));
    const h = Math.max(1, Math.round(h0 * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("This device cannot process images.");
    ctx.drawImage(img, 0, 0, w, h);
    return canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Logo attachment — picks an image from the device (Android file picker /
 *  gallery), downscales it and shows it as the course icon. Replaces the
 *  old "Logo URL" text input. */
function LogoPicker({
  value,
  onChange,
  onError,
}: {
  value: string;
  onChange: (dataUrl: string) => void;
  onError: (msg: string) => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  async function handleFile(file: File | undefined) {
    if (!file || busy) return;
    setBusy(true);
    try {
      onChange(await fileToLogoDataUrl(file));
    } catch (e: any) {
      onError(e?.message || "That file could not be read as an image.");
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = ""; // re-picking the same file must fire change
    }
  }

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        style={{ display: "none" }}
        onChange={(e) => handleFile(e.target.files?.[0])}
      />
      <div style={{ position: "relative", flexShrink: 0 }}>
        <div
          style={{
            width: 64,
            height: 64,
            borderRadius: R.md,
            overflow: "hidden",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: value ? "transparent" : C.surface,
            border: value ? "none" : `1.5px dashed ${C.outlineVariant}`,
            boxShadow: value ? S.level1 : "none",
            transition: motion,
          }}
        >
          {value ? (
            <img src={value} alt="Course logo" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
          ) : (
            <svg width={22} height={22} viewBox="0 0 24 24" fill="none" stroke={C.outline} strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="3" width="18" height="18" rx="3" />
              <circle cx="9" cy="9" r="1.8" />
              <path d="m21 15-4.2-4.2a1.6 1.6 0 0 0-2.3 0L6 19" />
            </svg>
          )}
        </div>
        {busy ? (
          <div
            style={{
              position: "absolute",
              inset: 0,
              borderRadius: R.md,
              background: "rgba(255,255,255,0.65)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <div
              style={{
                width: 18,
                height: 18,
                border: `2px solid ${C.outlineVariant}`,
                borderTopColor: C.primary,
                borderRadius: "50%",
                animation: "cmSpin 0.8s linear infinite",
              }}
            />
          </div>
        ) : null}
      </div>
      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 4, minWidth: 0 }}>
        <div style={{ display: "flex", flexWrap: "wrap" }}>
          <MiniTextButton label={value ? "Replace" : "Attach logo"} onClick={() => fileRef.current?.click()} disabled={busy} />
          {value ? <MiniTextButton label="Remove" danger onClick={() => onChange("")} disabled={busy} /> : null}
        </div>
        <span style={{ fontSize: 11.5, color: C.onSurfaceVariant, padding: "0 16px", lineHeight: 1.4 }}>
          {value ? "Stored with the course — no URL needed." : "PNG · JPG · WEBP — auto-resized for the course icon"}
        </span>
      </div>
    </div>
  );
}

/** Modal shell — bottom sheet on phones, centered dialog on ≥640px screens. */
function DialogShell({
  title,
  onClose,
  children,
  footer,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer: ReactNode;
}) {
  return (
    <div
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 60,
        background: C.scrim,
        display: "flex",
        alignItems: "flex-end",
        justifyContent: "center",
        padding: 0,
        boxSizing: "border-box",
      }}
      className="cmDialogShell"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="cmDialog"
        style={{
          background: C.surface,
          width: "100%",
          maxHeight: "92vh",
          borderRadius: `${R.xl}px ${R.xl}px 0 0`,
          padding: "18px 20px 22px",
          overflowY: "auto",
          boxSizing: "border-box",
          animation: "cmFadeUp 0.22s cubic-bezier(0.2,0,0,1)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            marginBottom: 14,
          }}
        >
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 500, color: C.onSurface }}>{title}</h2>
          <MiniTextButton label="Cancel" onClick={onClose} />
        </div>
        {children}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 18 }}>{footer}</div>
      </div>
    </div>
  );
}

/* ============================================================================
   MAIN COMPONENT
============================================================================ */

export default function CourseManagement({ initialCourseId }: { initialCourseId?: string }) {
  const [courses, setCourses] = useState<any[]>([]);
  const [users, setUsers] = useState<any[]>([]);
  const [enrollRows, setEnrollRows] = useState<any[]>([]);

  const [selectedCourseId, setSelectedCourseId] = useState<string | null>(initialCourseId ?? null);
  const [tab, setTab] = useState<"details" | "members">("details");
  const [courseFilter, setCourseFilter] = useState<"all" | "paid" | "free">("all");
  const [detailOpen, setDetailOpen] = useState<boolean>(!!initialCourseId);

  const [courseSearch, setCourseSearch] = useState("");
  const [memberSearch, setMemberSearch] = useState("");

  const [isLoading, setIsLoading] = useState(true);
  const [merging, setMerging] = useState(false);
  const [savingCourse, setSavingCourse] = useState(false);
  const [savingRoster, setSavingRoster] = useState(false);
  const [creating, setCreating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<any | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [snackbar, setSnackbar] = useState<{ message: string; color: string } | null>(null);

  // Details form — owned by the admin while editing; reloaded on selection.
  const [form, setForm] = useState<CourseForm>(EMPTY_COURSE_FORM);
  const [formDirty, setFormDirty] = useState(false);

  // New-course dialog form.
  const [newForm, setNewForm] = useState<CourseForm>(EMPTY_COURSE_FORM);

  // Members draft — user ids ticked in the Members tab.
  const [draft, setDraft] = useState<Set<string>>(new Set());
  const draftDirtyRef = useRef(false);
  const loadSeqRef = useRef(0);

  /* ------------------------------------------------------------------------
     SNACKBAR
  -------------------------------------------------------------------------- */

  useEffect(() => {
    if (!snackbar) return;
    const t = setTimeout(() => setSnackbar(null), 3500);
    return () => clearTimeout(t);
  }, [snackbar]);

  function showSnack(message: string, color: string = C.green) {
    setSnackbar({ message, color });
  }

  // ✅ OFFLINE-FIRST: connectivity is surfaced, never blocking — every write
  //    lands in Dexie first and uploads automatically when the network returns.
  const [online, setOnline] = useState(typeof navigator === "undefined" ? true : navigator.onLine);
  useEffect(() => {
    const up = () => {
      setOnline(true);
      void loadData(); // repaint with the freshly merged cloud data
    };
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ------------------------------------------------------------------------
     DATA LOAD — local paint first, Supabase merge second.
  -------------------------------------------------------------------------- */

  async function loadData() {
    const seq = ++loadSeqRef.current;
    const stale = () => seq !== loadSeqRef.current;

    let cu: any = {};
    try {
      cu = JSON.parse(localStorage.getItem("currentUser") || "{}");
    } catch {
      /* ignore malformed localStorage */
    }
    const tenantId = cu?.tenantId || cu?.tenant_id || "";

    // STEP 1: immediate local paint.
    let localCourses: any[] = [];
    let localUsers: any[] = [];
    let localRows: any[] = [];

    try {
      localCourses = (await db.courses.toArray()).filter((c: any) => sameTenantLoose(c, tenantId));
    } catch {
      /* continue with available data */
    }
    try {
      localUsers = (await db.users.toArray()).filter(
        (u: any) => u.role !== "admin" && sameTenantLoose(u, tenantId)
      );
    } catch {
      /* continue with available data */
    }
    try {
      localRows = (await getEnrollments(tenantId)) as any[];
    } catch {
      /* continue with available data */
    }

    if (!stale()) {
      setCourses(localCourses);
      setUsers(localUsers);
      setEnrollRows(localRows);
      setIsLoading(false);
    }

    // STEP 2: background merge (courses via the SHAPE-AWARE pull).
    if (tenantId && navigator.onLine) {
      setMerging(true);
      try {
        await syncPendingEnrollments(tenantId);

        // v1.2 — courses pull via the fetch_tenant_courses RPC (the direct
        // .from("courses") read is blocked for the anon client, same as
        // users were before fetchTenantUsers).
        const cloudCourses = await fetchCourseRowsFromCloud(tenantId);
        if (cloudCourses) {
          const deadCourses = new Set(await getDeletedIds("course"));
          for (const c of cloudCourses) {
            // ✅ Course.id is optional on the shared type — skip id-less rows
            //    (keeps the Dexie string-key overloads happy).
            if (!c.id || deadCourses.has(c.id)) continue; // tombstoned locally — stays deleted
            const local: any = await db.courses.get(c.id);
            if (local && local.synced === false) continue; // local edits win
            await db.courses.put({ ...c, synced: true });
          }
        }

        // v1.1 — the browser Supabase client runs as the ANON role (MedStat
        // tokens, not Supabase Auth), so a direct .from("users") read returns
        // zero rows under the TO authenticated RLS policies. Read via the
        // SECURITY DEFINER RPC instead (tenant-scoped, password stripped
        // server-side — see anon-cloud-rpc.sql).
        const cloudUsers = await fetchTenantUsers(tenantId);
        if (cloudUsers) {
          const deadUsers = new Set(await getDeletedIds("user"));
          for (const u of cloudUsers) {
            if (u.role !== "admin" && !deadUsers.has(u.id)) {
              await db.users.put(mapUserFromSupabase(u));
            }
          }
        } else {
          console.warn(
            "CourseManagement: user merge failed (cloud RPC unavailable)"
          );
        }

        // v1.1 — enrollment pull: the app previously had NO cloud pull for
        // enrollments (enrollmentDB only pushes via the Render API), so a
        // fresh device never saw assigned courses even when the cloud rows
        // existed. Runs BEFORE the reconcile dedupe and the final re-read
        // below. Tombstone-aware (see courseDB.ts).
        await pullEnrollmentsFromCloud(tenantId);

        await reconcileAllEnrollments(tenantId);

        if (!stale()) {
          const freshCourses = (await db.courses.toArray()).filter((c: any) =>
            sameTenantLoose(c, tenantId)
          );
          const freshUsers = (await db.users.toArray()).filter(
            (u: any) => u.role !== "admin" && sameTenantLoose(u, tenantId)
          );
          const freshRows = (await getEnrollments(tenantId)) as any[];
          setCourses(freshCourses);
          setUsers(freshUsers);
          setEnrollRows(freshRows);
        }
      } catch (e) {
        console.warn("CourseManagement: remote merge failed, using local DB", e);
      } finally {
        if (!stale()) setMerging(false);
      }
    }
  }

  useEffect(() => {
    loadData();
    return () => {
      loadSeqRef.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ------------------------------------------------------------------------
     DERIVED STATE
  -------------------------------------------------------------------------- */

  const selectedCourse = useMemo(
    () => courses.find((c) => c.id === selectedCourseId) || null,
    [courses, selectedCourseId]
  );

  const membersByCourse = useMemo(() => {
    const m = new Map<string, Set<string>>();
    for (const r of enrollRows) {
      if (!m.has(r.courseId)) m.set(r.courseId, new Set());
      m.get(r.courseId)!.add(r.userId);
    }
    return m;
  }, [enrollRows]);

  const trainers = useMemo(() => users.filter((u) => u.role === "trainer"), [users]);
  const trainees = useMemo(() => users.filter((u) => u.role === "trainee"), [users]);

  const filteredCourseList = useMemo(() => {
    const q = courseSearch.trim().toLowerCase();
    if (!q) return courses;
    return courses.filter(
      (c: any) =>
        (c.name || "").toLowerCase().includes(q) ||
        (c.description || "").toLowerCase().includes(q) ||
        (c.tuitionType || "").toLowerCase().includes(q)
    );
  }, [courses, courseSearch]);

  /** Search + filter-chip view used by the single course list. */
  const visibleCourses = useMemo(() => {
    if (courseFilter === "all") return filteredCourseList;
    if (courseFilter === "paid")
      return filteredCourseList.filter((c: any) => c.tuitionType === "paid");
    return filteredCourseList.filter((c: any) => c.tuitionType !== "paid");
  }, [filteredCourseList, courseFilter]);

  const memberQuery = memberSearch.trim().toLowerCase();

  const filteredTrainers = useMemo(() => {
    if (!memberQuery) return trainers;
    return trainers.filter(
      (u: any) =>
        (u.username || "").toLowerCase().includes(memberQuery) ||
        (u.phone || "").toLowerCase().includes(memberQuery) ||
        (u.email || "").toLowerCase().includes(memberQuery)
    );
  }, [trainers, memberQuery]);

  const filteredTrainees = useMemo(() => {
    if (!memberQuery) return trainees;
    return trainees.filter(
      (u: any) =>
        (u.username || "").toLowerCase().includes(memberQuery) ||
        (u.phone || "").toLowerCase().includes(memberQuery) ||
        (u.email || "").toLowerCase().includes(memberQuery)
    );
  }, [trainees, memberQuery]);

  const currentSet = useMemo(
    () => (selectedCourseId ? membersByCourse.get(selectedCourseId) || new Set<string>() : new Set<string>()),
    [selectedCourseId, membersByCourse]
  );

  const addedCount = useMemo(() => [...draft].filter((id) => !currentSet.has(id)).length, [draft, currentSet]);
  const removedCount = useMemo(() => [...currentSet].filter((id) => !draft.has(id)).length, [draft, currentSet]);
  const hasChanges = addedCount > 0 || removedCount > 0;

  /* ------------------------------------------------------------------------
     SELECTION + FORM LOADING
  -------------------------------------------------------------------------- */

  function selectCourse(id: string) {
    setSelectedCourseId(id);
    setDetailOpen(true);
    draftDirtyRef.current = false;
    setDetailTabFromCourse(id);
    setMemberSearch("");
  }

  /** Courses with members open on the Members tab; empty ones on Details. */
  function setDetailTabFromCourse(id: string) {
    setTab((membersByCourse.get(id)?.size ?? 0) > 0 ? "members" : "details");
  }

  // Load the edit form whenever the selection changes, and also when the
  // selected course itself arrives or updates (deep-link cold start: the
  // course may exist only in the cloud until the background merge lands it).
  // In-progress edits are never clobbered — formDirty guards that.
  useEffect(() => {
    if (!selectedCourseId) {
      setForm(EMPTY_COURSE_FORM);
      setFormDirty(false);
      return;
    }
    const sel = courses.find((c: any) => c.id === selectedCourseId);
    if (!sel || formDirty) return; // not merged yet, or the admin owns the form
    setForm(fromCourse(sel));
    setFormDirty(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCourseId, courses]);

  // In the list-and-sheet layout the admin opens a course explicitly — no
  // auto-select of the first row. A deep-linked initialCourseId still opens
  // its sheet once the course resolves from the local paint or cloud merge.
  useEffect(() => {
    if (!initialCourseId || detailOpen) return;
    if (isLoading || merging) return;
    if (courses.some((c: any) => c.id === initialCourseId)) selectCourse(initialCourseId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialCourseId, isLoading, merging, courses, detailOpen]);

  // Draft follows the canonical enrollment rows while the admin has not
  // ticked anything — a background merge can freely correct it.
  useEffect(() => {
    if (isLoading) return;
    if (draftDirtyRef.current) return;
    if (!selectedCourseId) {
      setDraft(new Set());
      return;
    }
    setDraft(new Set(membersByCourse.get(selectedCourseId) || new Set<string>()));
  }, [selectedCourseId, membersByCourse, isLoading]);

  function patchForm(patch: Partial<CourseForm>) {
    setFormDirty(true);
    setForm((prev) => ({ ...prev, ...patch }));
  }

  /* ------------------------------------------------------------------------
     COURSE CRUD
  -------------------------------------------------------------------------- */

  async function saveCourseEdits() {
    if (!selectedCourse || savingCourse) return;
    const error = validateCourseForm(form);
    if (error) {
      showSnack(error, C.red);
      return;
    }
    setSavingCourse(true);
    try {
      const updated: any = {
        ...selectedCourse,
        name: form.name.trim(),
        description: form.description.trim(),
        tuitionType: form.tuitionType,
        amount: form.tuitionType === "paid" ? Number(form.amount.replace(/,/g, "")) || 0 : 0,
        startDate: isoFromFormDate(form.startDate),
        period: form.period.trim(),
        logo: form.logo.trim(),
      };
      await updateCourse(updated as Course);
      // v1.2 — cloud write through the tenant RPC. Best-effort: on failure
      // the row stays synced:false and the sync queue retries.
      try {
        await pushCourseRowToCloud(updated, cloudTenantId());
        const patch: any = { synced: true };
        await db.courses.update(updated.id, patch);
      } catch (e: any) {
        console.warn("CourseManagement: cloud push queued for retry:", e?.message || e);
      }
      showSnack(`${updated.name} saved.`);
      await loadData();
    } catch (e: any) {
      showSnack(e?.message || "Could not save the course.", C.red);
    } finally {
      setSavingCourse(false);
    }
  }

  async function createCourse() {
    if (savingCourse) return;
    const error = validateCourseForm(newForm);
    if (error) {
      showSnack(error, C.red);
      return;
    }
    let cu: any = {};
    try {
      cu = JSON.parse(localStorage.getItem("currentUser") || "{}");
    } catch {
      /* ignore */
    }
    const tenantId = cu?.tenantId || cu?.tenant_id || "";
    if (!tenantId) {
      showSnack("No institution is linked to your session — sign in again, then create courses.", C.red);
      return;
    }
    setSavingCourse(true);
    try {
      const row: any = {
        id: makeId(),
        name: newForm.name.trim(),
        description: newForm.description.trim(),
        tuitionType: newForm.tuitionType,
        amount: newForm.tuitionType === "paid" ? Number(newForm.amount.replace(/,/g, "")) || 0 : 0,
        startDate: isoFromFormDate(newForm.startDate),
        period: newForm.period.trim(),
        logo: newForm.logo.trim(),
        tenantId,
        createdAt: new Date().toISOString(),
        synced: false,
      };
      const id = await addCourse(row as Course);
      // v1.2 — cloud write through the tenant RPC. Best-effort: on failure
      // the row stays synced:false and the sync queue retries.
      try {
        await pushCourseRowToCloud(row, tenantId);
        // row.id is the key addCourse persisted under; `id` (addCourse's
        // return value) is the fallback — keeps the Dexie key a real string.
        const patch: any = { synced: true };
        await db.courses.update(id || row.id, patch);
      } catch (e: any) {
        console.warn("CourseManagement: cloud push queued for retry:", e?.message || e);
      }
      setCreating(false);
      showSnack(`${row.name} created.`);
      await loadData();
      setSelectedCourseId(id);
      setTab("details");
      setDetailOpen(true);
    } catch (e: any) {
      showSnack(e?.message || "Could not create the course.", C.red);
    } finally {
      setSavingCourse(false);
    }
  }

  async function removeCourse() {
    if (!confirmDelete || deleting) return;
    const target = confirmDelete;
    setDeleting(true);
    try {
      // Cascades locally (materials, assignments, submissions, enrollments,
      // schedules, chat, live sessions) and soft-deletes in the cloud.
      await deleteCourse(target.id);
      // v1.2 — cloud delete through the tenant RPC (RLS blocks the direct
      // path for the anon client). The local tombstone + retry queue stays
      // as the fallback when this cannot run.
      try {
        await deleteCourseRowFromCloud(target.id, cloudTenantId());
      } catch (e: any) {
        console.warn("CourseManagement: cloud delete queued for retry:", e?.message || e);
      }
      setConfirmDelete(null);
      if (selectedCourseId === target.id) setSelectedCourseId(null);
      showSnack(
        online
          ? `${target.name || "Course"} deleted.`
          : `${target.name || "Course"} deleted — cloud cleanup will finish when you're back online.`,
        online ? C.green : C.orange
      );
    } catch (e: any) {
      // Local delete already succeeded; the cloud delete keeps retrying.
      setConfirmDelete(null);
      if (selectedCourseId === target.id) setSelectedCourseId(null);
      showSnack(e?.message || "Deleted locally, but the cloud delete will retry.", C.orange);
    } finally {
      setDeleting(false);
      await loadData();
    }
  }

  /* ------------------------------------------------------------------------
     MEMBERS (attach users to the course)
  -------------------------------------------------------------------------- */

  function toggleDraft(id: string) {
    draftDirtyRef.current = true;
    setDraft((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function setSectionAll(ids: string[], on: boolean) {
    draftDirtyRef.current = true;
    setDraft((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  async function saveRoster() {
    if (!selectedCourse || savingRoster) return;
    setSavingRoster(true);
    try {
      const res = await applyCourseAssignments({
        courseId: selectedCourse.id,
        userIds: [...draft],
      });

      // Best-effort mirror of assigned_courses for every touched user.
      for (const uid of res.touchedUsers) {
        pushUserAssignmentsMirror(uid).catch(() => undefined);
      }

      showSnack(
        res.cloudSynced
          ? `Roster saved — ${res.added.length} added, ${res.removed.length} removed`
          : `Roster saved locally — ${res.added.length} added, ${res.removed.length} removed · Will retry when online`,
        res.cloudSynced ? C.green : C.orange
      );
      if (res.errors.length > 0) {
        console.warn("CourseManagement: roster save errors", res.errors);
      }

      await loadData();
      draftDirtyRef.current = false;
    } catch (e: any) {
      showSnack(e?.message || "Could not save the roster.", C.red);
    } finally {
      setSavingRoster(false);
    }
  }

  /* ==========================================================================
     RENDER
  ========================================================================== */

  const detailStartDate = selectedCourse ? formatDate(selectedCourse.startDate) : "";
  const memberCount = selectedCourseId ? membersByCourse.get(selectedCourseId)?.size ?? 0 : 0;

  const trainersOn = filteredTrainers.every((u: any) => draft.has(u.id));
  const traineesOn = filteredTrainees.every((u: any) => draft.has(u.id));

  const courseFormPane = (target: CourseForm, setTarget: (patch: Partial<CourseForm>) => void) => (
    <>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 16 }}>
        <TextField
          label="Course name"
          value={target.name}
          onChange={(v) => setTarget({ name: v })}
          placeholder="e.g. Mathematics P4"
        />
        <TextField
          label="Period"
          value={target.period}
          onChange={(v) => setTarget({ period: v })}
          placeholder="e.g. Term 1 · Mon & Wed"
        />
        <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
          <span style={{ fontSize: 12, fontWeight: 500, color: C.onSurfaceVariant, letterSpacing: "0.01em", fontFamily: font }}>
            Tuition
          </span>
          <TuitionSegmented value={target.tuitionType} onChange={(k) => setTarget({ tuitionType: k })} />
        </div>
        <TextField
          label="Amount"
          suffix="UGX"
          value={target.tuitionType === "free" ? "" : target.amount}
          disabled={target.tuitionType === "free"}
          onChange={(v) => setTarget({ amount: v.replace(/[^0-9]/g, "") })}
          inputMode="numeric"
          placeholder="e.g. 150000"
          supporting={target.tuitionType === "free" ? "Free courses carry no amount." : "Ugandan Shillings — digits only."}
        />
        <TextField
          label="Start date"
          type="date"
          value={target.startDate}
          onChange={(v) => setTarget({ startDate: v })}
        />
        <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
          <span style={{ fontSize: 12, fontWeight: 500, color: C.onSurfaceVariant, letterSpacing: "0.01em", fontFamily: font }}>
            Course logo
          </span>
          <LogoPicker value={target.logo} onChange={(d) => setTarget({ logo: d })} onError={(m) => showSnack(m, C.red)} />
        </div>
      </div>
      <div style={{ marginTop: 16 }}>
        <TextField
          label="Description"
          multiline
          rows={3}
          value={target.description}
          onChange={(v) => setTarget({ description: v })}
          placeholder="What the course covers…"
        />
      </div>
    </>
  );

  return (
    <div
      className="cm-root"
      style={{
        width: "100%",
        minHeight: "100%",
        background: C.background,
        fontFamily: font,
        boxSizing: "border-box",
        overflowX: "hidden",
        color: C.onSurface,
      }}
    >
      <style>{`
        @keyframes cmShimmer { 0% { opacity: 1; } 50% { opacity: 0.35; } 100% { opacity: 1; } }
        @keyframes cmFadeUp { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
        @keyframes cmSnackbar { from { transform: translateY(24px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
        @keyframes cmRipple { from { transform: scale(0); opacity: 0.12; } to { transform: scale(4); opacity: 0; } }
        @keyframes cmSpin { to { transform: rotate(360deg); } }

        .cm-root button:focus-visible,
        .cm-root input:focus-visible,
        .cm-root [tabindex]:focus-visible { outline: 2px solid ${C.primary}; outline-offset: 2px; }

        .cm-rowitem { transition: background 0.12s ease; }
        .cm-rowitem:hover { background: ${C.surfaceVariant}; }

        .cm-chip { border: 1px solid ${C.outlineVariant}; background: ${C.surface}; color: ${C.onSurfaceVariant}; border-radius: 999px; padding: 8px 14px; font-size: 13px; font-weight: 500; cursor: pointer; min-height: 36px; display: inline-flex; align-items: center; font-family: ${font}; transition: ${motion}; }
        .cm-chip--on { border-color: ${C.primary}; background: ${C.primaryContainer}; color: ${C.onPrimaryContainer}; }

        .cm-seg { padding: 8px 16px; font-size: 14px; font-weight: 500; border: 1px solid ${C.outlineVariant}; background: transparent; color: ${C.onSurfaceVariant}; cursor: pointer; border-radius: 999px; transition: ${motion}; font-family: ${font}; }
        .cm-seg--on { background: ${C.primaryContainer}; color: ${C.onPrimaryContainer}; border-color: ${C.primary}; }

        .cm-fab { position: fixed; right: 16px; bottom: calc(16px + env(safe-area-inset-bottom, 0px)); z-index: 50; display: inline-flex; align-items: center; gap: 8px; background: ${C.primary}; color: ${C.onPrimary}; border: none; border-radius: 18px; padding: 14px 20px 14px 16px; font-size: 14px; font-weight: 500; font-family: ${font}; cursor: pointer; box-shadow: ${S.level2}; max-width: calc(100vw - 32px); transition: transform 0.06s ease, filter 0.08s ease; }
        .cm-fab:active { transform: scale(0.97); filter: brightness(0.96); }

        .cmDialog { overflow-y: auto; }
        .cmDialog::-webkit-scrollbar { width: 6px; }
        .cmDialog::-webkit-scrollbar-thumb { background: #C4C7C5; border-radius: 10px; }
        .cmDialog::-webkit-scrollbar-track { background: transparent; }

        @media (min-width: 640px) {
          .cmDialogShell { align-items: center; padding: 24px; }
          .cmDialog { width: 620px; max-height: 88vh; border-radius: ${R.xl}px; }
        }
      `}</style>

      {/* M3 top app bar */}
      <div style={{ position: "sticky", top: 0, zIndex: 20, background: C.surface, borderBottom: `1px solid ${C.outlineVariant}`, padding: "8px 12px", display: "flex", alignItems: "center", gap: 4, minHeight: 56, paddingLeft: "max(12px, env(safe-area-inset-left, 0px))", paddingRight: "max(12px, env(safe-area-inset-right, 0px))" }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <h1 style={{ margin: 0, fontSize: 20, fontWeight: 500, lineHeight: 1.2, color: C.onSurface, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>Courses</h1>
          <div style={{ fontSize: 12, color: C.onSurfaceVariant, marginTop: 2 }}>
            {isLoading ? "Loading courses…" : `${visibleCourses.length} of ${courses.length} courses${!online ? " · offline mode" : ""}`}
          </div>
        </div>
        {!online && <Chip label="Offline" bg={C.orangeBg} fg={C.orange} />}
        <IconButton label="Refresh" disabled={isLoading} onClick={() => void loadData()}>
          <Icon path={ICON_PATHS.refresh} />
        </IconButton>
      </div>

      {/* Shell — centered content */}
      <div style={{ maxWidth: 860, margin: "0 auto", padding: "16px 16px 112px", boxSizing: "border-box" }}>
        {!online && (
          <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", borderRadius: R.md, background: C.orangeBg, marginBottom: 12 }}>
            <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke={C.orange} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
              <path d="m10.29 3.86-8.4 14.14A2 2 0 0 0 3.6 21h16.8a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
              <path d="M12 9v4" />
              <path d="M12 17h.01" />
            </svg>
            <span style={{ fontSize: 13, color: C.orange, lineHeight: 1.45, flex: 1, minWidth: 0 }}>
              You're offline — courses, edits and rosters save on this device and update automatically when the connection returns.
            </span>
          </div>
        )}

        {/* Stat tiles */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(96px, 1fr))", gap: 8, marginBottom: 12 }}>
          {([
            [courses.length, "Courses"],
            [courses.filter((c: any) => c.tuitionType === "paid").length, "Paid"],
            [courses.filter((c: any) => c.tuitionType !== "paid").length, "Free"],
            [enrollRows.length, "Enrollments"],
          ] as [number, string][]).map(([value, label]) => (
            <div key={label} style={{ background: C.surface, border: `1px solid ${C.outlineVariant}`, borderRadius: 16, padding: "10px 12px", minWidth: 0 }}>
              <span style={{ display: "block", fontSize: 20, fontWeight: 600, lineHeight: 1.2, color: C.onSurface }}>{value}</span>
              <span style={{ display: "block", fontSize: 11, color: C.onSurfaceVariant, marginTop: 2 }}>{label}</span>
            </div>
          ))}
        </div>

        {/* M3 search */}
        <SearchBox value={courseSearch} onChange={setCourseSearch} placeholder="Search courses…" />

        {/* Filter chips */}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", margin: "12px 0 14px" }}>
          {(["all", "paid", "free"] as const).map((key) => {
            const labels: Record<string, string> = { all: "All", paid: "Paid", free: "Free" };
            const on = courseFilter === key;
            return (
              <button key={key} type="button" className={"cm-chip" + (on ? " cm-chip--on" : "")} onClick={() => setCourseFilter(key)}>
                {labels[key]}
              </button>
            );
          })}
        </div>

        {/* Course list */}
        <div style={cardBase}>
          {isLoading ? (
            <>
              <SkeletonRow />
              <SkeletonRow />
              <SkeletonRow />
            </>
          ) : visibleCourses.length === 0 ? (
            <EmptyState
              title={courseSearch || courseFilter !== "all" ? "No matching courses" : "No courses yet"}
              description={
                courseSearch || courseFilter !== "all"
                  ? "No courses match the current search or filter."
                  : "Tap “Add course” to create your first course, then attach trainers and trainees from its Members tab."
              }
            />
          ) : (
            visibleCourses.map((c: any) => {
              const mc = membersByCourse.get(c.id)?.size ?? 0;
              return (
                <div key={c.id} className="cm-rowitem" style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 16px", borderBottom: `1px solid ${C.separatorLight}`, position: "relative", overflow: "hidden" }}>
                  <div
                    style={{ display: "flex", alignItems: "center", gap: 12, flex: 1, minWidth: 0, cursor: "pointer" }}
                    onClick={(e) => { spawnRipple(e); selectCourse(c.id); }}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectCourse(c.id); } }}
                  >
                    <CourseIcon logo={c.logo} size={40} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 15, fontWeight: 500, color: C.onSurface, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{c.name || "Untitled course"}</div>
                      <div style={{ fontSize: 12, color: C.onSurfaceVariant, marginTop: 2, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {c.tuitionType === "paid" ? `UGX ${formatCurrency(c.amount)}` : "Free course"} · {mc} {mc === 1 ? "member" : "members"}
                      </div>
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                    <IconButton label="Members" onClick={() => { selectCourse(c.id); setTab("members"); }}>
                      <Icon path={ICON_PATHS.people} />
                    </IconButton>
                    <IconButton label="Edit" onClick={() => { selectCourse(c.id); setTab("details"); }}>
                      <Icon path={ICON_PATHS.edit} />
                    </IconButton>
                    <IconButton label="Delete" danger onClick={() => setConfirmDelete(c)}>
                      <Icon path={ICON_PATHS.delete} />
                    </IconButton>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* M3 extended FAB */}
      <button type="button" className="cm-fab" onClick={() => { setNewForm(EMPTY_COURSE_FORM); setCreating(true); }}>
        <Icon path={ICON_PATHS.add} size={22} />
        Add course
      </button>

      {/* Detail + members bottom sheet (replaces the desktop detail panel) */}
      {detailOpen && selectedCourse && (
        <div className="cmDialogShell" onClick={() => setDetailOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 60, background: C.scrim, display: "flex", alignItems: "flex-end", justifyContent: "center", padding: 0, boxSizing: "border-box" }}>
          <div className="cmDialog" onClick={(e) => e.stopPropagation()} style={{ background: C.surface, width: "100%", maxHeight: "92vh", borderRadius: `${R.xl}px ${R.xl}px 0 0`, overflowY: "auto", boxSizing: "border-box", animation: "cmFadeUp 0.22s cubic-bezier(0.2, 0, 0, 1)" }}>
            <div style={{ width: 36, height: 4, borderRadius: 999, background: C.outlineVariant, margin: "10px auto 6px" }} />
            <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "6px 16px 12px", borderBottom: `1px solid ${C.separatorLight}`, flexWrap: "wrap" }}>
              <CourseIcon logo={selectedCourse.logo} size={40} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 18, fontWeight: 500, color: C.onSurface, lineHeight: 1.3, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{selectedCourse.name || "Untitled course"}</div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
                  <Chip label={selectedCourse.tuitionType === "paid" ? `UGX ${formatCurrency(selectedCourse.amount)}` : "Free"} bg={selectedCourse.tuitionType === "paid" ? C.orangeBg : C.greenBg} fg={selectedCourse.tuitionType === "paid" ? C.orange : C.green} />
                  {detailStartDate && <Chip label={`Starts ${detailStartDate}`} bg={C.surfaceVariant} fg={C.onSurfaceVariant} />}
                  <Chip label={`${memberCount} member${memberCount === 1 ? "" : "s"}`} bg={C.blueBg} fg={C.blue} />
                </div>
              </div>
              <IconButton label="Close" onClick={() => setDetailOpen(false)}>
                <Icon path={ICON_PATHS.close} />
              </IconButton>
            </div>

            <div style={{ display: "flex", gap: 8, padding: "10px 16px 0" }}>
              {(
                [
                  ["details", "Details"],
                  ["members", `Members (${memberCount})`],
                ] as const
              ).map(([key, label]) => {
                const on = tab === key;
                return (
                  <button key={key} type="button" className={"cm-seg" + (on ? " cm-seg--on" : "")} onClick={() => setTab(key)}>
                    {label}
                  </button>
                );
              })}
            </div>

            {tab === "details" ? (
              <div style={{ padding: "14px 16px 20px" }}>
                {courseFormPane(form, patchForm)}
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginTop: 18, flexWrap: "wrap" }}>
                  <span style={{ fontSize: 13, color: formDirty ? C.orange : C.onSurfaceVariant }}>
                    {formDirty ? "Unsaved changes" : "Everything saved"}
                  </span>
                  <FilledButton label={savingCourse ? "Saving…" : "Save changes"} onClick={() => void saveCourseEdits()} disabled={!formDirty || savingCourse} />
                </div>
                <div style={{ marginTop: 24, border: `1px solid ${C.outlineVariant}`, borderRadius: R.md, padding: 16, background: C.surface, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                  <div style={{ flex: 1, minWidth: 200 }}>
                    <div style={{ fontSize: 14, fontWeight: 500, color: C.red }}>Delete this course</div>
                    <div style={{ fontSize: 12.5, color: C.onSurfaceVariant, lineHeight: 1.5, marginTop: 4 }}>
                      Removes the course, its materials, assignments, schedules and every member enrollment on this device, then soft-deletes it in the cloud so other devices drop it on their next pull.
                    </div>
                  </div>
                  <FilledButton danger label="Delete course" onClick={() => setConfirmDelete(selectedCourse)} />
                </div>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column" }}>
                <div style={{ padding: "12px 16px 6px" }}>
                  <SearchBox value={memberSearch} onChange={setMemberSearch} placeholder="Search trainers or trainees…" />
                </div>
                <div style={{ borderTop: `1px solid ${C.separatorLight}` }}>
                  <SectionHeader
                    title={`Trainers (${filteredTrainers.length})`}
                    right={
                      filteredTrainers.length > 0 ? (
                        <MiniTextButton label={trainersOn ? "Deselect all" : "Select all"} onClick={() => setSectionAll(filteredTrainers.map((u: any) => u.id), !trainersOn)} />
                      ) : undefined
                    }
                  />
                  {filteredTrainers.map((u: any) => (
                    <PersonRow key={u.id} user={u} checked={draft.has(u.id)} onToggle={() => toggleDraft(u.id)} />
                  ))}
                  {filteredTrainers.length === 0 && (
                    <div style={{ padding: "14px 16px", fontSize: 13, color: C.onSurfaceVariant }}>No trainers in this institution yet.</div>
                  )}
                  <SectionHeader
                    title={`Trainees (${filteredTrainees.length})`}
                    right={
                      filteredTrainees.length > 0 ? (
                        <MiniTextButton label={traineesOn ? "Deselect all" : "Select all"} onClick={() => setSectionAll(filteredTrainees.map((u: any) => u.id), !traineesOn)} />
                      ) : undefined
                    }
                  />
                  {filteredTrainees.map((u: any) => (
                    <PersonRow key={u.id} user={u} checked={draft.has(u.id)} onToggle={() => toggleDraft(u.id)} />
                  ))}
                  {filteredTrainees.length === 0 && (
                    <div style={{ padding: "14px 16px", fontSize: 13, color: C.onSurfaceVariant }}>No trainees in this institution yet.</div>
                  )}
                </div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "12px 16px", borderTop: `1px solid ${C.separatorLight}`, background: C.inset, flexWrap: "wrap" }}>
                  <span style={{ fontSize: 13, color: C.onSurfaceVariant }}>
                    {hasChanges ? `${addedCount} to add · ${removedCount} to remove` : `${draft.size} member${draft.size === 1 ? "" : "s"} selected`}
                  </span>
                  <FilledButton label={savingRoster ? "Saving…" : "Save roster"} onClick={() => void saveRoster()} disabled={!hasChanges || savingRoster} />
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* New course dialog */}
      {creating && (
        <DialogShell
          title="New course"
          onClose={() => setCreating(false)}
          footer={
            <>
              <MiniTextButton label="Cancel" onClick={() => setCreating(false)} />
              <FilledButton label={savingCourse ? "Creating…" : "Create course"} onClick={() => void createCourse()} disabled={savingCourse} />
            </>
          }
        >
          {courseFormPane(newForm, (patch) => setNewForm((prev) => ({ ...prev, ...patch })))}
        </DialogShell>
      )}

      {/* Delete confirmation */}
      {confirmDelete && (
        <DialogShell
          title="Delete course?"
          onClose={() => { if (!deleting) setConfirmDelete(null); }}
          footer={
            <>
              <MiniTextButton label="Cancel" onClick={() => setConfirmDelete(null)} disabled={deleting} />
              <FilledButton danger label={deleting ? "Deleting…" : "Delete"} onClick={() => void removeCourse()} />
            </>
          }
        >
          <p style={{ margin: 0, fontSize: 14, lineHeight: 1.6, color: C.onSurfaceVariant }}>
            <strong style={{ color: C.onSurface }}>{confirmDelete.name || "This course"}</strong> will be
            removed from this device together with its materials, assignments, submissions, schedules and
            all member enrollments. The cloud copy is soft-deleted so every other device drops it too.
          </p>
        </DialogShell>
      )}

      {/* Snackbar — seated above the FAB */}
      {snackbar && (
        <div role="status" style={{ position: "fixed", left: 16, right: 16, bottom: "calc(84px + env(safe-area-inset-bottom, 0px))", zIndex: 70, background: C.inverseSurface, color: C.inverseOnSurface, borderRadius: R.sm, padding: "12px 8px 12px 16px", fontSize: 13.5, lineHeight: 1.5, display: "flex", gap: 6, alignItems: "flex-start", maxWidth: "min(560px, calc(100vw - 32px))", margin: "0 auto", boxShadow: S.level2, animation: "cmSnackbar 0.25s cubic-bezier(0.2, 0, 0, 1)" }}>
          <span style={{ flex: 1, wordBreak: "break-word" }}>{snackbar.message}</span>
          <button type="button" onClick={() => setSnackbar(null)} aria-label="Dismiss" style={{ border: "none", background: "transparent", color: C.inverseOnSurface, width: 32, height: 32, borderRadius: "50%", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
            <Icon path={ICON_PATHS.close} size={16} />
          </button>
        </div>
      )}
    </div>
  );
}
