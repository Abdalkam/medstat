
// src/database/supabaseCourseSync.ts

import { supabase } from "../auth/supabase";
import { apiFetchAny } from "../auth/supabase";
import type { Course, CourseMaterial } from "../types";

/** Table this module owns. Exposed for console debugging. */
export const MATERIALS_TABLE = "course_materials";

export const SCHEDULE_TABLE = "schedules";
export const COURSES_TABLE = "courses";

const OFFLINE_LOGIN_TOKEN = "offline-mode-pending-sync";

export type SyncResult = {
  ok: boolean;
  error?: string;
  material?: CourseMaterial;
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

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

function toNumberOrZero(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function describeError(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as {
      message?: unknown;
      error?: unknown;
      code?: unknown;
      hint?: unknown;
    };

    const parts = [
      e.message ?? e.error,
      e.code && `(${String(e.code)})`,
      e.hint,
    ].filter(Boolean);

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

function getAuthToken(): string | null {
  try {
    const token = localStorage.getItem("authToken");
    if (!token || token === OFFLINE_LOGIN_TOKEN) return null;
    return token;
  } catch {
    return null;
  }
}

/**
 * The application uses its own MedStat JWT rather than Supabase Auth.
 * Material requests therefore go through the authenticated Render API.
 */
async function renderRequest(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  if (isOfflineLogin()) {
    throw new Error("Offline sign-in — changes will be retried when online.");
  }

  const token = getAuthToken();

  if (!token) {
    throw new Error("Your session has expired. Please sign in again.");
  }

  const headers = new Headers(init.headers || {});
  headers.set("Authorization", `Bearer ${token}`);

  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  return apiFetchAny(path, {
    ...init,
    headers,
  });
}

async function renderJson<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await renderRequest(path, init);

  let payload: unknown = null;

  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    throw new Error(
      describeError(payload) ||
        `Server request failed with HTTP ${response.status}`,
    );
  }

  return payload as T;
}

function currentTenantId(): string | null {
  try {
    const raw = localStorage.getItem("currentUser");
    if (!raw) return null;

    const user = JSON.parse(raw) as {
      tenantId?: unknown;
      tenant_id?: unknown;
    };

    const value = user.tenantId ?? user.tenant_id;

    return typeof value === "string" && value.trim()
      ? value.trim()
      : null;
  } catch {
    return null;
  }
}

function resolveTenantId(
  tenantId?: string,
  scope = "sync",
): string | undefined {
  const tenant = tenantId ?? currentTenantId();

  if (tenant && !isUuid(tenant)) {
    console.warn(
      `[${scope}] tenant id "${tenant}" is not a UUID`,
    );
    return undefined;
  }

  return tenant ?? undefined;
}

/** courses.tenant_id is TEXT, so any non-empty tenant identifier is valid. */
function resolveCourseTenantId(tenantId?: string): string | undefined {
  const tenant = tenantId ?? currentTenantId();

  if (typeof tenant !== "string") return undefined;

  const trimmed = tenant.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// COURSE MATERIALS
//
// IMPORTANT:
// Material operations use the Render API, not direct Supabase REST calls.
//
// The browser has a MedStat JWT, not a Supabase Auth session. Direct Supabase
// writes would run as anon and fail the course_materials authenticated-only
// RLS policy.
//
// The Render server uses its private service-role client and enforces:
// - Trainer: upload, edit and delete.
// - Admin: edit and delete existing materials; cannot upload.
// - Trainee: read-only.
// ─────────────────────────────────────────────────────────────────────────────

function validateForPush(
  material: CourseMaterial,
  tenantId: string,
): string | null {
  if (!isUuid(tenantId)) return "tenant id is missing or is not a UUID";
  if (!isUuid(material.id)) {
    return `material id "${material.id}" is not a UUID`;
  }
  if (!isUuid(material.courseId)) {
    return `course id "${material.courseId}" is not a UUID`;
  }
  if (!String(material.title ?? "").trim()) {
    return "material title is empty";
  }

  return null;
}

/** Convert a local CourseMaterial to the Render API's accepted payload. */
function toApiMaterial(
  material: CourseMaterial,
): Record<string, unknown> {
  return {
    id: material.id,
    course_id: material.courseId,
    title: String(material.title ?? "").trim(),
    description: material.description ?? null,
    file_name: material.fileName ?? null,
    file_type: material.fileType ?? null,
    uploaded_by: material.uploadedBy ?? null,
    uploaded_at: toIsoOrNull(material.uploadedAt),
    presentation_order: toIntOrZero(material.presentationOrder),
    file_url: material.fileUrl ?? null,
    allow_download: toBool(material.allowDownload, true),
    is_presentation: toBool(material.isPresentation, false),
  };
}

/** Convert a flat database/API row to the app's camelCase model. */
function toMaterial(row: Record<string, unknown>): CourseMaterial {
  const data =
    row.data && typeof row.data === "object"
      ? (row.data as Record<string, unknown>)
      : {};

  const pick = (camel: string, snake: string): unknown =>
    row[camel] ?? row[snake] ?? data[camel] ?? data[snake];

  return {
    id: String(row.id ?? ""),
    courseId: String(pick("courseId", "course_id") ?? ""),
    title: String(pick("title", "title") ?? ""),
    description: String(pick("description", "description") ?? ""),
    fileName: String(pick("fileName", "file_name") ?? ""),
    fileType: String(pick("fileType", "file_type") ?? ""),
    uploadedBy: String(pick("uploadedBy", "uploaded_by") ?? ""),
    uploadedAt: String(pick("uploadedAt", "uploaded_at") ?? ""),
    presentationOrder:
      Number(pick("presentationOrder", "presentation_order") ?? 0) || 0,
    fileUrl: String(
      pick("fileUrl", "file_url") ??
        row.file_data ??
        data.file_data ??
        "",
    ),
    allowDownload:
      (pick("allowDownload", "allow_download") as boolean | null) ?? true,
    isPresentation:
      (pick("isPresentation", "is_presentation") as boolean | null) ?? false,
  };
}

function sortMaterials(materials: CourseMaterial[]): CourseMaterial[] {
  return materials.sort(
    (a, b) =>
      (a.presentationOrder ?? 0) - (b.presentationOrder ?? 0) ||
      String(a.uploadedAt || "").localeCompare(String(b.uploadedAt || "")),
  );
}

type MaterialApiResponse = {
  success?: boolean;
  materials?: Record<string, unknown>[];
  error?: string;
};

/** Push one material through the authenticated Render API. */
export async function pushMaterialToSupabase(
  material: CourseMaterial,
  tenantId: string,
): Promise<SyncResult> {
  if (isOfflineLogin()) {
    return {
      ok: false,
      error: "offline sign-in — will retry when online",
    };
  }

  const invalid = validateForPush(material, tenantId);
  if (invalid) return { ok: false, error: invalid };

  try {
    const result = await renderJson<MaterialApiResponse>(
      "/api/materials/upsert",
      {
        method: "POST",
        body: JSON.stringify({
          material: toApiMaterial(material),
        }),
      },
    );

    const saved = result.materials?.[0];

    return {
      ok: true,
      material: saved ? toMaterial(saved) : material,
    };
  } catch (error) {
    return {
      ok: false,
      error: describeError(error),
    };
  }
}

/** Push a batch of materials through one authenticated Render request. */
export async function pushMaterialsToSupabase(
  materials: CourseMaterial[],
  tenantId: string,
): Promise<SyncResult> {
  if (materials.length === 0) return { ok: true };

  if (isOfflineLogin()) {
    return {
      ok: false,
      error: "offline sign-in — will retry when online",
    };
  }

  for (const material of materials) {
    const invalid = validateForPush(material, tenantId);

    if (invalid) {
      return {
        ok: false,
        error: `${material.title || material.id}: ${invalid}`,
      };
    }
  }

  try {
    const result = await renderJson<MaterialApiResponse>(
      "/api/materials/upsert",
      {
        method: "POST",
        body: JSON.stringify({
          materials: materials.map(toApiMaterial),
        }),
      },
    );

    if (
      result.materials &&
      result.materials.length !== materials.length
    ) {
      return {
        ok: false,
        error: `The server saved ${result.materials.length} of ${materials.length} materials.`,
      };
    }

    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: describeError(error),
    };
  }
}

/** Delete a material through the authenticated Render API. */
export async function deleteMaterialFromSupabase(
  id: string,
  tenantId: string,
): Promise<SyncResult> {
  if (isOfflineLogin()) {
    return {
      ok: false,
      error: "offline sign-in — will retry when online",
    };
  }

  if (!isUuid(id)) {
    return { ok: false, error: `material id "${id}" is not a UUID` };
  }

  if (!isUuid(tenantId)) {
    return { ok: false, error: "tenant id is missing or is not a UUID" };
  }

  try {
    await renderJson<{ success?: boolean; id?: string }>(
      "/api/materials/delete",
      {
        method: "DELETE",
        body: JSON.stringify({ id }),
      },
    );

    return { ok: true };
  } catch (error) {
    const message = describeError(error);

    // A material that was never uploaded is already absent in the cloud.
    if (/not found/i.test(message)) {
      return { ok: true };
    }

    return { ok: false, error: message };
  }
}

/**
 * Fetch one course's materials through the authenticated Render API.
 * Returns null on failure so materialDB can retain its local Dexie data.
 */
export async function fetchCourseMaterialsFromSupabase(
  courseId: string,
  tenantId: string,
): Promise<CourseMaterial[] | null> {
  if (isOfflineLogin()) return null;

  if (!isUuid(courseId) || !isUuid(tenantId)) {
    console.warn(
      "[materials] fetch skipped — invalid courseId/tenantId",
      { courseId, tenantId },
    );
    return null;
  }

  try {
    const params = new URLSearchParams({
      course_id: courseId,
    });

    const result = await renderJson<
      Record<string, unknown>[] | MaterialApiResponse
    >(`/api/data/course_materials?${params.toString()}`);

    const rows = Array.isArray(result)
      ? result
      : Array.isArray(result.materials)
        ? result.materials
        : [];

    return sortMaterials(
      rows.map((row) => toMaterial(row)),
    );
  } catch (error) {
    console.warn(
      "[materials] Render fetch failed:",
      describeError(error),
    );
    return null;
  }
}

/** Debug helper: verify a material through the authenticated Render API. */
export async function verifyMaterialInSupabase(
  id: string,
  tenantId: string,
): Promise<boolean> {
  if (!isUuid(id) || !isUuid(tenantId) || isOfflineLogin()) {
    return false;
  }

  try {
    const params = new URLSearchParams({ id });

    const rows = await renderJson<Record<string, unknown>[]>(
      `/api/data/course_materials?${params.toString()}`,
    );

    return Array.isArray(rows) &&
      rows.some(
        (row) =>
          String(row.id) === id &&
          String(row.tenant_id) === tenantId,
      );
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// SCHEDULES — existing direct Supabase synchronization retained.
// ─────────────────────────────────────────────────────────────────────────────

function resolveTenantForSchedule(
  tenantId?: string,
): string | undefined {
  return resolveTenantId(tenantId, "schedules");
}

function toSnakeRow(
  entity: Record<string, unknown>,
): Record<string, unknown> {
  const row: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(entity)) {
    if (
      value === undefined ||
      key === "pendingSync" ||
      key === "synced"
    ) {
      continue;
    }

    row[key.replace(/([A-Z])/g, "_$1").toLowerCase()] =
      value instanceof Date ? value.toISOString() : value;
  }

  return row;
}

async function verifiedDeleteStrict(
  table: string,
  id: string,
  tenantId?: string,
): Promise<void> {
  if (isOfflineLogin()) {
    throw new Error("offline sign-in — Supabase unreachable, will retry");
  }

  if (!isUuid(id)) {
    throw new Error(`row id "${id}" is not a UUID`);
  }

  const pre = await supabase
    .from(table)
    .select("id")
    .eq("id", id)
    .maybeSingle();

  if (pre.error) {
    throw new Error(
      `delete pre-check failed: ${describeError(pre.error)}`,
    );
  }

  if (!pre.data) {
    throw new Error(
      `${table} row ${id} matched no row (nothing to delete — likely never synced)`,
    );
  }

  let del = supabase.from(table).delete().eq("id", id);

  if (tenantId) {
    del = del.eq("tenant_id", tenantId);
  }

  const { error } = await del;

  if (error) {
    throw new Error(describeError(error));
  }

  const post = await supabase
    .from(table)
    .select("id")
    .eq("id", id)
    .maybeSingle();

  if (post.error) {
    throw new Error(
      `deleted but verification failed: ${describeError(post.error)}`,
    );
  }

  if (post.data) {
    throw new Error(
      "row still present after delete — check the RLS delete policy",
    );
  }
}

export async function pushScheduleToSupabase(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  schedule: any,
  tenantId?: string,
): Promise<void> {
  if (isOfflineLogin()) {
    throw new Error("offline sign-in — Supabase unreachable, will retry");
  }

  const tenant = resolveTenantForSchedule(tenantId);

  if (!tenant) {
    throw new Error(
      `no usable tenant id (argument: ${JSON.stringify(tenantId ?? null)})`,
    );
  }

  const entity = (schedule ?? {}) as Record<string, unknown>;

  if (!isUuid(entity.id)) {
    throw new Error(
      `schedule id "${String(entity.id ?? "")}" is not a UUID`,
    );
  }

  const row = {
    ...toSnakeRow(entity),
    id: entity.id,
    tenant_id: tenant,
  };

  const { error } = await supabase
    .from(SCHEDULE_TABLE)
    .upsert(row, { onConflict: "id" });

  if (error) throw new Error(describeError(error));

  const { data, error: fetchError } = await supabase
    .from(SCHEDULE_TABLE)
    .select("id, tenant_id")
    .eq("id", row.id)
    .maybeSingle();

  if (fetchError) {
    throw new Error(
      `written but verification failed: ${describeError(fetchError)}`,
    );
  }

  if (!data) {
    throw new Error(
      `written but not visible on read-back — check RLS policies on ${SCHEDULE_TABLE}`,
    );
  }

  if (
    String((data as Record<string, unknown>).tenant_id) !== tenant
  ) {
    throw new Error(
      "row exists under a different tenant — check tenant wiring / RLS",
    );
  }
}

export async function deleteScheduleFromSupabase(
  id: string,
  tenantId?: string,
): Promise<void> {
  await verifiedDeleteStrict(
    SCHEDULE_TABLE,
    id,
    resolveTenantForSchedule(tenantId),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// COURSES — existing doc-store synchronization retained.
// ─────────────────────────────────────────────────────────────────────────────

function field(
  obj: Record<string, unknown>,
  camelKey: string,
): unknown {
  const snakeKey = camelKey.replace(
    /[A-Z]/g,
    (m) => `_${m.toLowerCase()}`,
  );

  return obj[camelKey] ?? obj[snakeKey];
}

function toCourse(
  row: Record<string, unknown>,
): Course {
  const data = (row.data ?? {}) as Record<string, unknown>;

  const pick = (camelKey: string): unknown =>
    field(data, camelKey) ?? field(row, camelKey);

  const logo = String(
    (pick("logo") as string | null) ||
      (pick("mediaUrl") as string | null) ||
      "",
  );

  return {
    id: String(row.id),
    name: String(pick("name") ?? ""),
    description: (pick("description") as string | null) ?? "",
    logo,
    tenantId: (row.tenant_id as string | null) ?? "",
    trainerId: (pick("trainerId") as string | null) ?? "",
    createdAt:
      toIsoOrNull(pick("createdAt")) ??
      (row.updated_at as string | null) ??
      "",
    tuitionType:
      (pick("tuitionType") as string | null) ?? "free",
    amount: toNumberOrZero(pick("amount")),
    startDate: (pick("startDate") as string | null) ?? "",
    period: (pick("period") as string | null) ?? "",
    mediaUrl: logo,
    mediaType: "image",
    mediaName: "course-logo",
  };
}

function toCourseRow(
  course: Record<string, unknown>,
  tenantId: string,
): Record<string, unknown> {
  const logo = String(
    (field(course, "logo") as string | null) ||
      (field(course, "mediaUrl") as string | null) ||
      "",
  ).trim();

  const data: Record<string, unknown> = {
    name: String(field(course, "name") ?? "").trim(),
    description:
      (field(course, "description") as string | null) || null,
    logo: logo || null,
    trainerId:
      (field(course, "trainerId") as string | null) ?? null,
    createdAt:
      toIsoOrNull(field(course, "createdAt")) ??
      new Date().toISOString(),
    tuitionType:
      (field(course, "tuitionType") as string | null) || "free",
    amount: toNumberOrZero(field(course, "amount")),
    startDate: toIsoOrNull(field(course, "startDate")),
    period:
      (field(course, "period") as string | null) || null,
  };

  return {
    id: course.id,
    tenant_id: tenantId,
    data,
    updated_at: new Date().toISOString(),
  };
}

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
    throw new Error(
      `no usable tenant id (argument: ${JSON.stringify(tenantId ?? null)})`,
    );
  }

  const entity = (course ?? {}) as Record<string, unknown>;

  if (!isUuid(entity.id)) {
    throw new Error(
      `course id "${String(entity.id ?? "")}" is not a UUID`,
    );
  }

  if (!String(field(entity, "name") ?? "").trim()) {
    throw new Error("course name is empty");
  }

  const row = toCourseRow(entity, tenant);

  const { data: existing, error: preError } = await supabase
    .from(COURSES_TABLE)
    .select("id, data, tenant_id")
    .eq("id", row.id)
    .maybeSingle();

  if (preError) {
    throw new Error(`pre-read failed: ${describeError(preError)}`);
  }

  if (existing) {
    if (
      String((existing as Record<string, unknown>).tenant_id) !==
      tenant
    ) {
      throw new Error(
        "course belongs to another tenant; refusing to overwrite it",
      );
    }

    const cloudData = (existing as Record<string, unknown>).data;

    if (cloudData && typeof cloudData === "object") {
      row.data = {
        ...(cloudData as Record<string, unknown>),
        ...(row.data as Record<string, unknown>),
      };
    }
  }

  const { error } = await supabase
    .from(COURSES_TABLE)
    .upsert(row, { onConflict: "id" });

  if (error) throw new Error(describeError(error));

  const { data, error: fetchError } = await supabase
    .from(COURSES_TABLE)
    .select("id, tenant_id")
    .eq("id", row.id)
    .maybeSingle();

  if (fetchError) {
    throw new Error(
      `written but verification failed: ${describeError(fetchError)}`,
    );
  }

  if (!data) {
    throw new Error(
      `written but not visible on read-back — check RLS policies on ${COURSES_TABLE}`,
    );
  }

  if (
    String((data as Record<string, unknown>).tenant_id) !== tenant
  ) {
    throw new Error(
      "row exists under a different tenant — check tenant wiring / RLS",
    );
  }
}

export async function deleteCourseFromSupabase(
  id: string,
  tenantId?: string,
): Promise<void> {
  await verifiedDeleteStrict(
    COURSES_TABLE,
    id,
    resolveCourseTenantId(tenantId),
  );
}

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
    console.warn(
      "[courses] fetch failed:",
      describeError(error),
    );
    return null;
  }

  const courses = (data ?? []).map(
    (row: Record<string, unknown>) => toCourse(row),
  );

  const trainer = (trainerId ?? "").trim();

  return trainer
    ? courses.filter((course) => course.trainerId === trainer)
    : courses;
}
