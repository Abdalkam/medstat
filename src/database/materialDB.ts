import { db } from "./db";
import type { CourseMaterial } from "../types";

import { supabase } from "../auth/supabase";

/**
 * CourseMaterial plus local-only synchronization bookkeeping.
 * pendingSync is stored in Dexie and is never sent to the cloud.
 */
export type StoredMaterial = CourseMaterial & {
  pendingSync?: boolean;
};

/**
 * Result of a cloud sync attempt. `material` is the (possibly migrated)
 * local copy — present so callers can persist the synced state.
 */
export type SyncResult = {
  ok: boolean;
  error?: string;
  material?: CourseMaterial;
};

// ─────────────────────────────────────────────────────────────────────────────
// v6 — cloud I/O moved from the Render API to the anon RPC layer
//
// The Render backend rejected every material push with
// "Invalid or expired token" because the app's login mints a SYNTHETIC
// token ("session-<uuid>" — see userDB.setSession) that Render's auth
// middleware will never accept. The same 401 is why enrollments never
// landed. The pull had its own problem: the anon client's direct SELECT
// on course_materials is RLS-filtered to zero rows post-Phase-2.
//
// Cloud reads/writes now go through three SECURITY DEFINER RPCs
// (anon-material-rpc.sql), callable by the anon client:
//   upsert_course_material(p_payload jsonb, p_tenant_id text)
//   fetch_course_materials(p_tenant_id text, p_course_id text)
//   delete_course_material(p_material_id text, p_tenant_id text)
// The payload accepts both casings, so the local CourseMaterial objects
// are sent as-is. Offline-first behavior is unchanged: local rows are
// written first, marked pending, and retried on the next page visit.
// Pending rows that were stranded by the old 401s flush automatically
// the first time this module runs with the RPCs in place.
// ─────────────────────────────────────────────────────────────────────────────

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

// ─────────────────────────────────────────────────────────────────────────────
// Tenant helpers
// ─────────────────────────────────────────────────────────────────────────────

function getTenantId(): string {
  try {
    const user = JSON.parse(
      localStorage.getItem("currentUser") || "{}",
    ) as {
      tenantId?: unknown;
      tenant_id?: unknown;
    };

    const tenantId = user.tenantId ?? user.tenant_id;

    return typeof tenantId === "string" ? tenantId.trim() : "";
  } catch {
    return "";
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// RPC transport (replaces supabaseCourseSync's Render-backed functions)
// ─────────────────────────────────────────────────────────────────────────────

/** Cloud row (snake_case per the live course_materials DDL) → app shape. */
function mapRpcRow(row: any): CourseMaterial {
  return {
    id: String(row?.id ?? ""),
    courseId: String(row?.course_id ?? row?.courseId ?? ""),
    title: String(row?.title ?? ""),
    description: String(row?.description ?? ""),
    fileUrl: String(row?.file_url ?? row?.fileUrl ?? ""),
    fileName: String(row?.file_name ?? row?.fileName ?? ""),
    fileType: String(
      row?.file_type ?? row?.fileType ?? "application/octet-stream",
    ),
    allowDownload: row?.allow_download ?? row?.allowDownload ?? true,
    uploadedBy: row?.uploaded_by ?? row?.uploadedBy ?? undefined,
    uploadedAt: String(row?.uploaded_at ?? row?.uploadedAt ?? ""),
    presentationOrder: row?.presentation_order ?? row?.presentationOrder ?? 0,
  } as CourseMaterial;
}

/** Payload for upsert_course_material — camelCase keys, both casings OK. */
function materialPayload(material: StoredMaterial): Record<string, unknown> {
  const clean = stripPending(material);

  const payload: Record<string, unknown> = {
    id: clean.id,
    courseId: clean.courseId,
    title: clean.title,
    description: clean.description ?? "",
    fileName: clean.fileName ?? "",
    fileType: clean.fileType ?? "application/octet-stream",
    fileUrl: clean.fileUrl ?? "",
    uploadedAt: clean.uploadedAt || new Date().toISOString(),
    presentationOrder: clean.presentationOrder ?? 0,
  };

  // The cloud column is uuid — only send an uploader id that fits.
  const uploadedBy = clean.uploadedBy;
  if (isUuid(uploadedBy)) {
    payload.uploadedBy = uploadedBy;
  }

  if (clean.allowDownload !== undefined) {
    payload.allowDownload = clean.allowDownload;
  }

  return payload;
}

async function pushMaterialRpc(
  material: StoredMaterial,
  tenantId: string,
): Promise<SyncResult> {
  const { error } = await supabase.rpc("upsert_course_material", {
    p_payload: materialPayload(material),
    p_tenant_id: tenantId,
  });

  if (error) {
    return {
      ok: false,
      error: error.message || "upsert_course_material failed",
      material,
    };
  }

  return { ok: true, material };
}

async function deleteMaterialRpc(
  id: string,
  tenantId: string,
): Promise<SyncResult> {
  const { error } = await supabase.rpc("delete_course_material", {
    p_material_id: id,
    p_tenant_id: tenantId,
  });

  if (error) {
    return {
      ok: false,
      error: error.message || "delete_course_material failed",
    };
  }

  // deleted = 0 is success here too — the row is gone either way.
  return { ok: true };
}

/**
 * Cloud materials of one course, or null when the request itself failed
 * (null means "cloud unavailable — keep local data authoritative").
 */
async function fetchMaterialsRpc(
  courseId: string,
  tenantId: string,
): Promise<CourseMaterial[] | null> {
  const { data, error } = await supabase.rpc("fetch_course_materials", {
    p_tenant_id: tenantId,
    p_course_id: courseId,
  });

  if (error) {
    console.warn(
      "[materials] fetch_course_materials failed:",
      error.message,
    );

    return null;
  }

  const rows = Array.isArray(data) ? data : [];

  return rows.map(mapRpcRow);
}

// ─────────────────────────────────────────────────────────────────────────────
// Delete tombstones
// ─────────────────────────────────────────────────────────────────────────────

const TOMBSTONES_KEY = "medstat_material_tombstones";
const TOMBSTONE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const TOMBSTONE_MAX_COUNT = 500;

function readTombstones(): Record<string, number> {
  try {
    const parsed = JSON.parse(
      localStorage.getItem(TOMBSTONES_KEY) || "{}",
    );

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }

    const valid: Record<string, number> = {};

    for (const [id, timestamp] of Object.entries(parsed)) {
      if (
        typeof timestamp === "number" &&
        Number.isFinite(timestamp)
      ) {
        valid[id] = timestamp;
      }
    }

    return valid;
  } catch {
    return {};
  }
}

function writeTombstones(
  map: Record<string, number>,
): void {
  try {
    localStorage.setItem(
      TOMBSTONES_KEY,
      JSON.stringify(map),
    );
  } catch {
    console.warn("[materials] Could not persist delete tombstones.");
  }
}

function addTombstone(id: string): void {
  const map = readTombstones();
  const now = Date.now();

  // Remove expired tombstones.
  for (const [key, timestamp] of Object.entries(map)) {
    if (now - timestamp > TOMBSTONE_MAX_AGE_MS) {
      delete map[key];
    }
  }

  map[id] = now;

  // Keep the newest entries when the limit is reached.
  const entries = Object.entries(map).sort(
    (a, b) => a[1] - b[1],
  );

  writeTombstones(
    Object.fromEntries(entries.slice(-TOMBSTONE_MAX_COUNT)),
  );
}

function removeTombstone(id: string): void {
  const map = readTombstones();

  if (map[id] !== undefined) {
    delete map[id];
    writeTombstones(map);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ─────────────────────────────────────────────────────────────────────────────

function sortMaterials(
  list: CourseMaterial[],
): CourseMaterial[] {
  return [...list].sort(
    (a, b) =>
      (a.presentationOrder ?? 0) -
        (b.presentationOrder ?? 0) ||
      String(a.uploadedAt || "").localeCompare(
        String(b.uploadedAt || ""),
      ),
  );
}

function stripPending(
  material: StoredMaterial,
): CourseMaterial {
  const { pendingSync: _pendingSync, ...rest } = material;

  return rest as CourseMaterial;
}

function newUuid(): string {
  const cryptoObject = globalThis.crypto;

  if (cryptoObject?.randomUUID) {
    return cryptoObject.randomUUID();
  }

  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(
    /[xy]/g,
    (character) => {
      const random = Math.floor(Math.random() * 16);
      const value =
        character === "x"
          ? random
          : (random & 0x3) | 0x8;

      return value.toString(16);
    },
  );
}

/**
 * Legacy material IDs may not be UUIDs.
 *
 * Migrate the local primary key before attempting a cloud push.
 * The replacement ID is also returned to the caller.
 */
async function ensureUuidId(
  material: StoredMaterial,
): Promise<StoredMaterial> {
  if (isUuid(material.id)) {
    return material;
  }

  const oldId = material.id;

  let newId = newUuid();

  // Avoid overwriting an existing local record.
  while (await db.materials.get(newId)) {
    newId = newUuid();
  }

  const fixed: StoredMaterial = {
    ...material,
    id: newId,
    pendingSync: true,
  };

  await db.transaction(
    "rw",
    db.materials,
    async () => {
      await db.materials.put(fixed);
      await db.materials.delete(oldId);
    },
  );

  console.info(
    `[materials] Migrated legacy ID ${oldId} → ${newId}`,
  );

  return fixed;
}

async function markSynced(
  material: CourseMaterial,
): Promise<void> {
  await db.materials.put({
    ...material,
    pendingSync: false,
  } as StoredMaterial);
}

async function markManySynced(
  materials: CourseMaterial[],
): Promise<void> {
  if (materials.length === 0) return;

  await db.materials.bulkPut(
    materials.map(
      (material) =>
        ({
          ...material,
          pendingSync: false,
        }) as StoredMaterial,
    ),
  );
}

function missingTenantResult(): SyncResult {
  return {
    ok: false,
    error:
      "No business (tenant) ID was found in your session. Please sign out and sign in again.",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal synchronization
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Local-first single-material synchronization.
 *
 * 1. Keep the local copy pending.
 * 2. Ensure the material ID is a UUID.
 * 3. Push through the anon RPC layer.
 * 4. Mark the local copy synced only after confirmed success.
 */
async function syncOne(
  material: CourseMaterial,
): Promise<SyncResult> {
  const tenantId = getTenantId();

  if (!tenantId) {
    console.warn(
      "[materials] Missing tenant ID. Material remains local.",
    );

    return missingTenantResult();
  }

  let stored: StoredMaterial = {
    ...material,
    pendingSync: true,
  };

  try {
    stored = await ensureUuidId(stored);

    const result = await pushMaterialRpc(
      stored,
      tenantId,
    );

    if (!result.ok) {
      console.warn(
        "[materials] Cloud push failed. Retained locally for retry:",
        result.error,
      );

      return {
        ...result,
        material: stored,
      };
    }

    const savedMaterial = result.material ?? stored;

    await markSynced(savedMaterial);

    return {
      ok: true,
      material: savedMaterial,
    };
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : String(error);

    console.error(
      "[materials] Synchronization error:",
      message,
    );

    return {
      ok: false,
      error: message,
      material: stored,
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Public CRUD API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * CREATE
 *
 * Save locally first, then attempt the cloud upload.
 */
export async function addMaterial(
  material: CourseMaterial,
): Promise<SyncResult> {
  const stored: StoredMaterial = {
    ...material,
    pendingSync: true,
  };

  await db.materials.put(stored);

  return syncOne(stored);
}

/**
 * UPDATE
 *
 * Save locally first, then synchronize.
 */
export async function updateMaterial(
  material: CourseMaterial,
): Promise<SyncResult> {
  const stored: StoredMaterial = {
    ...material,
    pendingSync: true,
  };

  await db.materials.put(stored);

  return syncOne(stored);
}

/**
 * BATCH UPDATE
 *
 * Used for material reordering.
 * All local changes are saved before the cloud requests are attempted;
 * rows that fail stay pending and are retried on the next page visit.
 */
export async function updateMaterials(
  materials: CourseMaterial[],
): Promise<SyncResult> {
  if (materials.length === 0) {
    return { ok: true };
  }

  const tenantId = getTenantId();

  const pending: StoredMaterial[] = materials.map(
    (material) => ({
      ...material,
      pendingSync: true,
    }),
  );

  // Preserve the user's changes locally before attempting synchronization.
  await db.materials.bulkPut(pending);

  if (!tenantId) {
    console.warn(
      "[materials] Missing tenant ID. Batch remains local.",
    );

    return missingTenantResult();
  }

  try {
    const fixed: StoredMaterial[] = [];

    for (const material of pending) {
      fixed.push(await ensureUuidId(material));
    }

    const errors: string[] = [];
    const succeeded: StoredMaterial[] = [];

    for (const material of fixed) {
      const result = await pushMaterialRpc(material, tenantId);

      if (result.ok) {
        succeeded.push(material);
      } else {
        errors.push(result.error || "unknown error");
      }
    }

    if (succeeded.length > 0) {
      await markManySynced(succeeded);
    }

    if (errors.length > 0) {
      console.warn(
        "[materials] Batch synchronization failed. Changes retained locally:",
        errors[0],
      );

      return {
        ok: false,
        error:
          errors[0] +
          (errors.length > 1 ? ` (+${errors.length - 1} more)` : ""),
      };
    }

    return { ok: true };
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : String(error);

    console.error(
      "[materials] Batch update error:",
      message,
    );

    return {
      ok: false,
      error: message,
    };
  }
}

/**
 * DELETE
 *
 * 1. Record a tombstone.
 * 2. Delete locally immediately.
 * 3. Attempt cloud deletion.
 * 4. Retain the tombstone if cloud deletion fails.
 */
export async function deleteMaterial(
  id: string,
): Promise<SyncResult> {
  if (!id) {
    return {
      ok: false,
      error: "A material ID is required.",
    };
  }

  addTombstone(id);

  await db.materials.delete(id);

  const tenantId = getTenantId();

  if (!tenantId) {
    console.warn(
      "[materials] Missing tenant ID. Delete retained for retry.",
    );

    return missingTenantResult();
  }

  try {
    const result = await deleteMaterialRpc(
      id,
      tenantId,
    );

    if (result.ok) {
      removeTombstone(id);
    } else {
      console.warn(
        "[materials] Cloud deletion failed. Tombstone retained:",
        result.error,
      );
    }

    return result;
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : String(error);

    console.error(
      "[materials] Delete synchronization error:",
      message,
    );

    return {
      ok: false,
      error: message,
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Local reads — Dexie remains the immediate source for the UI
// ─────────────────────────────────────────────────────────────────────────────

export async function getMaterials(): Promise<CourseMaterial[]> {
  const rows = (await db.materials.toArray()) as StoredMaterial[];

  return sortMaterials(rows.map(stripPending));
}

export async function getCourseMaterials(
  courseId: string,
): Promise<CourseMaterial[]> {
  const rows = (await db.materials
    .where("courseId")
    .equals(courseId)
    .toArray()) as StoredMaterial[];

  return sortMaterials(rows.map(stripPending));
}

export async function getMaterialById(
  id: string,
): Promise<CourseMaterial | undefined> {
  const material = (await db.materials.get(
    id,
  )) as StoredMaterial | undefined;

  return material ? stripPending(material) : undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Reconciliation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Reconcile local materials with the cloud.
 *
 * 1. Retry pending local uploads and updates.
 * 2. Fetch the cloud materials.
 * 3. Retry tombstoned deletions.
 * 4. Merge remote rows without overwriting pending local changes.
 * 5. Remove obsolete local rows that are not pending.
 *
 * If the cloud fetch fails, local data is returned untouched.
 */
export async function reconcileCourseMaterials(
  courseId: string,
  tenantId: string,
): Promise<CourseMaterial[]> {
  if (!courseId || !tenantId) {
    return getCourseMaterials(courseId);
  }

  const localRows = (await db.materials
    .where("courseId")
    .equals(courseId)
    .toArray()) as StoredMaterial[];

  // 1. Retry queued local uploads and updates.
  for (const row of localRows) {
    if (!row.pendingSync) continue;

    try {
      const fixed = await ensureUuidId(row);

      const result = await pushMaterialRpc(
        fixed,
        tenantId,
      );

      if (result.ok) {
        await markSynced(result.material ?? fixed);
      } else {
        console.warn(
          "[materials] Pending push still failing:",
          result.error,
        );
      }
    } catch (error) {
      console.warn(
        "[materials] Pending push retry failed:",
        error,
      );
    }
  }

  // 2. Fetch cloud materials.
  const remote = await fetchMaterialsRpc(
    courseId,
    tenantId,
  );

  if (remote === null) {
    // Never replace local data when the cloud request fails.
    return getCourseMaterials(courseId);
  }

  // 3. Retry deletions recorded in tombstones.
  const tombstones = readTombstones();

  const remoteUsable: CourseMaterial[] = [];

  for (const row of remote) {
    if (tombstones[row.id] !== undefined) {
      const result = await deleteMaterialRpc(
        row.id,
        tenantId,
      );

      if (result.ok) {
        removeTombstone(row.id);
      }

      // Do not reintroduce a material marked for deletion.
      continue;
    }

    remoteUsable.push(row);
  }

  // 4. Merge remote rows, protecting pending local changes.
  const currentLocalRows = (await db.materials
    .where("courseId")
    .equals(courseId)
    .toArray()) as StoredMaterial[];

  const pendingIds = new Set(
    currentLocalRows
      .filter((row) => row.pendingSync)
      .map((row) => row.id),
  );

  const rowsToMerge = remoteUsable.filter(
    (row) => !pendingIds.has(row.id),
  );

  if (rowsToMerge.length > 0) {
    await db.materials.bulkPut(
      rowsToMerge.map(
        (row) =>
          ({
            ...row,
            pendingSync: false,
          }) as StoredMaterial,
      ),
    );
  }

  // 5. Remove local rows absent from the cloud, except pending rows.
  const remoteIds = new Set(
    remoteUsable.map((row) => row.id),
  );

  const afterMerge = (await db.materials
    .where("courseId")
    .equals(courseId)
    .toArray()) as StoredMaterial[];

  for (const row of afterMerge) {
    if (pendingIds.has(row.id)) continue;

    if (!remoteIds.has(row.id) && !row.pendingSync) {
      await db.materials.delete(row.id);
    }
  }

  return getCourseMaterials(courseId);
}
