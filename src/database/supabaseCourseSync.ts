// src/database/supabaseCourseSync.ts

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

/** Course-table tenant: courses.tenant_id is TEXT, so ANY non-empty id is
 *  usable. The UUID-only guard above (correct for uuid columns) silently
 *  disabled the whole course section when a tenant id was not a UUID. */
function resolveCourseTenantId(tenantId?: string): string | undefined {
  const tenant = tenantId ?? currentTenantId();
  if (typeof tenant !== "string") return undefined;
  const trimmed = tenant.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Like toIntOrZero but keeps decimals (course amounts can be 250.50). */
function toNumberOrZero(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// Row mapping — camelCase (app) ↔ doc-store (table).
// v3: the LIVE course_materials table is doc-store shaped exactly like
// courses — { id, tenant_id, course_id, data jsonb, updated_at } — with
// the whole material inside `data` (flat columns like title / file_name /
// file_type / presentation_order do NOT exist; ordering by them made every
// classroom fetch answer 400). Writes therefore send ONLY the five real
// columns; reads take the material out of `data` but still tolerate legacy
// flat rows, so an older mirror keeps working. This is also the allow-list:
// whatever extra fields a local row carries (pendingSync, …) can never
// reach PostgREST.
// ─────────────────────────────────────────────────────────────────────────────

/** Exactly the columns of the doc-store course_materials table. */
type MaterialRow = {
  id: string;
  tenant_id: string;
  course_id: string;
  data: Record<string, unknown>;
  updated_at: string;
};

function toRow(m: CourseMaterial, tenantId: string): MaterialRow {
  // A non-UUID uploaded_by (custom login ids, emails…) cannot be verified
  // by anything downstream — store null instead, the local copy keeps the
  // original.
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
    // The material itself, as the local camelCase shape — this is what
    // TrainerLiveClassroom.mapMaterial and the trainee classroom read back.
    // fileUrl holds either the signed Storage URL or the embedded base64
    // fallback; both travel fine inside jsonb.
    data: {
      id: m.id,
      courseId: m.courseId,
      tenantId,
      title: String(m.title ?? ""),
      description: m.description ?? "",
      fileName: m.fileName ?? "",
      fileType: m.fileType ?? "",
      uploadedBy: uploadedBy ?? "",
      uploadedAt: toIsoOrNull(m.uploadedAt) ?? "",
      presentationOrder: toIntOrZero(m.presentationOrder),
      fileUrl: m.fileUrl ?? "",
      allowDownload: toBool(m.allowDownload, true),
      isPresentation: toBool(m.isPresentation, false),
    },
    updated_at: new Date().toISOString(),
  };
}

/** Cloud row → CourseMaterial. Doc-store rows keep the material inside
 *  `data`; legacy flat rows keep it in top-level columns. Both are read,
 *  `data` first; `file_data` is the older embedded-base64 column name. */
function toMaterial(r: Record<string, unknown>): CourseMaterial {
  const d = r.data && typeof r.data === "object" ? (r.data as Record<string, unknown>) : {};
  const pick = (camelKey: string, snakeKey: string): unknown =>
    d[camelKey] ?? r[camelKey] ?? d[snakeKey] ?? r[snakeKey];
  return {
    id: String(r.id ?? ""),
    courseId: String(pick("courseId", "course_id") ?? r.course_id ?? ""),
    title: String(pick("title", "title") ?? ""),
    description: String(pick("description", "description") ?? ""),
    fileName: String(pick("fileName", "file_name") ?? ""),
    fileType: String(pick("fileType", "file_type") ?? ""),
    uploadedBy: String(pick("uploadedBy", "uploaded_by") ?? ""),
    uploadedAt: String(pick("uploadedAt", "uploaded_at") ?? ""),
    presentationOrder: Number(pick("presentationOrder", "presentation_order") ?? 0) || 0,
    fileUrl: String(d.fileUrl ?? d.file_data ?? d.file_url ?? r.file_url ?? r.file_data ?? ""),
    allowDownload: (pick("allowDownload", "allow_download") as boolean | null) ?? true,
    isPresentation: (pick("isPresentation", "is_presentation") as boolean | null) ?? false,
  };
}

/** Rows whose key fields are valid enough for Postgres to accept them.
 *  The doc-store tenant column is TEXT (like courses.tenant_id), so any
 *  non-empty id passes — the old UUID-only guard silently disabled sync
 *  for non-UUID tenants. */
function validateForPush(m: CourseMaterial, tenantId: string): string | null {
  if (!tenantId || !tenantId.trim()) return "no tenant id in session";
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
 *
 * v3: NO server-side .order() — presentation_order / uploaded_at are not
 * real columns of the doc-store table (the old orders made the whole fetch
 * answer 400). Rows are sorted LOCALLY after the mapping, the same way the
 * trainer classroom does. Guards accept any non-empty ids: the columns are
 * TEXT, and the old UUID-only guard silently skipped legitimate fetches.
 */
export async function fetchCourseMaterialsFromSupabase(
  courseId: string,
  tenantId: string,
): Promise<CourseMaterial[] | null> {
  if (isOfflineLogin()) return null;
  if (!courseId || !courseId.trim() || !tenantId || !tenantId.trim()) {
    console.warn("[materials] fetch skipped — courseId/tenantId missing", { courseId, tenantId });
    return null;
  }
  const { data, error } = await supabase
    .from(MATERIALS_TABLE)
    .select("*")
    .eq("course_id", courseId)
    .eq("tenant_id", tenantId);
  if (error) {
    // The classic symptom of the missing live table:
    //   PGRST205 / schemaCacheMiss "Could not find the table 'public.course_materials'"
    console.warn("[materials] fetch failed:", describeError(error));
    return null;
  }
  const list = (data ?? []).map((r: Record<string, unknown>) => toMaterial(r));
  list.sort(
    (a, b) =>
      (a.presentationOrder ?? 0) - (b.presentationOrder ?? 0) ||
      String(a.uploadedAt || "").localeCompare(String(b.uploadedAt || "")),
  );
  return list;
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
// Courses — used by CourseManagement/sync.ts (fetch) and courseDB
// (push/delete).
//
// v2: MATCHES THE REAL TABLE. The live public.courses table keeps the whole
// course object in ONE `data` jsonb column and derives `name` from it:
//
//   create table public.courses (
//     id uuid not null primary key,
//     tenant_id text not null,
//     course_id text null,
//     assignment_id text null,
//     data jsonb not null default '{}'::jsonb,
//     updated_at timestamptz not null default now(),
//     name text generated always as (nullif(btrim(data->>'name'), '')) stored,
//     daily_room_url text null
//   );
//
// The v1 section assumed a flat table with name/description/logo/
// trainer_id/created_at/tuition_type/amount/start_date/period columns that
// do not exist here. Consequences, all fixed below:
//   - fetch: .order("created_at") (and the optional .eq("trainer_id", …))
//     referenced non-existent columns → PostgREST PGRST204 → the fetch
//     returned null → CourseManagement's cloud merge silently skipped →
//     "No courses yet" although the rows sat in the database;
//   - fetch: toCourse read flat columns → even a successful select mapped
//     everything except id/tenant_id to empty strings;
//   - push: toCourseRow wrote the flat columns AND inserted into `name`,
//     which is GENERATED and can never be written → every push failed →
//     locally created courses stayed "Pending" forever;
//   - fetch/push guarded tenant ids with isUuid, but the column is TEXT —
//     a non-UUID tenant id silently disabled the whole section.
//
// The v2 contract:
//   - writes touch ONLY id, tenant_id, data, updated_at. Every course
//     field lives inside data jsonb; name (generated), course_id,
//     assignment_id and daily_room_url belong to whatever else writes this
//     table and are never sent;
//   - before overwriting, the existing row's data is pre-read and spread
//     under ours, so re-pushing an imported course cannot DELETE jsonb
//     keys the app does not know about — our keys win, theirs survive;
//   - reads take fields out of data (camelCase or snake_case keys — an
//     import may have written either), flat columns as a fallback for a
//     future flat mirror, r.name (the generated column) as the last
//     resort for the course name;
//   - ordering is by updated_at, the only real timestamp column;
//   - the trainer filter runs locally — the trainer id lives inside data
//     and its key case varies, so a server-side jsonb filter would
//     silently miss rows written with the other case.
// ─────────────────────────────────────────────────────────────────────────────

export const COURSES_TABLE = "courses";

/** Reads a key in either the app's camelCase or a cloud mirror's
 *  snake_case (Dexie rows can hold either shape — see courseDB's
 *  getCoursesByTenant, which tolerates both). */
function field(obj: Record<string, unknown>, camelKey: string): unknown {
  const snakeKey = camelKey.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`);
  return obj[camelKey] ?? obj[snakeKey];
}

/** Cloud row → Course. Fields come out of the `data` jsonb first (camelCase
 *  or snake_case keys), flat columns as a fallback, and the generated
 *  r.name as the last resort for the course name. */
function toCourse(r: Record<string, unknown>): Course {
  const data = (r.data ?? {}) as Record<string, unknown>;
  const pick = (camelKey: string): unknown => field(data, camelKey) ?? field(r, camelKey);
  const logo = String((pick("logo") as string | null) || (pick("mediaUrl") as string | null) || "");
  return {
    id: String(r.id),
    name: String(pick("name") ?? ""),
    description: (pick("description") as string | null) ?? "",
    logo,
    tenantId: (r.tenant_id as string | null) ?? "",
    trainerId: (pick("trainerId") as string | null) ?? "",
    createdAt: toIsoOrNull(pick("createdAt")) ?? (r.updated_at as string | null) ?? "",
    tuitionType: (pick("tuitionType") as string | null) ?? "free",
    amount: toNumberOrZero(pick("amount")),
    startDate: (pick("startDate") as string | null) ?? "",
    period: (pick("period") as string | null) ?? "",
    mediaUrl: logo,
    mediaType: "image",
    mediaName: "course-logo",
  };
}

/** The allow-list for course writes against the REAL table: exactly id,
 *  tenant_id, data, updated_at. Every course field goes INSIDE the data
 *  jsonb; the flat columns (name — generated, course_id, assignment_id,
 *  daily_room_url) are never written. Derived app fields (mediaUrl,
 *  mediaType, mediaName) fold back into logo. */
function toCourseRow(course: Record<string, unknown>, tenantId: string): Record<string, unknown> {
  // "||" not "??": an empty-string logo must fall through to mediaUrl too.
  const logo = String(
    (field(course, "logo") as string | null) || (field(course, "mediaUrl") as string | null) || "",
  ).trim();
  const data: Record<string, unknown> = {
    name: String(field(course, "name") ?? "").trim(),
    description: (field(course, "description") as string | null) || null,
    logo: logo || null,
    // jsonb has no uuid constraint — a custom trainer id survives here even
    // though the old flat trainer_id column could not hold it.
    trainerId: (field(course, "trainerId") as string | null) ?? null,
    createdAt: toIsoOrNull(field(course, "createdAt")) ?? new Date().toISOString(),
    tuitionType: (field(course, "tuitionType") as string | null) || "free",
    amount: toNumberOrZero(field(course, "amount")),
    startDate: toIsoOrNull(field(course, "startDate")),
    period: (field(course, "period") as string | null) || null,
  };
  return {
    id: course.id, // validated by the caller
    tenant_id: tenantId,
    data,
    updated_at: new Date().toISOString(),
  };
}

/** Push one course row. Upsert + read-back verification, and it THROWS on
 *  failure — courseDB's pushCourseRow wraps this in try/catch: the catch is
 *  what keeps the Dexie row synced:false so retryPendingCoursePushes picks
 *  it up again. tenantId is optional — falls back to the signed-in user's
 *  tenant, and ANY non-empty id is accepted (courses.tenant_id is TEXT).
 *  Typed loosely on purpose: courseDB's Course type is not visible here;
 *  the allow-list above keeps the write safe. */
export async function pushCourseToSupabase(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  course: any,
  tenantId?: string,
): Promise<void> {
  if (isOfflineLogin()) {
    throw new Error("offline sign-in — Supabase unreachable, will retry");
  }
  const tenant = resolveCourseTenantId(tenantId);
  if (!tenant) {
    throw new Error(`no usable tenant id (argument: ${JSON.stringify(tenantId ?? null)})`);
  }
  const entity = (course ?? {}) as Record<string, unknown>;
  if (!isUuid(entity.id)) {
    throw new Error(`course id "${String(entity.id ?? "")}" is not a UUID`);
  }
  if (!String(field(entity, "name") ?? "").trim()) {
    throw new Error("course name is empty");
  }

  const row = toCourseRow(entity, tenant);

  // Pre-read the existing row and spread its data under ours: a re-push of
  // an imported course must not DELETE jsonb keys the app does not know
  // about — our keys win, unknown keys survive.
  const { data: existing, error: preError } = await supabase
    .from(COURSES_TABLE)
    .select("id, data")
    .eq("id", row.id)
    .maybeSingle();
  if (preError) throw new Error(`pre-read failed: ${describeError(preError)}`);
  if (existing) {
    const cloudData = (existing as Record<string, unknown>).data;
    if (cloudData && typeof cloudData === "object") {
      row.data = {
        ...(cloudData as Record<string, unknown>),
        ...(row.data as Record<string, unknown>),
      };
    }
  }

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
 *  schedule delete — resolved from the signed-in user, any non-empty id
 *  accepted (the column is text). */
export async function deleteCourseFromSupabase(
  id: string,
  tenantId?: string,
): Promise<void> {
  await verifiedDeleteStrict(COURSES_TABLE, id, resolveCourseTenantId(tenantId));
}

/**
 * Fetch all courses of one tenant (optionally only one trainer's).
 * Returns null (never []) on ANY failure, same convention as the materials
 * fetch, so callers can treat it as "offline / not synced" and keep local
 * data untouched.
 *
 * v2 details that matter against the real table:
 *  - orders by updated_at — .order("created_at") hit a column that does
 *    not exist and made this whole fetch fail with PGRST204, which is why
 *    CourseManagement showed nothing while the rows were in the database;
 *  - the trainer filter is LOCAL: the trainer id lives inside the data
 *    jsonb and its key case varies (we write trainerId, an import may have
 *    written trainer_id), so a server-side jsonb filter would silently
 *    miss rows. Course lists are small — one round trip, then filter.
 */
export async function fetchCoursesFromSupabase(
  tenantId: string,
  trainerId?: string,
): Promise<Course[] | null> {
  if (isOfflineLogin()) return null;
  const tenant = (tenantId ?? "").trim();
  if (!tenant) {
    console.warn("[courses] fetch skipped — no tenant id in session");
    return null;
  }
  const { data, error } = await supabase
    .from(COURSES_TABLE)
    .select("id, tenant_id, data, updated_at, name")
    .eq("tenant_id", tenant)
    .order("updated_at", { ascending: true });
  if (error) {
    console.warn("[courses] fetch failed:", describeError(error));
    return null;
  }
  const courses = (data ?? []).map((r: Record<string, unknown>) => toCourse(r));
  const trainer = (trainerId ?? "").trim();
  return trainer ? courses.filter((c) => c.trainerId === trainer) : courses;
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

