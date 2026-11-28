
// src/database/enrollmentDB.ts
// v5 — normalized, tenant-aware, offline-first course assignments.
// Dexie is the local source of truth. Authenticated Render API handles cloud writes.

import { db } from "./db";
import type { Enrollment } from "../types";
import {
  markDeleted,
  unmarkDeleted,
  isDeleted,
  getDeletedIds,
} from "./deletedIdsTracker";

const API_BASE_URL = (
  import.meta.env.VITE_API_URL ||
  (import.meta.env.PROD ? "https://medstat-3rxl.onrender.com" : "")
).replace(/\/+$/, "");

const PENDING_DELETES_KEY = "enrollmentPendingDeletes";
const PENDING_DELETES_MAX = 500;

type EnrollmentRole = "trainer" | "trainee";

interface PendingDelete {
  userId: string;
  courseId: string;
  tenantId: string;
  rowIds: string[];
  ts: number;
}

interface RemovedPair {
  userId: string;
  courseId: string;
  rowIds: string[];
}

interface CoreOutcome {
  addedRows: any[];
  removedPairs: RemovedPair[];
  added: string[];
  removed: string[];
  skipped: string[];
  errors: string[];
}

/* ============================= HELPERS ============================= */

function getTenantId(): string {
  try {
    const user = JSON.parse(localStorage.getItem("currentUser") || "{}");
    return user?.tenantId || user?.tenant_id || "";
  } catch {
    return "";
  }
}

function sameTenant(row: any, tenantId?: string): boolean {
  if (!tenantId) return true;

  const rowTenant = row?.tenantId || row?.tenant_id;

  // Preserve compatibility with legacy local rows that have no tenant field.
  return !rowTenant || rowTenant === tenantId;
}

function normalizeEnrollment(row: any): any {
  if (!row) return null;

  return {
    ...row,
    id: row.id == null ? "" : String(row.id),
    userId: row.userId || row.user_id || "",
    courseId: row.courseId || row.course_id || "",
    tenantId: row.tenantId || row.tenant_id || "",
    role: row.role === "trainer" ? "trainer" : "trainee",
    status: row.status || "active",
    enrolledAt: row.enrolledAt || row.enrolled_at || row.createdAt || row.created_at || "",
    createdAt: row.createdAt || row.created_at || row.enrolledAt || row.enrolled_at || "",
    deletedAt: row.deletedAt || row.deleted_at || null,
    synced: row.synced === true,
  };
}

function makeId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // Use fallback below.
  }

  return `e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function authHeaders(): Record<string, string> {
  const token = localStorage.getItem("authToken");

  return {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

function roleOf(user: any): EnrollmentRole {
  return user?.role === "trainer" ? "trainer" : "trainee";
}

function uniqueStrings(values: any[]): string[] {
  const result: string[] = [];

  for (const value of values || []) {
    if (typeof value === "string" && value.trim() && !result.includes(value)) {
      result.push(value);
    }
  }

  return result;
}

function getCourseId(course: any): string {
  return String(course?.id || course?.course_id || course?.courseId || "");
}

/* ======================== PENDING REMOVALS ======================== */

function loadPendingDeletes(): PendingDelete[] {
  try {
    const raw = JSON.parse(localStorage.getItem(PENDING_DELETES_KEY) || "[]");

    if (!Array.isArray(raw)) return [];

    return raw.filter(
      (item: any) =>
        item &&
        item.userId &&
        item.courseId
    );
  } catch {
    return [];
  }
}

function savePendingDeletes(list: PendingDelete[]): void {
  try {
    localStorage.setItem(
      PENDING_DELETES_KEY,
      JSON.stringify(list.slice(0, PENDING_DELETES_MAX))
    );
  } catch {
    // A failed localStorage write must not crash assignment operations.
  }
}

function logPendingDelete(
  userId: string,
  courseId: string,
  tenantId: string,
  rowIds: string[]
): void {
  const list = loadPendingDeletes().filter(
    (item) => !(item.userId === userId && item.courseId === courseId)
  );

  list.unshift({
    userId,
    courseId,
    tenantId,
    rowIds,
    ts: Date.now(),
  });

  savePendingDeletes(list);
}

function clearPendingDelete(userId: string, courseId: string): void {
  savePendingDeletes(
    loadPendingDeletes().filter(
      (item) => !(item.userId === userId && item.courseId === courseId)
    )
  );
}

export function getPendingRemovals(): Set<string> {
  return new Set(
    loadPendingDeletes().map((item) => `${item.userId}:${item.courseId}`)
  );
}

/* ============================= READS ============================= */

/**
 * Returns normalized enrollment rows for the current tenant.
 * Handles both camelCase Dexie rows and legacy snake_case rows.
 */
export async function getEnrollments(
  tenantId?: string
): Promise<Enrollment[]> {
  try {
    const tid = tenantId ?? getTenantId();

    const [rawRows, tombstoned] = await Promise.all([
      db.enrollments.toArray() as Promise<any[]>,
      getDeletedIds("enrollment"),
    ]);

    const dead = new Set(tombstoned);
    const pending = getPendingRemovals();

    return rawRows
      .map(normalizeEnrollment)
      .filter((row: any) => {
        if (!row || !row.id || !row.userId || !row.courseId) return false;

        if (row.deletedAt) return false;
        if (dead.has(row.id)) return false;

        const pair = `${row.userId}:${row.courseId}`;

        if (dead.has(pair)) return false;
        if (pending.has(pair)) return false;
        if (!sameTenant(row, tid)) return false;

        return true;
      }) as Enrollment[];
  } catch (error) {
    console.warn("[enrollmentDB] Could not read enrollments:", error);
    return [];
  }
}

export async function getEnrollmentsForUser(
  userId: string,
  tenantId?: string
): Promise<Enrollment[]> {
  if (!userId) return [];

  return (await getEnrollments(tenantId)).filter(
    (row: any) => row.userId === userId
  );
}

export async function getEnrollmentsForCourse(
  courseId: string,
  tenantId?: string
): Promise<Enrollment[]> {
  if (!courseId) return [];

  return (await getEnrollments(tenantId)).filter(
    (row: any) => row.courseId === courseId
  );
}

/**
 * Enrollment rows are the primary source.
 * The user assignment mirror is used only when no enrollment rows exist.
 */
export async function getAssignedCourseIdsForUser(
  userId: string,
  tenantId?: string
): Promise<string[]> {
  const rows = await getEnrollmentsForUser(userId, tenantId);
  const enrollmentIds = uniqueStrings(
    rows.map((row: any) => row.courseId)
  );

  if (enrollmentIds.length > 0) return enrollmentIds;

  try {
    const user: any = await db.users.get(userId);

    // Do not let an empty camelCase array hide a populated snake_case array.
    const camel = Array.isArray(user?.assignedCourses)
      ? user.assignedCourses
      : [];

    const snake = Array.isArray(user?.assigned_courses)
      ? user.assigned_courses
      : [];

    return uniqueStrings(camel.length > 0 ? camel : snake);
  } catch {
    return [];
  }
}

export async function getCourseMemberIds(
  courseId: string,
  tenantId?: string
): Promise<string[]> {
  const rows = await getEnrollmentsForCourse(courseId, tenantId);

  return uniqueStrings(rows.map((row: any) => row.userId));
}

export async function getCourseRoster(
  courseId: string,
  tenantId?: string
): Promise<{ trainers: string[]; trainees: string[] }> {
  const rows = await getEnrollmentsForCourse(courseId, tenantId);

  const trainers: string[] = [];
  const trainees: string[] = [];

  for (const row of rows as any[]) {
    if (!row.userId) continue;

    if (row.role === "trainer") {
      if (!trainers.includes(row.userId)) trainers.push(row.userId);
    } else if (!trainees.includes(row.userId)) {
      trainees.push(row.userId);
    }
  }

  return { trainers, trainees };
}

/* ============================= CLOUD I/O ============================= */

/**
 * Cloud writes go through the authenticated Render API.
 *
 * The frontend MedStat token is not a Supabase Auth access token.
 * Therefore, direct Supabase writes using the frontend anon client are
 * deliberately avoided.
 *
 * Failed requests throw so local rows remain pending and can be retried.
 */
async function pushEnrollmentRows(
  rows: any[],
  tenantId: string
): Promise<void> {
  if (rows.length === 0) return;

  const payload = rows.map((raw) => {
    const row = normalizeEnrollment(raw);

    return {
      id: row.id,
      userId: row.userId,
      courseId: row.courseId,
      role: row.role,
      status: row.status || "active",
      tenant_id: row.tenantId || tenantId,
      enrolled_at: row.enrolledAt || new Date().toISOString(),
      created_at: row.createdAt || new Date().toISOString(),
    };
  });

  const response = await fetch(`${API_BASE_URL}/api/enrollments/sync`, {
    method: "PUT",
    headers: authHeaders(),
    body: JSON.stringify({ enrollments: payload }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Enrollment sync failed (${response.status})${body ? `: ${body}` : ""}`
    );
  }
}

/**
 * Removes all cloud enrollment rows for a user/course pair.
 * The API must confirm the operation before local tombstones are cleared.
 */
async function removeEnrollmentsInCloud(
  userId: string,
  courseId: string,
  tenantId: string
): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/api/enrollments/remove`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ userId, courseId, tenantId }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Enrollment removal failed (${response.status})${body ? `: ${body}` : ""}`
    );
  }
}

async function clearRemovalTombstones(
  userId: string,
  courseId: string,
  rowIds: string[]
): Promise<void> {
  try {
    await unmarkDeleted("enrollment", `${userId}:${courseId}`);
  } catch {
    // No composite tombstone to clear.
  }

  for (const id of rowIds) {
    try {
      await unmarkDeleted("enrollment", id);
    } catch {
      // Continue clearing the remaining IDs.
    }
  }

  clearPendingDelete(userId, courseId);
}

/**
 * Tombstone first, then remove local rows.
 * The composite tombstone prevents cloud pulls from resurrecting the pair.
 */
async function removeEnrollmentRows(
  userId: string,
  courseId: string,
  tenantId: string
): Promise<string[]> {
  let rows: any[] = [];

  try {
    rows = (await db.enrollments.toArray() as any[])
      .map(normalizeEnrollment)
      .filter(
        (row) =>
          row.userId === userId &&
          row.courseId === courseId &&
          sameTenant(row, tenantId)
      );
  } catch {
    rows = [];
  }

  const rowIds = uniqueStrings(rows.map((row) => row.id));

  for (const id of rowIds) {
    try {
      await markDeleted("enrollment", id, tenantId, "pending");
    } catch {
      // Continue; composite tombstone is also recorded below.
    }
  }

  try {
    await markDeleted(
      "enrollment",
      `${userId}:${courseId}`,
      tenantId,
      "pending"
    );
  } catch {
    // Continue with the retry log.
  }

  logPendingDelete(userId, courseId, tenantId, rowIds);

  for (const id of rowIds) {
    try {
      await db.enrollments.delete(id);
    } catch {
      // Tombstones prevent deleted rows from being displayed.
    }
  }

  return rowIds;
}

/* ============================= CORE DIFF ENGINE ============================= */

export interface AssignResult {
  added: string[];
  removed: string[];
  skipped: string[];
  touchedUsers: string[];
  cloudSynced: boolean;
  errors: string[];
}

/**
 * Applies the desired course list for one user.
 * Local changes are committed first; cloud changes are handled separately.
 */
async function applyUserAssignmentsCore(
  userId: string,
  desiredCourseIds: string[],
  role: EnrollmentRole,
  tenantId: string
): Promise<CoreOutcome> {
  const errors: string[] = [];

  const desired = uniqueStrings(desiredCourseIds || []);

  // Validate course IDs when the local course table has been populated.
  let validCourseIds = new Set<string>();

  try {
    const courses = await db.courses.toArray();
    validCourseIds = new Set(
      (courses as any[]).map(getCourseId).filter(Boolean)
    );
  } catch {
    // The course table may not yet exist on a fresh installation.
  }

  const haveCourseData = validCourseIds.size > 0;
  const skipped: string[] = [];

  for (const courseId of desired) {
    const unknown = haveCourseData && !validCourseIds.has(courseId);
    const deleted = await isDeleted("course", courseId);

    if (unknown || deleted) skipped.push(courseId);
  }

  const finalDesired = desired.filter(
    (id) => !skipped.includes(id)
  );

  // Read all rows so legacy snake_case rows are not missed by a userId index.
  let rows: any[] = [];

  try {
    rows = (await db.enrollments.toArray() as any[])
      .map(normalizeEnrollment)
      .filter(
        (row) =>
          row.userId === userId &&
          sameTenant(row, tenantId)
      );
  } catch {
    rows = [];
  }

  const dead = new Set(await getDeletedIds("enrollment"));
  const pending = getPendingRemovals();

  const alive = rows.filter((row) => {
    const pair = `${row.userId}:${row.courseId}`;

    return (
      !dead.has(row.id) &&
      !dead.has(pair) &&
      !pending.has(pair) &&
      !row.deletedAt
    );
  });

  // Deduplicate local rows by course, preferring the correct role.
  const byCourse = new Map<string, any>();

  for (const row of alive) {
    if (!row.courseId) continue;

    const previous = byCourse.get(row.courseId);

    if (!previous) {
      byCourse.set(row.courseId, row);
      continue;
    }

    const rowMatchesRole = row.role === role;
    const previousMatchesRole = previous.role === role;

    if (rowMatchesRole && !previousMatchesRole) {
      byCourse.set(row.courseId, row);
      try {
        await db.enrollments.delete(previous.id);
      } catch {
        // Best-effort local deduplication.
      }
      continue;
    }

    if (!rowMatchesRole && previousMatchesRole) {
      try {
        await db.enrollments.delete(row.id);
      } catch {
        // Best-effort local deduplication.
      }
      continue;
    }

    if (row.synced && !previous.synced) {
      byCourse.set(row.courseId, row);
      try {
        await db.enrollments.delete(previous.id);
      } catch {
        // Best-effort local deduplication.
      }
    } else {
      try {
        await db.enrollments.delete(row.id);
      } catch {
        // Best-effort local deduplication.
      }
    }
  }

  const currentCourseIds = [...byCourse.keys()];
  const toAdd = finalDesired.filter((id) => !byCourse.has(id));
  const toRemove = currentCourseIds.filter(
    (id) => !finalDesired.includes(id)
  );

  const now = new Date().toISOString();
  const addedRows: any[] = [];

  // Heal legacy rows whose role is incorrect.
  for (const [courseId, row] of byCourse) {
    if (row.role !== role) {
      try {
        await db.enrollments.update(row.id, {
          role,
          synced: false,
        } as any);

        const healed = {
          ...row,
          role,
          synced: false,
        };

        byCourse.set(courseId, healed);
        addedRows.push(healed);
      } catch (error: any) {
        errors.push(
          `Could not repair enrollment ${userId}:${courseId}: ${error?.message || error}`
        );
      }
    }
  }

  // Add missing enrollment rows.
  for (const courseId of toAdd) {
    try {
      await unmarkDeleted("enrollment", `${userId}:${courseId}`);
    } catch {
      // No old composite tombstone.
    }

    clearPendingDelete(userId, courseId);

    const row: any = {
      id: makeId(),
      userId,
      courseId,
      role,
      tenantId,
      status: "active",
      enrolledAt: now,
      createdAt: now,
      synced: false,
    };

    try {
      await db.enrollments.put(row);
      addedRows.push(row);
    } catch (error: any) {
      errors.push(
        `Local enrollment add failed for ${userId}:${courseId}: ${error?.message || error}`
      );
    }
  }

  // Remove courses no longer in the desired list.
  const removedPairs: RemovedPair[] = [];

  for (const courseId of toRemove) {
    const rowIds = await removeEnrollmentRows(
      userId,
      courseId,
      tenantId
    );

    removedPairs.push({
      userId,
      courseId,
      rowIds,
    });
  }

  // Keep both user assignment mirror spellings synchronized.
  try {
    const user: any = await db.users.get(userId);

    if (user) {
      const currentCamel = Array.isArray(user.assignedCourses)
        ? user.assignedCourses
        : [];

      const currentSnake = Array.isArray(user.assigned_courses)
        ? user.assigned_courses
        : [];

      const current =
        currentCamel.length > 0 ? currentCamel : currentSnake;

      const normalizedCurrent = uniqueStrings(current);

      const same =
        JSON.stringify([...normalizedCurrent].sort()) ===
        JSON.stringify([...finalDesired].sort());

      if (!same) {
        await db.users.update(userId, {
          assignedCourses: finalDesired,
          assigned_courses: finalDesired,
          synced: false,
        } as any);
      } else if (
        JSON.stringify(currentCamel) !== JSON.stringify(finalDesired) ||
        JSON.stringify(currentSnake) !== JSON.stringify(finalDesired)
      ) {
        // Repair a stale/missing mirror spelling even if the effective list
        // is already correct.
        await db.users.update(userId, {
          assignedCourses: finalDesired,
          assigned_courses: finalDesired,
          synced: false,
        } as any);
      }
    }
  } catch {
    // The enrollment rows remain the primary assignment record.
  }

  return {
    addedRows,
    removedPairs,
    added: toAdd,
    removed: toRemove,
    skipped,
    errors,
  };
}

/**
 * One cloud pass for a batch of changes.
 * Failed additions remain synced:false; failed removals retain tombstones.
 */
async function commitCloud(
  addedRows: any[],
  removedPairs: RemovedPair[],
  tenantId: string
): Promise<{ ok: boolean; errors: string[] }> {
  const errors: string[] = [];
  let ok = true;

  if (addedRows.length > 0) {
    try {
      await pushEnrollmentRows(addedRows, tenantId);

      for (const row of addedRows) {
        try {
          await db.enrollments.update(row.id, {
            synced: true,
          } as any);
        } catch {
          // The cloud write succeeded; a later sync can repair this flag.
        }
      }
    } catch (error: any) {
      ok = false;
      errors.push(
        `Enrollment add sync failed: ${error?.message || error}. Changes remain pending.`
      );
    }
  }

  for (const pair of removedPairs) {
    try {
      await removeEnrollmentsInCloud(
        pair.userId,
        pair.courseId,
        tenantId
      );

      await clearRemovalTombstones(
        pair.userId,
        pair.courseId,
        pair.rowIds
      );
    } catch (error: any) {
      ok = false;
      errors.push(
        `Enrollment removal sync failed for ${pair.userId}:${pair.courseId}: ${error?.message || error}. Removal remains pending.`
      );
    }
  }

  return { ok, errors };
}

/* ============================= PUBLIC WRITES ============================= */

export async function applyUserAssignments(opts: {
  userId: string;
  courseIds: string[];
  role?: EnrollmentRole;
  pushCloud?: boolean;
  tenantId?: string;
}): Promise<AssignResult> {
  if (!opts?.userId) {
    throw new Error("userId is required");
  }

  if (await isDeleted("user", opts.userId)) {
    throw new Error("Cannot assign courses to a deleted user.");
  }

  const tenantId = opts.tenantId || getTenantId();

  let user: any = null;

  try {
    user = await db.users.get(opts.userId);
  } catch {
    // Explicit role can still be used if the local user record is unavailable.
  }

  const role = opts.role || roleOf(user);

  const core = await applyUserAssignmentsCore(
    opts.userId,
    opts.courseIds || [],
    role,
    tenantId
  );

  const cloud =
    opts.pushCloud === false
      ? { ok: true, errors: [] as string[] }
      : await commitCloud(
          core.addedRows,
          core.removedPairs,
          tenantId
        );

  return {
    added: core.added,
    removed: core.removed,
    skipped: core.skipped,
    touchedUsers: [opts.userId],
    cloudSynced: cloud.ok,
    errors: [...core.errors, ...cloud.errors],
  };
}

/**
 * Makes userIds the complete member list for a course.
 * Existing course assignments for those users are preserved.
 */
export async function applyCourseAssignments(opts: {
  courseId: string;
  userIds: string[];
  pushCloud?: boolean;
  tenantId?: string;
}): Promise<AssignResult> {
  if (!opts?.courseId) {
    throw new Error("courseId is required");
  }

  if (await isDeleted("course", opts.courseId)) {
    throw new Error("Cannot assign members to a deleted course.");
  }

  const tenantId = opts.tenantId || getTenantId();

  let users: any[] = [];

  try {
    users = await db.users.toArray();
  } catch {
    // No local users available.
  }

  const userMap = new Map(
    users.map((user: any) => [user.id, user])
  );

  const desired = uniqueStrings(opts.userIds || []);

  const currentMemberIds = await getCourseMemberIds(
    opts.courseId,
    tenantId
  );

  const toRemoveUsers = currentMemberIds.filter(
    (id) => !desired.includes(id)
  );

  const added: string[] = [];
  const removed: string[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];

  const allAddedRows: any[] = [];
  const allRemovedPairs: RemovedPair[] = [];
  const touchedUsers: string[] = [];

  for (const userId of desired) {
    const user: any = userMap.get(userId);

    if (
      !user ||
      user.role === "admin" ||
      (await isDeleted("user", userId))
    ) {
      skipped.push(userId);
      continue;
    }

    const current = await getAssignedCourseIdsForUser(
      userId,
      tenantId
    );

    const merged = uniqueStrings([...current, opts.courseId]);

    // Always run the diff engine. It will create a missing enrollment row
    // even if the user's legacy assignedCourses mirror already contains it.
    const core = await applyUserAssignmentsCore(
      userId,
      merged,
      roleOf(user),
      tenantId
    );

    allAddedRows.push(...core.addedRows);
    allRemovedPairs.push(...core.removedPairs);
    added.push(...core.added);
    removed.push(...core.removed);
    skipped.push(...core.skipped);
    errors.push(...core.errors);

    if (core.addedRows.length > 0 || core.removedPairs.length > 0) {
      touchedUsers.push(userId);
    }
  }

  for (const userId of toRemoveUsers) {
    const user: any = userMap.get(userId);

    if (!user || (await isDeleted("user", userId))) {
      continue;
    }

    const current = await getAssignedCourseIdsForUser(
      userId,
      tenantId
    );

    const next = current.filter(
      (courseId) => courseId !== opts.courseId
    );

    const core = await applyUserAssignmentsCore(
      userId,
      next,
      roleOf(user),
      tenantId
    );

    allAddedRows.push(...core.addedRows);
    allRemovedPairs.push(...core.removedPairs);
    added.push(...core.added);
    removed.push(...core.removed);
    skipped.push(...core.skipped);
    errors.push(...core.errors);

    if (core.addedRows.length > 0 || core.removedPairs.length > 0) {
      touchedUsers.push(userId);
    }
  }

  const cloud =
    opts.pushCloud === false
      ? { ok: true, errors: [] as string[] }
      : await commitCloud(
          allAddedRows,
          allRemovedPairs,
          tenantId
        );

  return {
    added,
    removed,
    skipped,
    touchedUsers: [...new Set(touchedUsers)],
    cloudSynced: cloud.ok,
    errors: [...errors, ...cloud.errors],
  };
}

/**
 * Assigns every requested course to every requested user.
 * Existing assignments are retained.
 */
export async function bulkAssignCourses(opts: {
  userIds: string[];
  courseIds: string[];
  pushCloud?: boolean;
  tenantId?: string;
}): Promise<AssignResult> {
  const tenantId = opts.tenantId || getTenantId();

  let users: any[] = [];

  try {
    users = await db.users.toArray();
  } catch {
    // No local users available.
  }

  const userMap = new Map(
    users.map((user: any) => [user.id, user])
  );

  const added: string[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];

  const allAddedRows: any[] = [];
  const allRemovedPairs: RemovedPair[] = [];
  const touchedUsers: string[] = [];

  const requestedUsers = uniqueStrings(opts.userIds || []);
  const requestedCourses = uniqueStrings(opts.courseIds || []);

  for (const userId of requestedUsers) {
    const user: any = userMap.get(userId);

    if (
      !user ||
      user.role === "admin" ||
      (await isDeleted("user", userId))
    ) {
      skipped.push(userId);
      continue;
    }

    const current = await getAssignedCourseIdsForUser(
      userId,
      tenantId
    );

    const merged = uniqueStrings([
      ...current,
      ...requestedCourses,
    ]);

    if (merged.length === current.length) {
      // Still repair missing enrollment rows for courses in the mirror.
      const existingRows = await getEnrollmentsForUser(
        userId,
        tenantId
      );

      const existingIds = new Set(
        existingRows.map((row: any) => row.courseId)
      );

      const missingEnrollment = merged.some(
        (courseId) => !existingIds.has(courseId)
      );

      if (!missingEnrollment) continue;
    }

    const core = await applyUserAssignmentsCore(
      userId,
      merged,
      roleOf(user),
      tenantId
    );

    allAddedRows.push(...core.addedRows);
    allRemovedPairs.push(...core.removedPairs);
    added.push(...core.added);
    skipped.push(...core.skipped);
    errors.push(...core.errors);

    if (core.addedRows.length > 0 || core.removedPairs.length > 0) {
      touchedUsers.push(userId);
    }
  }

  const cloud =
    opts.pushCloud === false
      ? { ok: true, errors: [] as string[] }
      : await commitCloud(
          allAddedRows,
          allRemovedPairs,
          tenantId
        );

  return {
    added,
    removed: [],
    skipped,
    touchedUsers: [...new Set(touchedUsers)],
    cloudSynced: cloud.ok,
    errors: [...errors, ...cloud.errors],
  };
}

/* ============================= MAINTENANCE ============================= */

/**
 * Retries unsynced additions and pending removals.
 * Called by the main sync engine.
 */
export async function syncPendingEnrollments(
  tenantId?: string
): Promise<void> {
  const tid = tenantId || getTenantId();

  if (!tid || !localStorage.getItem("authToken")) return;

  // 1. Retry unsynced enrollment additions.
  try {
    const rawRows = await db.enrollments.toArray();

    const rows = (rawRows as any[])
      .map(normalizeEnrollment)
      .filter(
        (row) =>
          row.synced === false &&
          sameTenant(row, tid)
      );

    if (rows.length > 0) {
      const dead = new Set(await getDeletedIds("enrollment"));
      const pending = getPendingRemovals();

      const pushable = rows.filter((row) => {
        const pair = `${row.userId}:${row.courseId}`;

        return (
          !dead.has(row.id) &&
          !dead.has(pair) &&
          !pending.has(pair) &&
          !row.deletedAt
        );
      });

      if (pushable.length > 0) {
        try {
          await pushEnrollmentRows(pushable, tid);

          for (const row of pushable) {
            try {
              await db.enrollments.update(row.id, {
                synced: true,
              } as any);
            } catch {
              // Cloud write succeeded; local flag can be repaired later.
            }
          }
        } catch (error) {
          console.warn(
            "[enrollmentDB] Pending enrollment push failed:",
            error
          );
        }
      }
    }
  } catch (error) {
    console.warn(
      "[enrollmentDB] Could not retry pending enrollment additions:",
      error
    );
  }

  // 2. Retry pending cloud removals.
  const pendingDeletes = loadPendingDeletes();
  const remaining: PendingDelete[] = [];

  for (const item of pendingDeletes) {
    try {
      await removeEnrollmentsInCloud(
        item.userId,
        item.courseId,
        item.tenantId || tid
      );

      await clearRemovalTombstones(
        item.userId,
        item.courseId,
        item.rowIds || []
      );
    } catch (error) {
      console.warn(
        "[enrollmentDB] Pending enrollment removal failed:",
        error
      );

      remaining.push(item);
    }
  }

  savePendingDeletes(remaining);
}

/**
 * Removes duplicate local rows for one user/course pair.
 *
 * This function deliberately does not write directly to Supabase.
 * Cloud duplicate cleanup must be performed by the authenticated API.
 */
export async function reconcileUserEnrollments(
  userId: string,
  tenantId?: string
): Promise<void> {
  const tid = tenantId || getTenantId();

  let rows: any[] = [];

  try {
    rows = (await db.enrollments.toArray() as any[])
      .map(normalizeEnrollment)
      .filter(
        (row) =>
          row.userId === userId &&
          row.courseId &&
          sameTenant(row, tid) &&
          !row.deletedAt
      );
  } catch {
    return;
  }

  const groups = new Map<string, any[]>();

  for (const row of rows) {
    const group = groups.get(row.courseId) || [];
    group.push(row);
    groups.set(row.courseId, group);
  }

  for (const [, group] of groups) {
    if (group.length <= 1) continue;

    // Prefer cloud-confirmed rows; oldest row wins as a tiebreaker.
    group.sort(
      (a, b) =>
        (Number(b.synced) - Number(a.synced)) ||
        String(a.createdAt || "").localeCompare(
          String(b.createdAt || "")
        )
    );

    for (const duplicate of group.slice(1)) {
      try {
        await db.enrollments.delete(duplicate.id);
      } catch {
        // Continue with other duplicates.
      }
    }
  }
}

export async function reconcileAllEnrollments(
  tenantId?: string
): Promise<void> {
  try {
    const users = await db.users.toArray();

    for (const user of users as any[]) {
      if (user?.id) {
        await reconcileUserEnrollments(user.id, tenantId);
      }
    }
  } catch (error) {
    console.warn(
      "[enrollmentDB] Could not reconcile all enrollments:",
      error
    );
  }
}

/**
 * Pushes the updated assigned_courses mirror through the authenticated API.
 * The local user record remains saved if the device is offline.
 */
export async function pushUserAssignmentsMirror(
  userId: string
): Promise<boolean> {
  try {
    const user: any = await db.users.get(userId);

    if (!user) return false;

    const camel = Array.isArray(user.assignedCourses)
      ? user.assignedCourses
      : [];

    const snake = Array.isArray(user.assigned_courses)
      ? user.assigned_courses
      : [];

    const assigned = uniqueStrings(
      camel.length > 0 ? camel : snake
    );

    const numberValue = (value: any): number => {
      const parsed = parseFloat(
        String(value ?? "0").replace(/,/g, "")
      );

      return Number.isNaN(parsed) ? 0 : parsed;
    };

    const response = await fetch(
      `${API_BASE_URL}/api/users/update`,
      {
        method: "PUT",
        headers: authHeaders(),
        body: JSON.stringify({
          id: user.id,
          username: user.username,
          phone: user.phone || "",
          email: user.email || "",
          password: user.password || "",
          role: user.role,
          assigned_courses: assigned,
          profile_pic: user.profilePic || user.profile_pic || null,
          tuition: {
            expected: numberValue(user.tuition?.expected),
            paid: numberValue(user.tuition?.paid),
          },
          remuneration: {
            net_salary: numberValue(user.remuneration?.netSalary),
            per_diem: numberValue(user.remuneration?.perDiem),
          },
        }),
      }
    );

    return response.ok;
  } catch {
    return false;
  }
}
