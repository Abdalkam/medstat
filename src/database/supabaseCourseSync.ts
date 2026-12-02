
// src/database/supabaseCourseSync.ts
//
// Medstat Initiative — cloud synchronization
//
// Architecture:
// - Materials: authenticated Render API.
// - Assignments, fields and submissions: Supabase JSONB document tables.
// - Schedules and courses: Supabase JSONB document tables.
//
// Document-table schema:
//   id            uuid
//   tenant_id     text
//   course_id     text
//   assignment_id text
//   data          jsonb
//   updated_at    timestamptz
//
// IMPORTANT:
// The application uses a custom MedStat JWT, not a Supabase Auth session.
// Direct Supabase writes therefore depend on the project's RLS policies.

import { supabase, apiFetchAny } from "../auth/supabase";
import type { Course, CourseMaterial } from "../types";

export const MATERIALS_TABLE = "course_materials";
export const SCHEDULE_TABLE = "schedules";
export const COURSES_TABLE = "courses";
export const ASSIGNMENTS_TABLE = "assignments";
export const ASSIGNMENT_FIELDS_TABLE = "assignment_fields";
export const ASSIGNMENT_SUBMISSIONS_TABLE = "assignment_submissions";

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

  const date =
    value instanceof Date
      ? value
      : new Date(value as string | number);

  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toIntOrZero(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : 0;
}

function toBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (value == null || value === "") return fallback;
  return Boolean(value);
}

function toNumberOrZero(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : 0;
}

function describeError(error: unknown): string {
  if (error && typeof error === "object") {
    const e = error as {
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

  return String(error ?? "unknown error");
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
    throw new Error(
      "Offline sign-in — changes will be retried when online.",
    );
  }

  const token = getAuthToken();

  if (!token) {
    throw new Error(
      "Your session has expired. Please sign in again.",
    );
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

/** TEXT tenant resolver for courses and schedules. */
function resolveCourseTenantId(
  tenantId?: string,
): string | undefined {
  const tenant = tenantId ?? currentTenantId();

  if (typeof tenant !== "string") return undefined;

  const trimmed = tenant.trim();

  return trimmed.length > 0 ? trimmed : undefined;
}

/* -------------------------------------------------------------------------- */
/* JSONB DOCUMENT HELPERS                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Converts a local document into JSON-safe data.
 *
 * Database identity and synchronization metadata are kept in table columns,
 * not duplicated inside the JSONB data object.
 */
function documentData(
  entity: Record<string, unknown>,
): Record<string, unknown> {
  const excluded = new Set([
    "id",
    "tenantId",
    "tenant_id",
    "courseId",
    "course_id",
    "assignmentId",
    "assignment_id",
    "synced",
    "pendingSync",
    "syncedAt",
    "updatedAt",
    "updated_at",
  ]);

  const existingData =
    entity.data && typeof entity.data === "object"
      ? (entity.data as Record<string, unknown>)
      : {};

  const result: Record<string, unknown> = { ...existingData };

  for (const [key, value] of Object.entries(entity)) {
    if (excluded.has(key) || key === "data" || value === undefined) {
      continue;
    }

    result[key] =
      value instanceof Date ? value.toISOString() : value;
  }

  return result;
}

/** Resolve and validate the tenant for a document operation. */
function requireDocumentTenant(
  tenantId?: string,
  entityTenantId?: unknown,
): string {
  const tenant = resolveCourseTenantId(tenantId);

  if (!tenant) {
    throw new Error("No usable tenant id for cloud synchronization.");
  }

  if (
    typeof entityTenantId === "string" &&
    entityTenantId.trim() &&
    entityTenantId.trim() !== tenant
  ) {
    throw new Error(
      "Record belongs to another tenant; refusing cross-tenant synchronization.",
    );
  }

  return tenant;
}

/** Build a standard JSONB document row. */
function makeDocumentRow(
  entity: Record<string, unknown>,
  tenantId: string,
  assignmentId?: string | null,
): Record<string, unknown> {
  const courseId = entity.courseId ?? entity.course_id ?? null;

  return {
    id: entity.id,
    tenant_id: tenantId,
    course_id:
      courseId == null || courseId === ""
        ? null
        : String(courseId),
    assignment_id:
      assignmentId ??
      (entity.assignmentId ?? entity.assignment_id ?? null),
    data: documentData(entity),
    updated_at: new Date().toISOString(),
  };
}

/* -------------------------------------------------------------------------- */
/* ASSIGNMENTS                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Push one assignment to public.assignments.
 *
 * Assignment properties are stored in the data JSONB column.
 */
export async function pushAssignmentToSupabase(
  assignment: unknown,
  tenantId?: string,
): Promise<void> {
  if (isOfflineLogin()) {
    throw new Error(
      "Offline sign-in — assignment changes will be retried when online.",
    );
  }

  const entity = (assignment ?? {}) as Record<string, unknown>;

  if (!isUuid(entity.id)) {
    throw new Error(
      `Assignment id "${String(entity.id ?? "")}" is not a UUID.`,
    );
  }

  const tenant = requireDocumentTenant(
    tenantId,
    entity.tenantId ?? entity.tenant_id,
  );

  const row = makeDocumentRow(entity, tenant);

  const { error } = await supabase
    .from(ASSIGNMENTS_TABLE)
    .upsert(row, { onConflict: "id" });

  if (error) {
    throw new Error(
      `Assignment sync failed: ${describeError(error)}`,
    );
  }
}

/**
 * Delete an assignment from public.assignments.
 * The tenant condition prevents deleting another institution's record.
 */
export async function deleteAssignmentFromSupabase(
  id: string,
  tenantId?: string,
): Promise<void> {
  if (isOfflineLogin()) {
    throw new Error(
      "Offline sign-in — assignment deletion will be retried when online.",
    );
  }

  if (!isUuid(id)) {
    throw new Error(`Assignment id "${id}" is not a UUID.`);
  }

  const tenant = requireDocumentTenant(tenantId);

  const { error } = await supabase
    .from(ASSIGNMENTS_TABLE)
    .delete()
    .eq("id", id)
    .eq("tenant_id", tenant);

  if (error) {
    throw new Error(
      `Assignment deletion failed: ${describeError(error)}`,
    );
  }
}

/* -------------------------------------------------------------------------- */
/* ASSIGNMENT FIELDS                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Push assignment fields to public.assignment_fields.
 *
 * Each field is stored as a separate JSONB document linked by assignment_id.
 */
export async function pushAssignmentFieldsToSupabase(
  assignmentId: string,
  tenantId: string,
  fields: unknown[],
): Promise<void> {
  if (isOfflineLogin()) {
    throw new Error(
      "Offline sign-in — assignment fields will be retried when online.",
    );
  }

  if (!assignmentId.trim()) {
    throw new Error("Assignment id is required for field synchronization.");
  }

  const tenant = requireDocumentTenant(tenantId);

  if (!Array.isArray(fields) || fields.length === 0) {
    return;
  }

  const rows = fields.map((field) => {
    const entity = (field ?? {}) as Record<string, unknown>;

    if (!isUuid(entity.id)) {
      throw new Error(
        `Assignment field id "${String(entity.id ?? "")}" is not a UUID.`,
      );
    }

    const fieldAssignmentId =
      entity.assignmentId ?? entity.assignment_id ?? assignmentId;

    if (String(fieldAssignmentId) !== assignmentId) {
      throw new Error(
        "Assignment field references a different assignment.",
      );
    }

    return makeDocumentRow(
      entity,
      tenant,
      assignmentId,
    );
  });

  const { error } = await supabase
    .from(ASSIGNMENT_FIELDS_TABLE)
    .upsert(rows, { onConflict: "id" });

  if (error) {
    throw new Error(
      `Assignment field sync failed: ${describeError(error)}`,
    );
  }
}

/**
 * Delete all fields belonging to one assignment in the current tenant.
 */
export async function deleteAssignmentFieldsFromSupabase(
  assignmentId: string,
): Promise<void> {
  if (isOfflineLogin()) {
    throw new Error(
      "Offline sign-in — assignment field deletion will be retried.",
    );
  }

  if (!assignmentId.trim()) {
    throw new Error("Assignment id is required for field deletion.");
  }

  const tenant = requireDocumentTenant();

  const { error } = await supabase
    .from(ASSIGNMENT_FIELDS_TABLE)
    .delete()
    .eq("assignment_id", assignmentId)
    .eq("tenant_id", tenant);

  if (error) {
    throw new Error(
      `Assignment field deletion failed: ${describeError(error)}`,
    );
  }
}

/* -------------------------------------------------------------------------- */
/* ASSIGNMENT SUBMISSIONS                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Push one assignment submission to public.assignment_submissions.
 *
 * The submission must already have a UUID id.
 */
export async function pushSubmissionToSupabase(
  submission: unknown,
  tenantId?: string,
): Promise<void> {
  if (isOfflineLogin()) {
    throw new Error(
      "Offline sign-in — submission changes will be retried when online.",
    );
  }

  const entity = (submission ?? {}) as Record<string, unknown>;

  if (!isUuid(entity.id)) {
    throw new Error(
      `Submission id "${String(entity.id ?? "")}" is not a UUID.`,
    );
  }

  const assignmentId =
    entity.assignmentId ?? entity.assignment_id;

  if (
    typeof assignmentId !== "string" ||
    !assignmentId.trim()
  ) {
    throw new Error(
      "Submission is missing its assignmentId.",
    );
  }

  const tenant = requireDocumentTenant(
    tenantId,
    entity.tenantId ?? entity.tenant_id,
  );

  const row = makeDocumentRow(
    entity,
    tenant,
    assignmentId,
  );

  const { error } = await supabase
    .from(ASSIGNMENT_SUBMISSIONS_TABLE)
    .upsert(row, { onConflict: "id" });

  if (error) {
    throw new Error(
      `Submission sync failed: ${describeError(error)}`,
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// COURSE MATERIALS
//
// Material operations use the authenticated Render API.
//
// The browser has a MedStat JWT, not a Supabase Auth session. Direct Supabase
// writes would run as anon and may fail authenticated-only RLS policies.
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
  if (!isUuid(tenantId)) {
    return "tenant id is missing or is not a UUID";
  }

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
function toMaterial(
  row: Record<string, unknown>,
): CourseMaterial {
  const data =
    row.data && typeof row.data === "object"
      ? (row.data as Record<string, unknown>)
      : {};

  const pick = (camel: string, snake: string): unknown =>
    row[camel] ??
    row[snake] ??
    data[camel] ??
    data[snake];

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
      (pick("isPresentation", "is_presentation") as boolean | null) ??
      false,
  };
}

function sortMaterials(
  materials: CourseMaterial[],
): CourseMaterial[] {
  return materials.sort(
    (a, b) =>
      (a.presentationOrder ?? 0) -
        (b.presentationOrder ?? 0) ||
      String(a.uploadedAt || "").localeCompare(
        String(b.uploadedAt || ""),
      ),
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

  if (invalid) {
    return { ok: false, error: invalid };
  }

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
    return {
      ok: false,
      error: `material id "${id}" is not a UUID`,
    };
  }

  if (!isUuid(tenantId)) {
    return {
      ok: false,
      error: "tenant id is missing or is not a UUID",
    };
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

    if (/not found/i.test(message)) {
      return { ok: true };
    }

    return {
      ok: false,
      error: message,
    };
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

    return sortMaterials(rows.map((row) => toMaterial(row)));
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

    return (
      Array.isArray(rows) &&
      rows.some(
        (row) =>
          String(row.id) === id &&
          String(row.tenant_id) === tenantId,
      )
    );
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// SCHEDULES
//
// Table structure:
//   id            uuid
//   tenant_id     text
//   course_id     text
//   assignment_id text
//   data          jsonb
//   updated_at    timestamptz
//
// Schedule-specific properties are stored inside data.
// ─────────────────────────────────────────────────────────────────────────────

function resolveTenantForSchedule(
  tenantId?: string,
): string | undefined {
  return resolveCourseTenantId(tenantId);
}

/** Convert schedule properties into the schedules.data JSONB payload. */
function scheduleData(
  schedule: Record<string, unknown>,
): Record<string, unknown> {
  const data: Record<string, unknown> = {};

  const excludedKeys = new Set([
    "id",
    "tenantId",
    "tenant_id",
    "courseId",
    "course_id",
    "assignmentId",
    "assignment_id",
    "pendingSync",
    "synced",
    "syncedAt",
    "updatedAt",
    "updated_at",
  ]);

  for (const [key, value] of Object.entries(schedule)) {
    if (value === undefined || excludedKeys.has(key)) {
      continue;
    }

    data[key] =
      value instanceof Date ? value.toISOString() : value;
  }

  return data;
}

/**
 * Push a schedule to Supabase.
 * Returns SyncResult so scheduleDB can retain failed records for retry.
 */
export async function pushScheduleToSupabase(
  schedule: unknown,
  tenantId?: string,
): Promise<SyncResult> {
  if (isOfflineLogin()) {
    return {
      ok: false,
      error: "offline sign-in — Supabase unreachable, will retry",
    };
  }

  const tenant = resolveTenantForSchedule(tenantId);

  if (!tenant) {
    return {
      ok: false,
      error: "no usable tenant id for schedule sync",
    };
  }

  const entity = (schedule ?? {}) as Record<string, unknown>;

  if (!isUuid(entity.id)) {
    return {
      ok: false,
      error: `schedule id "${String(entity.id ?? "")}" is not a UUID`,
    };
  }

  const id = entity.id.trim();

  const courseId =
    entity.courseId ?? entity.course_id ?? null;

  const assignmentId =
    entity.assignmentId ?? entity.assignment_id ?? null;

  const row = {
    id,
    tenant_id: tenant,
    course_id:
      courseId == null || courseId === ""
        ? null
        : String(courseId),
    assignment_id:
      assignmentId == null || assignmentId === ""
        ? null
        : String(assignmentId),
    data: scheduleData(entity),
    updated_at: new Date().toISOString(),
  };

  try {
    const { data: existing, error: preError } = await supabase
      .from(SCHEDULE_TABLE)
      .select("id, tenant_id")
      .eq("id", id)
      .maybeSingle();

    if (preError) {
      return {
        ok: false,
        error: `schedule pre-check failed: ${describeError(preError)}`,
      };
    }

    if (
      existing &&
      String(
        (existing as Record<string, unknown>).tenant_id,
      ) !== tenant
    ) {
      return {
        ok: false,
        error:
          "schedule belongs to another tenant; refusing to overwrite it",
      };
    }

    const { error: upsertError } = await supabase
      .from(SCHEDULE_TABLE)
      .upsert(row, { onConflict: "id" });

    if (upsertError) {
      return {
        ok: false,
        error: describeError(upsertError),
      };
    }

    const { data, error: verifyError } = await supabase
      .from(SCHEDULE_TABLE)
      .select("id, tenant_id")
      .eq("id", id)
      .eq("tenant_id", tenant)
      .maybeSingle();

    if (verifyError) {
      return {
        ok: false,
        error: `schedule written but verification failed: ${describeError(verifyError)}`,
      };
    }

    if (!data) {
      return {
        ok: false,
        error:
          `schedule written but not visible on read-back — check RLS policies on ${SCHEDULE_TABLE}`,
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

/**
 * Delete a schedule from Supabase.
 * A missing cloud row is treated as already deleted.
 */
export async function deleteScheduleFromSupabase(
  id: string,
  tenantId?: string,
): Promise<SyncResult> {
  if (isOfflineLogin()) {
    return {
      ok: false,
      error: "offline sign-in — Supabase unreachable, will retry",
    };
  }

  if (!isUuid(id)) {
    return {
      ok: false,
      error: `schedule id "${id}" is not a UUID`,
    };
  }

  const tenant = resolveTenantForSchedule(tenantId);

  if (!tenant) {
    return {
      ok: false,
      error: "no usable tenant id for schedule deletion",
    };
  }

  try {
    const { data: existing, error: preError } = await supabase
      .from(SCHEDULE_TABLE)
      .select("id, tenant_id")
      .eq("id", id)
      .eq("tenant_id", tenant)
      .maybeSingle();

    if (preError) {
      return {
        ok: false,
        error: `schedule delete pre-check failed: ${describeError(preError)}`,
      };
    }

    if (!existing) {
      return { ok: true };
    }

    const { error: deleteError } = await supabase
      .from(SCHEDULE_TABLE)
      .delete()
      .eq("id", id)
      .eq("tenant_id", tenant);

    if (deleteError) {
      return {
        ok: false,
        error: describeError(deleteError),
      };
    }

    const { data: remaining, error: verifyError } = await supabase
      .from(SCHEDULE_TABLE)
      .select("id")
      .eq("id", id)
      .eq("tenant_id", tenant)
      .maybeSingle();

    if (verifyError) {
      return {
        ok: false,
        error: `schedule delete verification failed: ${describeError(verifyError)}`,
      };
    }

    if (remaining) {
      return {
        ok: false,
        error:
          "schedule is still present after delete — check the RLS delete policy",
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

// ─────────────────────────────────────────────────────────────────────────────
// COURSES — doc-store synchronization retained.
// ─────────────────────────────────────────────────────────────────────────────

function field(
  obj: Record<string, unknown>,
  camelKey: string,
): unknown {
  const snakeKey = camelKey.replace(
    /[A-Z]/g,
    (match) => `_${match.toLowerCase()}`,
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
    description:
      (pick("description") as string | null) ?? "",
    logo,
    tenantId: (row.tenant_id as string | null) ?? "",
    trainerId:
      (pick("trainerId") as string | null) ?? "",
    createdAt:
      toIsoOrNull(pick("createdAt")) ??
      (row.updated_at as string | null) ??
      "",
    tuitionType:
      (pick("tuitionType") as string | null) ?? "free",
    amount: toNumberOrZero(pick("amount")),
    startDate:
      (pick("startDate") as string | null) ?? "",
    period:
      (pick("period") as string | null) ?? "",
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
      (field(course, "description") as string | null) ||
      null,
    logo: logo || null,
    trainerId:
      (field(course, "trainerId") as string | null) ??
      null,
    createdAt:
      toIsoOrNull(field(course, "createdAt")) ??
      new Date().toISOString(),
    tuitionType:
      (field(course, "tuitionType") as string | null) ||
      "free",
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
    throw new Error(
      "offline sign-in — Supabase unreachable, will retry",
    );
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
    throw new Error(
      `pre-read failed: ${describeError(preError)}`,
    );
  }

  if (existing) {
    if (
      String(
        (existing as Record<string, unknown>).tenant_id,
      ) !== tenant
    ) {
      throw new Error(
        "course belongs to another tenant; refusing to overwrite it",
      );
    }

    const cloudData = (
      existing as Record<string, unknown>
    ).data;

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

  if (error) {
    throw new Error(describeError(error));
  }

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
    String(
      (data as Record<string, unknown>).tenant_id,
    ) !== tenant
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
  if (isOfflineLogin()) {
    throw new Error(
      "offline sign-in — Supabase unreachable, will retry",
    );
  }

  if (!isUuid(id)) {
    throw new Error(`row id "${id}" is not a UUID`);
  }

  const tenant = resolveCourseTenantId(tenantId);

  if (!tenant) {
    throw new Error("no usable tenant id for course deletion");
  }

  const { data: existing, error: preError } = await supabase
    .from(COURSES_TABLE)
    .select("id, tenant_id")
    .eq("id", id)
    .eq("tenant_id", tenant)
    .maybeSingle();

  if (preError) {
    throw new Error(
      `delete pre-check failed: ${describeError(preError)}`,
    );
  }

  if (!existing) {
    return;
  }

  const { error } = await supabase
    .from(COURSES_TABLE)
    .delete()
    .eq("id", id)
    .eq("tenant_id", tenant);

  if (error) {
    throw new Error(describeError(error));
  }

  const { data: remaining, error: verifyError } = await supabase
    .from(COURSES_TABLE)
    .select("id")
    .eq("id", id)
    .eq("tenant_id", tenant)
    .maybeSingle();

  if (verifyError) {
    throw new Error(
      `deleted but verification failed: ${describeError(verifyError)}`,
    );
  }

  if (remaining) {
    throw new Error(
      "row still present after delete — check the RLS delete policy",
    );
  }
}

export async function fetchCoursesFromSupabase(
  tenantId: string,
  trainerId?: string,
): Promise<Course[] | null> {
  if (isOfflineLogin()) return null;

  const tenant = (tenantId ?? "").trim();

  if (!tenant) {
    console.warn(
      "[courses] fetch skipped — no tenant id in session",
    );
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
    ? courses.filter(
        (course) => course.trainerId === trainer,
      )
    : courses;
}
