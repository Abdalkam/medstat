// src/database/supabaseCourseSync.ts
// ─────────────────────────────────────────────────────────────────────────────
// The ONLY module that talks to Supabase for course materials, class
// schedules and the course list (single-writer principle: materialDB,
// scheduleDB, courseDB and sync.ts are the only callers, each through its
// own section).
//
// Two contracts, on purpose:
//  - the materials functions return SyncResult (materialDB checks res.ok);
//  - the schedule/course functions THROW on failure — courseDB and
//    scheduleDB wrap them in try/catch: a failed push must throw so the
//    local row stays synced:false (retryPendingCoursePushes retries it),
//    and a cloud delete of a never-synced row must throw "matched no row"
//    so deleteCourse lifts the tombstone instead of retrying forever.
//
// What this module guarantees, so an uploaded material really enters BOTH
// the local Dexie store and Supabase:
//   1. Rows sent over the wire contain ONLY real course_materials columns.
//      Local-only bookkeeping (pendingSync, …) is dropped by the explicit
//      row mapping — an unknown column makes PostgREST reject the whole
//      write (PGRST204), which is one way materials silently stopped
//      reaching the cloud.
//   2. Values are normalized before the push: non-UUID ids / uploaded_by,
//      and unparseable dates would abort the write (22P02 / 22007). Bad
//      values are corrected or nulled with a console warning instead.
//   3. Every write is verified by reading the row back before success is
//      reported — "the upsert returned no error" is not proof the row is
//      actually there (RLS can make a written row invisible).
//   4. Failures return a plain SyncResult so materialDB can keep the row
//      locally with pendingSync = true and retry on the next reconcile.
// ─────────────────────────────────────────────────────────────────────────────

import { supabase } from "../auth/supabase";
import type { Course, CourseMaterial } from "../types";

/** Table this module owns. Exposed for console debugging. */
export const MATERIALS_TABLE = "course_materials";

/** Placeholder token used by database/sync.ts for offline sign-ins —
 *  with it in localStorage there is no valid Supabase session, so every
 *  REST call can only answer 401. Skip the round trip. */
const OFFLINE_LOGIN_TOKEN = "offline-mode-pending-sync";

export type SyncResult = {
  ok: boolean;
  error?: string;
  /** The row as it now exists (id may have been migrated to a UUID). */
  material?: CourseMaterial;
};

// ─────────────────────────────────────────────────────────────────────────────
// Validation / normalization helpers
// ─────────────────────────────────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Postgres accepts any hex layout for uuid; anything else gives 22P02. */
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

/** Accepts ISO strings, epoch numbers and Date objects → ISO string or null. */
function toIsoOrNull(value: unknown): string | null {
  if (value == null || value === "") return null;
  const d = value instanceof Date ? value : new Date(value as string | number);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function toIntOrZero(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function toBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (value == null || value === "") return fallback;
  return Boolean(value);
}

function describeError(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as { message?: unknown; code?: unknown; hint?: unknown };
    const parts = [e.message, e.code && `(${String(e.code)})`, e.hint].filter(Boolean);
    if (parts.length > 0) return parts.join(" ");
  }
  return String(err ?? "unknown error");
}

function isOfflineLogin(): boolean {
  try {
    return localStorage.getItem("authToken") === OFFLINE_LOGIN_TOKEN;
  } catch {
    return false;
  }
}

/** Tenant id of the signed-in user, from the same localStorage blob the
 *  app's DB modules read ("currentUser" → { id, tenantId }); null if absent. */
function currentTenantId(): string | null {
  try {
    const raw = localStorage.getItem("currentUser");
    if (!raw) return null;
    const user = JSON.parse(raw) as { tenantId?: unknown };
    return typeof user.tenantId === "string" ? user.tenantId : null;
  } catch {
    return null;
  }
}

/** The tenantId argument if given, else the signed-in user's tenant;
 *  undefined when neither is usable (a non-UUID value warns and is dropped
 *  so callers can decide between "fail" (push) and "unscoped" (delete)). */
function resolveTenantId(tenantId?: string, scope = "sync"): string | undefined {
  const tenant = tenantId ?? currentTenantId();
  if (tenant && !isUuid(tenant)) {
    console.warn(`[${scope}] tenant id "${tenant}" is not a UUID — continuing without it`);
    return undefined;
  }
  return tenant ?? undefined;
}

/** Like toIntOrZero but keeps decimals (course amounts can be 250.50). */
function toNumberOrZero(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// Row mapping — camelCase (app) ↔ snake_case (table).
// This is the allow-list: whatever extra fields a local row carries
// (pendingSync, …) can never reach PostgREST.
// ─────────────────────────────────────────────────────────────────────────────

/** Exactly the columns of public.course_materials (created_at is defaulted). */
type MaterialRow = {
  id: string;
  tenant_id: string;
  course_id: string;
  title: string;
  description: string | null;
  file_name: string | null;
  file_type: string | null;
  uploaded_by: string | null;
  uploaded_at: string | null;
  presentation_order: number;
  file_url: string | null;
  allow_download: boolean;
  is_presentation: boolean;
  updated_at: string | null;
  synced: boolean;
};

function toRow(m: CourseMaterial, tenantId: string): MaterialRow {
  // A non-UUID uploaded_by (custom login ids, emails…) aborts the whole
  // push — store null instead, the local copy keeps the original.
  const uploadedBy = isUuid(m.uploadedBy) ? m.uploadedBy : null;
  if (m.uploadedBy && uploadedBy === null) {
    console.warn(
      `[materials] uploaded_by "${m.uploadedBy}" is not a UUID — pushed as null so the row still reaches Supabase`,
    );
  }
  return {
    id: m.id,
    tenant_id: tenantId,
    course_id: m.courseId,
    title: String(m.title ?? ""),
    description: m.description ?? null,
    file_name: m.fileName ?? null,
    file_type: m.fileType ?? null,
    uploaded_by: uploadedBy,
    uploaded_at: toIsoOrNull(m.uploadedAt),
    presentation_order: toIntOrZero(m.presentationOrder),
    file_url: m.fileUrl ?? null,
    allow_download: toBool(m.allowDownload, true),
    is_presentation: toBool(m.isPresentation, false),
    updated_at: new Date().toISOString(),
    synced: true,
  };
}

function toMaterial(r: Record<string, unknown>): CourseMaterial {
  return {
    id: String(r.id),
    courseId: String(r.course_id),
    title: String(r.title ?? ""),
    description: (r.description as string | null) ?? "",
    fileName: (r.file_name as string | null) ?? "",
    fileType: (r.file_type as string | null) ?? "",
    uploadedBy: (r.uploaded_by as string | null) ?? "",
    uploadedAt: (r.uploaded_at as string | null) ?? "",
    presentationOrder: (r.presentation_order as number | null) ?? 0,
    fileUrl: (r.file_url as string | null) ?? "",
    allowDownload: (r.allow_download as boolean | null) ?? true,
    isPresentation: (r.is_presentation as boolean | null) ?? false,
  };
}

/** Rows whose key fields are valid enough for Postgres to accept them. */
function validateForPush(m: CourseMaterial, tenantId: string): string | null {
  if (!tenantId) return "no tenant id in session";
  if (!isUuid(tenantId)) return `tenant id "${tenantId}" is not a UUID`;
  if (!isUuid(m.id)) return `material id "${m.id}" is not a UUID`;
  if (!isUuid(m.courseId)) return `course id "${m.courseId}" is not a UUID`;
  if (!m.title || !String(m.title).trim()) return "material title is empty";
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Writes — upsert + read-back verification
// ─────────────────────────────────────────────────────────────────────────────

/** Push one material. Accepts StoredMaterial (pendingSync is not sent). */
export async function pushMaterialToSupabase(
  material: CourseMaterial,
  tenantId: string,
): Promise<SyncResult> {
  if (isOfflineLogin()) {
    return { ok: false, error: "offline sign-in — Supabase unreachable, will retry" };
  }
  const invalid = validateForPush(material, tenantId);
  if (invalid) return { ok: false, error: invalid };

  const row = toRow(material, tenantId);
  const { error } = await supabase
    .from(MATERIALS_TABLE)
    .upsert(row, { onConflict: "id" });
  if (error) return { ok: false, error: describeError(error) };

  // Read-back verification — only report success when the row is really
  // there and under the right tenant (RLS can hide just-written rows).
  const { data, error: fetchError } = await supabase
    .from(MATERIALS_TABLE)
    .select("id, tenant_id")
    .eq("id", row.id)
    .maybeSingle();
  if (fetchError) {
    return { ok: false, error: `written but verification failed: ${describeError(fetchError)}` };
  }
  if (!data) {
    return {
      ok: false,
      error: "written but not visible on read-back — check RLS policies on course_materials (run restore_course_materials.sql, section 3)",
    };
  }
  if (String((data as Record<string, unknown>).tenant_id) !== tenantId) {
    return { ok: false, error: "row exists under a different tenant — check tenant wiring / RLS" };
  }
  return { ok: true, material };
}

/** Push many materials in ONE request (reorder). Verifies every row. */
export async function pushMaterialsToSupabase(
  materials: CourseMaterial[],
  tenantId: string,
): Promise<SyncResult> {
  if (materials.length === 0) return { ok: true };
  if (isOfflineLogin()) {
    return { ok: false, error: "offline sign-in — Supabase unreachable, will retry" };
  }
  // Validate everything first: one bad row aborts the batch.
  for (const m of materials) {
    const invalid = validateForPush(m, tenantId);
    if (invalid) return { ok: false, error: `${m.title || m.id}: ${invalid}` };
  }

  const rows = materials.map((m) => toRow(m, tenantId));
  const { error } = await supabase
    .from(MATERIALS_TABLE)
    .upsert(rows, { onConflict: "id" });
  if (error) return { ok: false, error: describeError(error) };

  const ids = rows.map((r) => r.id);
  const { data, error: fetchError } = await supabase
    .from(MATERIALS_TABLE)
    .select("id")
    .in("id", ids);
  if (fetchError) {
    return { ok: false, error: `written but verification failed: ${describeError(fetchError)}` };
  }
  const found = new Set((data ?? []).map((r: Record<string, unknown>) => String(r.id)));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) {
    return {
      ok: false,
      error: `${missing.length} row(s) not visible after write — check RLS policies on course_materials`,
    };
  }
  return { ok: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// Delete — verify it actually happened
// ─────────────────────────────────────────────────────────────────────────────

/** PostgREST reports success even when 0 rows matched. The strict delete
 *  pre-reads the row so three outcomes stay distinguishable, and THROWS
 *  (courseDB/scheduleDB wrap these calls in try/catch):
 *    - row absent before the delete → "matched no row" — the row was never
 *      pushed; deleteCourse's catch lifts the tombstone instead of retrying;
 *    - row present before AND after → the RLS delete policy blocked it;
 *    - present before, absent after → the only true success.
 *  With no tenantId the delete runs unscoped — RLS still applies. */
async function verifiedDeleteStrict(table: string, id: string, tenantId?: string): Promise<void> {
  if (isOfflineLogin()) {
    throw new Error("offline sign-in — Supabase unreachable, will retry");
  }
  if (!isUuid(id)) throw new Error(`row id "${id}" is not a UUID`);

  const pre = await supabase.from(table).select("id").eq("id", id).maybeSingle();
  if (pre.error) throw new Error(`delete pre-check failed: ${describeError(pre.error)}`);
  if (!pre.data) {
    throw new Error(`${table} row ${id} matched no row (nothing to delete — likely never synced)`);
  }

  let del = supabase.from(table).delete().eq("id", id);
  if (tenantId) del = del.eq("tenant_id", tenantId);
  const { error } = await del;
  if (error) throw new Error(describeError(error));

  const post = await supabase.from(table).select("id").eq("id", id).maybeSingle();
  if (post.error) throw new Error(`deleted but verification failed: ${describeError(post.error)}`);
  if (post.data) {
    throw new Error("row still present after delete — check the RLS delete policy");
  }
}

/** SyncResult view of the strict delete for materialDB: a confirmed absence
 *  is the goal there, so "matched no row" counts as success — this keeps
 *  deleteMaterialFromSupabase's observable behavior identical to before. */
async function verifiedDelete(table: string, id: string, tenantId?: string): Promise<SyncResult> {
  try {
    await verifiedDeleteStrict(table, id, tenantId);
    return { ok: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/matched no row/.test(msg)) return { ok: true };
    return { ok: false, error: msg };
  }
}

export function deleteMaterialFromSupabase(
  id: string,
  tenantId: string,
): Promise<SyncResult> {
  return verifiedDelete(MATERIALS_TABLE, id, tenantId);
}

// ─────────────────────────────────────────────────────────────────────────────
// Read
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Fetch all materials of one course for one tenant.
 * Returns null (never []) on ANY failure so callers can treat it as
 * "offline / not synced" and leave local data untouched.
 */
export async function fetchCourseMaterialsFromSupabase(
  courseId: string,
  tenantId: string,
): Promise<CourseMaterial[] | null> {
  if (isOfflineLogin()) return null;
  if (!isUuid(courseId) || !isUuid(tenantId)) {
    console.warn("[materials] fetch skipped — courseId/tenantId is not a UUID", { courseId, tenantId });
    return null;
  }
  const { data, error } = await supabase
    .from(MATERIALS_TABLE)
    .select("*")
    .eq("course_id", courseId)
    .eq("tenant_id", tenantId)
    .order("presentation_order", { ascending: true })
    .order("uploaded_at", { ascending: true });
  if (error) {
    // The classic symptom of the missing live table:
    //   PGRST205 / schemaCacheMiss "Could not find the table 'public.course_materials'"
    console.warn("[materials] fetch failed:", describeError(error));
    return null;
  }
  return (data ?? []).map((r: Record<string, unknown>) => toMaterial(r));
}

// ─────────────────────────────────────────────────────────────────────────────
// Schedules — used by scheduleDB. This module cannot see your Schedule type,
// so the row is built GENERALLY: every camelCase key of the passed object is
// converted to snake_case and written as-is (Date → ISO, undefined dropped,
// pendingSync and synced never sent — both are local-only Dexie flags in
// this codebase). If a local field sneaks in that the table does not have,
// PostgREST rejects the write (PGRST204) and the push throws instead of
// silently losing the row.
// SCHEDULE_TABLE must be your real table name — adjust this one constant if
// it differs.
// ─────────────────────────────────────────────────────────────────────────────

export const SCHEDULE_TABLE = "schedules";

/** camelCase → snake_case for an entity of unknown shape. */
function toSnakeRow(entity: Record<string, unknown>): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entity)) {
    if (value === undefined || key === "pendingSync" || key === "synced") continue;
    row[key.replace(/([A-Z])/g, "_$1").toLowerCase()] =
      value instanceof Date ? value.toISOString() : value;
  }
  return row;
}

/** Push one schedule row. Upsert + read-back verification, and it THROWS on
 *  failure — scheduleDB wraps this in try/catch (like courseDB does for
 *  courses), so a failed push keeps the local row pending for retry.
 *  tenantId is optional — falls back to the signed-in user's tenant. Typed
 *  loosely on purpose: the caller's Schedule type is not visible here; the
 *  id/tenant guards keep the write safe. */
export async function pushScheduleToSupabase(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  schedule: any,
  tenantId?: string,
): Promise<void> {
  if (isOfflineLogin()) {
    throw new Error("offline sign-in — Supabase unreachable, will retry");
  }
  const tenant = resolveTenantId(tenantId, "schedules");
  if (!tenant) {
    throw new Error(`no usable tenant id (argument: ${JSON.stringify(tenantId ?? null)})`);
  }
  const entity = (schedule ?? {}) as Record<string, unknown>;
  if (!isUuid(entity.id)) {
    throw new Error(`schedule id "${String(entity.id ?? "")}" is not a UUID`);
  }

  const row = { ...toSnakeRow(entity), id: entity.id, tenant_id: tenant };
  const { error } = await supabase.from(SCHEDULE_TABLE).upsert(row, { onConflict: "id" });
  if (error) throw new Error(describeError(error));

  const { data, error: fetchError } = await supabase
    .from(SCHEDULE_TABLE)
    .select("id, tenant_id")
    .eq("id", row.id)
    .maybeSingle();
  if (fetchError) throw new Error(`written but verification failed: ${describeError(fetchError)}`);
  if (!data) {
    throw new Error(`written but not visible on read-back — check RLS policies on ${SCHEDULE_TABLE}`);
  }
  if (String((data as Record<string, unknown>).tenant_id) !== tenant) {
    throw new Error("row exists under a different tenant — check tenant wiring / RLS");
  }
}

/** Delete one schedule row (verified, THROWS like the course delete). The
 *  tenantId argument is OPTIONAL — scheduleDB calls this with just the id;
 *  the tenant is then taken from the signed-in user, and if that is
 *  unavailable too the delete runs unscoped (by id only, RLS still
 *  applies) but stays verified. A row that was never pushed throws
 *  "matched no row". */
export async function deleteScheduleFromSupabase(
  id: string,
  tenantId?: string,
): Promise<void> {
  await verifiedDeleteStrict(SCHEDULE_TABLE, id, resolveTenantId(tenantId, "schedules"));
}

// ─────────────────────────────────────────────────────────────────────────────
// Courses — used by sync.ts (fetch) and courseDB (push/delete). The column
// set is the one the app already queries (UploadMaterials.tsx maps the same
// fields from this table).
// ─────────────────────────────────────────────────────────────────────────────

export const COURSES_TABLE = "courses";

function toCourse(r: Record<string, unknown>): Course {
  const logo = (r.logo as string | null) ?? "";
  return {
    id: String(r.id),
    name: String(r.name ?? ""),
    description: (r.description as string | null) ?? "",
    logo,
    tenantId: (r.tenant_id as string | null) ?? "",
    trainerId: (r.trainer_id as string | null) ?? "",
    createdAt: (r.created_at as string | null) ?? "",
    tuitionType: (r.tuition_type as string | null) ?? "free",
    amount: (r.amount as number | null) ?? 0,
    startDate: (r.start_date as string | null) ?? "",
    period: (r.period as string | null) ?? "",
    mediaUrl: logo,
    mediaType: "image",
    mediaName: "course-logo",
  };
}

/** Reads a field in either the app's camelCase or a cloud mirror's
 *  snake_case (Dexie rows can hold either shape — see courseDB's
 *  getCoursesByTenant, which tolerates both). */
function field(obj: Record<string, unknown>, camelKey: string): unknown {
  const snakeKey = camelKey.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`);
  return obj[camelKey] ?? obj[snakeKey];
}

/** The allow-list for course writes: exactly the 10 columns of the courses
 *  table the app already reads. Derived app fields (mediaUrl, mediaType,
 *  mediaName) never reach PostgREST — mediaUrl folds back into logo. */
function toCourseRow(course: Record<string, unknown>, tenantId: string): Record<string, unknown> {
  // "||" not "??": an empty-string logo must fall through to mediaUrl too.
  const logo = String((field(course, "logo") as string | null) || (field(course, "mediaUrl") as string | null) || "").trim();
  const trainerId = field(course, "trainerId");
  return {
    id: course.id, // validated by the caller
    tenant_id: tenantId,
    name: String(field(course, "name") ?? "").trim(),
    description: (field(course, "description") as string | null) || null,
    logo: logo || null,
    trainer_id: isUuid(trainerId) ? trainerId : null,
    created_at: toIsoOrNull(field(course, "createdAt")) ?? new Date().toISOString(),
    tuition_type: (field(course, "tuitionType") as string | null) || "free",
    amount: toNumberOrZero(field(course, "amount")),
    start_date: toIsoOrNull(field(course, "startDate")) ?? null,
    period: (field(course, "period") as string | null) || null,
  };
}

/** Push one course row. Upsert + read-back verification, and it THROWS on
 *  failure — courseDB's pushCourseRow wraps this in try/catch: the catch is
 *  what keeps the Dexie row synced:false so retryPendingCoursePushes picks
 *  it up again. tenantId is optional — falls back to the signed-in user's
 *  tenant. Typed loosely on purpose: courseDB's Course type is not visible
 *  here; the allow-list above keeps the write safe. */
export async function pushCourseToSupabase(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  course: any,
  tenantId?: string,
): Promise<void> {
  if (isOfflineLogin()) {
    throw new Error("offline sign-in — Supabase unreachable, will retry");
  }
  const tenant = resolveTenantId(tenantId, "courses");
  if (!tenant) {
    throw new Error(`no usable tenant id (argument: ${JSON.stringify(tenantId ?? null)})`);
  }
  const entity = (course ?? {}) as Record<string, unknown>;
  if (!isUuid(entity.id)) {
    throw new Error(`course id "${String(entity.id ?? "")}" is not a UUID`);
  }
  if (!String(entity.name ?? "").trim()) {
    throw new Error("course name is empty");
  }

  const row = toCourseRow(entity, tenant);
  const { error } = await supabase.from(COURSES_TABLE).upsert(row, { onConflict: "id" });
  if (error) throw new Error(describeError(error));

  const { data, error: fetchError } = await supabase
    .from(COURSES_TABLE)
    .select("id, tenant_id")
    .eq("id", row.id)
    .maybeSingle();
  if (fetchError) throw new Error(`written but verification failed: ${describeError(fetchError)}`);
  if (!data) {
    throw new Error(`written but not visible on read-back — check RLS policies on ${COURSES_TABLE}`);
  }
  if (String((data as Record<string, unknown>).tenant_id) !== tenant) {
    throw new Error("row exists under a different tenant — check tenant wiring / RLS");
  }
}

/** Delete one course row (verified, THROWS). Never-synced rows throw
 *  "matched no row …", which deleteCourse's catch matches with
 *  /matched no row/i to lift the tombstone; tenantId is optional like the
 *  schedule delete — resolved from the signed-in user, unscoped as a last
 *  resort. */
export async function deleteCourseFromSupabase(
  id: string,
  tenantId?: string,
): Promise<void> {
  await verifiedDeleteStrict(COURSES_TABLE, id, resolveTenantId(tenantId, "courses"));
}

/**
 * Fetch all courses of one tenant (optionally only one trainer's).
 * Returns null (never []) on ANY failure, same convention as the materials
 * fetch, so sync.ts can treat it as "offline / not synced" and keep local
 * data untouched.
 */
export async function fetchCoursesFromSupabase(
  tenantId: string,
  trainerId?: string,
): Promise<Course[] | null> {
  if (isOfflineLogin()) return null;
  if (!isUuid(tenantId)) {
    console.warn("[courses] fetch skipped — tenantId is not a UUID", { tenantId });
    return null;
  }
  let query = supabase.from(COURSES_TABLE).select("*").eq("tenant_id", tenantId);
  if (isUuid(trainerId)) query = query.eq("trainer_id", trainerId);
  const { data, error } = await query.order("created_at", { ascending: true });
  if (error) {
    console.warn("[courses] fetch failed:", describeError(error));
    return null;
  }
  return (data ?? []).map((r: Record<string, unknown>) => toCourse(r));
}

// ─────────────────────────────────────────────────────────────────────────────
// Debug helper — call from the browser console to confirm a row landed:
//   await import("./src/database/supabaseCourseSync").then(m =>
//     m.verifyMaterialInSupabase("<material-uuid>", "<tenant-uuid>"))
// ─────────────────────────────────────────────────────────────────────────────

export async function verifyMaterialInSupabase(
  id: string,
  tenantId: string,
): Promise<boolean> {
  if (!isUuid(id)) return false;
  const { data } = await supabase
    .from(MATERIALS_TABLE)
    .select("id, tenant_id")
    .eq("id", id)
    .maybeSingle();
  return !!data && (!isUuid(tenantId) || String((data as Record<string, unknown>).tenant_id) === tenantId);
}
