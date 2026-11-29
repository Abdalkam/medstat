// src/database/courseDB.ts — v7.2: OFFLINE-FIRST, TENANT-SCOPED COURSE RETRIEVAL
// v7.2 — cloud I/O moved inline. The browser Supabase client runs as the
// ANON role (MedStat tokens via verify_login, not Supabase Auth), so the
// TO authenticated RLS policies made direct .from() reads return zero rows
// and writes fail with 42501. All course/user/enrollment cloud traffic now
// goes through the SECURITY DEFINER RPCs in anon-cloud-rpc.sql.

import { db } from "./db";
import type { Course } from "../types";
import {
  markDeleted,
  unmarkDeleted,
  isDeleted,
  getDeletedIds,
} from "./deletedIdsTracker";
import { getEnrollmentsForUser } from "./enrollmentDB";

/* ============================= HELPERS ============================= */

function getTenantId(): string {
  try {
    const user: any = JSON.parse(
      localStorage.getItem("currentUser") || "{}"
    );
    return user?.tenantId || user?.tenant_id || "";
  } catch {
    return "";
  }
}

function courseTenantMatches(course: any, tenantId: string): boolean {
  if (!tenantId) return true;

  const courseTenant = course?.tenantId || course?.tenant_id;
  return !courseTenant || courseTenant === tenantId;
}

function enrollmentIsActive(enrollment: any): boolean {
  const status = String(enrollment?.status || "active").toLowerCase();

  return (
    status === "active" &&
    !enrollment?.deleted_at &&
    !enrollment?.deletedAt
  );
}

function getCourseIdentifiers(course: any): string[] {
  return [
    course?.id,
    course?.course_id,
    course?.courseId,
  ].filter(
    (value): value is string =>
      typeof value === "string" && value.length > 0
  );
}

async function resolveCourse(
  courseId: string,
  tenantId: string
): Promise<Course | undefined> {
  if (!courseId) return undefined;

  let course: any;

  try {
    course = await db.courses.get(courseId);
  } catch {
    course = undefined;
  }

  if (!course) {
    try {
      const all = await db.courses.toArray();

      course = all.find((item: any) =>
        getCourseIdentifiers(item).includes(courseId)
      );
    } catch {
      return undefined;
    }
  }

  if (!course || !courseTenantMatches(course, tenantId)) {
    return undefined;
  }

  const primaryId = course.id || course.course_id || course.courseId;

  if (primaryId && await isDeleted("course", primaryId)) {
    return undefined;
  }

  if (courseId !== primaryId && await isDeleted("course", courseId)) {
    return undefined;
  }

  return course as Course;
}

async function getCoursesForRole(
  userId: string,
  role: "trainer" | "trainee",
  tenantId?: string
): Promise<Course[]> {
  if (!userId) return [];

  const tid = tenantId ?? getTenantId();

  try {
    const enrollments = await getEnrollmentsForUser(userId, tid);

    const matchingEnrollments = enrollments.filter((enrollment: any) =>
      enrollment.role === role &&
      enrollmentIsActive(enrollment) &&
      !!enrollment.courseId
    );

    const results: Course[] = [];
    const seen = new Set<string>();

    for (const enrollment of matchingEnrollments) {
      const courseId = String(enrollment.courseId);

      if (seen.has(courseId)) continue;
      seen.add(courseId);

      const course = await resolveCourse(courseId, tid);

      if (course) results.push(course);
    }

    return results;
  } catch (error) {
    console.warn(
      `[courseDB] Failed to retrieve ${role} courses:`,
      error
    );
    return [];
  }
}

/* ============================= CLOUD RPC I/O ============================= */

// v7.2 — WHY THIS SECTION EXISTS
// The app authenticates with its own MedStat tokens (verify_login RPC plus a
// synthetic "session-<id>" string in localStorage — see userDB.setSession),
// so the browser Supabase client runs as the ANON role. The TO authenticated,
// tenant-scoped RLS policies on public.courses / public.users /
// public.enrollments are invisible to anon: direct .from() reads return ZERO
// rows and direct writes fail with 42501. That is why courses were not seen
// on any device with an empty local store, and why pushes never landed.
// All cloud traffic below goes through the SECURITY DEFINER RPCs in
// anon-cloud-rpc.sql (fetch_courses / upsert_course / delete_course /
// fetch_tenant_users / fetch_enrollments / soft_delete_user) — the same
// pattern the app already uses for verify_login and resolve_tenant: the
// tenant is an explicit, validated parameter.

async function getSupabaseClient(): Promise<any | null> {
  try {
    const module: any = await import("../auth/supabase");
    return module?.supabase?.rpc ? module.supabase : null;
  } catch {
    return null;
  }
}

function resolveTenantId(tenantId?: string): string {
  if (tenantId && String(tenantId).trim()) {
    return String(tenantId).trim();
  }

  try {
    const user: any = JSON.parse(localStorage.getItem("currentUser") || "{}");
    const fromUser = String(user?.tenantId || user?.tenant_id || "").trim();
    if (fromUser) return fromUser;
  } catch {
    // Malformed localStorage — try the active tenant key below.
  }

  try {
    return String(localStorage.getItem("activeTenantId") || "").trim();
  } catch {
    return "";
  }
}

function cloudString(value: any): string {
  return value == null ? "" : String(value);
}

/** Cloud course rows mapped from the doc-store shape (columns + data jsonb)
 *  to the flat Course objects the app uses. Returns null on failure so the
 *  caller keeps its local view — the merge is additive, never destructive. */
export async function fetchCoursesFromSupabase(
  tenantId?: string
): Promise<any[] | null> {
  const tid = resolveTenantId(tenantId);
  if (!tid) return null;

  const supabase = await getSupabaseClient();
  if (!supabase) return null;

  try {
    const { data, error } = await supabase.rpc("fetch_courses", {
      p_tenant_id: tid,
    });

    if (error) {
      console.warn("[courseDB] fetch_courses failed:", error.message);
      return null;
    }

    const rows = Array.isArray(data) ? data : [];

    return rows
      .map((row: any): any | null => {
        const id = cloudString(row?.id);
        if (!id) return null;

        const payload =
          row?.data && typeof row.data === "object" ? row.data : {};

        return {
          ...payload,
          id,
          tenantId: cloudString(row.tenant_id),
          courseId: cloudString(row.course_id) || undefined,
          assignmentId: cloudString(row.assignment_id) || undefined,
          updatedAt: row.updated_at ?? undefined,
          synced: true,
        };
      })
      .filter((course: any | null): course is any => course !== null);
  } catch (e: any) {
    console.warn("[courseDB] fetch_courses threw:", e?.message || e);
    return null;
  }
}

/** Upsert one course via RPC. `name` is a GENERATED column (from
 *  data->>'name') — it must never be sent as a column; it travels inside
 *  the data jsonb doc. Throws on failure so pushCourseRow keeps the row
 *  synced:false for the retry loop (same contract as before). */
async function pushCourseToSupabase(
  course: any,
  tenantId?: string
): Promise<void> {
  const tid = resolveTenantId(tenantId);
  if (!tid) throw new Error("Cannot push a course without a tenant id.");

  const id = cloudString(course?.id);
  if (!id) throw new Error("Cannot push a course without an id.");

  const supabase = await getSupabaseClient();
  if (!supabase) throw new Error("Supabase client unavailable.");

  const dataFields: any = { ...course };
  delete dataFields.id;
  delete dataFields.tenantId;
  delete dataFields.tenant_id;
  delete dataFields.courseId;
  delete dataFields.course_id;
  delete dataFields.assignmentId;
  delete dataFields.assignment_id;
  delete dataFields.synced;
  delete dataFields.updatedAt;

  const { data, error } = await supabase.rpc("upsert_course", {
    p_payload: {
      id,
      course_id: cloudString(course.courseId ?? course.course_id) || null,
      assignment_id:
        cloudString(course.assignmentId ?? course.assignment_id) || null,
      data: dataFields ?? {},
    },
    p_tenant_id: tid,
  });

  if (error) {
    throw new Error(error.message || "Course cloud push failed.");
  }

  if (data && data.ok !== true) {
    throw new Error("Course cloud push failed (unexpected RPC response).");
  }
}

/** Delete the cloud course row. Zero matched rows throws with
 *  "matched no rows" so deleteCourse's existing handling treats it as
 *  never-synced. */
async function deleteCourseFromSupabase(
  id: string,
  tenantId?: string
): Promise<void> {
  const tid = resolveTenantId(tenantId);
  if (!tid) throw new Error("Cannot delete a course without a tenant id.");

  const courseId = cloudString(id);
  if (!courseId) throw new Error("Cannot delete a course without an id.");

  const supabase = await getSupabaseClient();
  if (!supabase) throw new Error("Supabase client unavailable.");

  const { data, error } = await supabase.rpc("delete_course", {
    p_course_id: courseId,
    p_tenant_id: tid,
  });

  if (error) {
    throw new Error(error.message || "Course cloud delete failed.");
  }

  if (Number(data?.deleted ?? 0) === 0) {
    throw new Error(
      `Course cloud delete matched no rows for id ${courseId} (tenant ${tid}).`
    );
  }
}

/** Active users of one tenant (password stripped server-side). Rows keep
 *  snake_case columns — mapUserFromSupabase normalizes them, as before.
 *  Returns null on failure so the caller keeps its local list. */
export async function fetchTenantUsers(
  tenantId?: string
): Promise<any[] | null> {
  const tid = resolveTenantId(tenantId);
  if (!tid) return null;

  const supabase = await getSupabaseClient();
  if (!supabase) return null;

  try {
    const { data, error } = await supabase.rpc("fetch_tenant_users", {
      p_tenant_id: tid,
    });

    if (error) {
      console.warn("[courseDB] fetch_tenant_users failed:", error.message);
      return null;
    }

    const rows = Array.isArray(data) ? data : [];
    return rows.filter((u: any) => !!u?.id);
  } catch (e: any) {
    console.warn("[courseDB] fetch_tenant_users threw:", e?.message || e);
    return null;
  }
}

/** Pull the tenant's enrollment rows and merge them into Dexie. The app had
 *  NO enrollment pull anywhere (enrollmentDB only pushes via the Render
 *  API), so a fresh device never saw assigned courses even when the cloud
 *  rows existed. Never throws; returns the number of merged rows.
 *  Merge rules mirror enrollmentDB: tombstoned ids and user:course pairs are
 *  never resurrected, queued pending removals stay removed, and local
 *  synced:false rows (pending edits) win. */
export async function pullEnrollmentsFromCloud(
  tenantId?: string
): Promise<number> {
  const tid = resolveTenantId(tenantId);
  if (!tid) return 0;

  const supabase = await getSupabaseClient();
  if (!supabase) return 0;

  let rows: any[] = [];

  try {
    const { data, error } = await supabase.rpc("fetch_enrollments", {
      p_tenant_id: tid,
    });

    if (error) {
      console.warn("[courseDB] fetch_enrollments failed:", error.message);
      return 0;
    }

    rows = Array.isArray(data) ? data : [];
  } catch (e: any) {
    console.warn("[courseDB] fetch_enrollments threw:", e?.message || e);
    return 0;
  }

  let dead = new Set<string>();

  try {
    dead = new Set(await getDeletedIds("enrollment"));
  } catch {
    // Tracker unavailable — skip tombstone filtering.
  }

  // Pending cloud removals queued in this browser (the same localStorage
  // queue enrollmentDB writes) must not be resurrected by this pull.
  let pendingPairs = new Set<string>();

  try {
    const raw = JSON.parse(
      localStorage.getItem("enrollmentPendingDeletes") || "[]"
    );

    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item?.userId && item?.courseId) {
          pendingPairs.add(`${String(item.userId)}:${String(item.courseId)}`);
        }
      }
    }
  } catch {
    // Queue unavailable — pull without pending-removal filtering.
  }

  let localRows: any[] = [];

  try {
    localRows = (await (db as any).enrollments.toArray()) || [];
  } catch {
    // Fresh install — every cloud row is new.
  }

  const localById = new Map<string, any>();

  for (const row of localRows) {
    if (row?.id) localById.set(String(row.id), row);
  }

  let merged = 0;

  for (const raw of rows) {
    const id = cloudString(raw?.id);
    const userId = cloudString(raw?.user_id ?? raw?.userId);
    const courseId = cloudString(raw?.course_id ?? raw?.courseId);

    if (!id || !userId || !courseId) continue;

    const pair = `${userId}:${courseId}`;

    if (dead.has(id) || dead.has(pair)) continue;
    if (pendingPairs.has(pair)) continue;

    const existing = localById.get(id);
    if (existing && existing.synced === false) continue; // pending edit wins

    const row = {
      id,
      userId,
      courseId,
      role: raw?.role === "trainer" ? "trainer" : "trainee",
      tenantId: cloudString(raw?.tenant_id ?? raw?.tenantId) || tid,
      status: raw?.status || "active",
      enrolledAt: cloudString(
        raw?.enrolled_at ?? raw?.enrolledAt ?? raw?.created_at ?? raw?.createdAt
      ),
      createdAt: cloudString(raw?.created_at ?? raw?.createdAt),
      synced: true,
    };

    try {
      await (db as any).enrollments.put(row);
      merged++;
    } catch {
      // Keep merging the remaining rows.
    }
  }

  return merged;
}

/* ============================= COURSE READS ============================= */

export async function getCourses(): Promise<Course[]> {
  return db.courses.toArray();
}

export async function getCourseById(
  id: string
): Promise<Course | undefined> {
  return db.courses.get(id);
}

export async function getCoursesByTenant(
  tenantId?: string
): Promise<Course[]> {
  const tid = tenantId ?? getTenantId();
  const all = await db.courses.toArray();

  if (!tid) return all;

  return all.filter((course: any) =>
    courseTenantMatches(course, tid)
  ) as Course[];
}

/* ============================= CLOUD PUSH ============================= */

async function pushCourseRow(
  course: Course,
  tenantId: string
): Promise<void> {
  const courseId = course.id;

  if (!courseId) {
    throw new Error("Cannot sync a course without an ID.");
  }

  try {
    await db.courses.update(courseId, {
      synced: false,
    } as any);
  } catch {
    // The row may have been deleted during the operation.
  }

  try {
    await pushCourseToSupabase(course, tenantId);

    await db.courses.update(courseId, {
      synced: true,
    } as any);
  } catch (error) {
    console.warn(
      `[courseDB] Course ${courseId} push failed; retained for retry:`,
      error
    );
  }
}

export async function retryPendingCoursePushes(): Promise<void> {
  const tenantId = getTenantId();

  if (!tenantId) return;

  if (
    typeof navigator !== "undefined" &&
    navigator.onLine === false
  ) {
    return;
  }

  let pending: Course[] = [];

  try {
    pending = (await db.courses.toArray()).filter(
      (course: any) =>
        course?.synced === false &&
        courseTenantMatches(course, tenantId)
    );
  } catch {
    return;
  }

  for (const course of pending) {
    if (!course.id) continue;
    if (await isDeleted("course", course.id)) continue;

    await pushCourseRow(course, tenantId);
  }
}

/* ============================= COURSE WRITES ============================= */

export async function addCourse(course: Course): Promise<string> {
  if (!course.id) {
    const cryptoApi: any =
      typeof crypto !== "undefined" ? crypto : null;

    course.id =
      cryptoApi?.randomUUID?.() ||
      "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(
        /[xy]/g,
        (c) => {
          const r = Math.random() * 16 | 0;
          const v = c === "x" ? r : (r & 0x3) | 0x8;
          return v.toString(16);
        }
      );
  }

  const courseId = course.id;

  if (!courseId) {
    throw new Error("Unable to generate a valid course ID.");
  }

  if (await isDeleted("course", courseId)) {
    await unmarkDeleted("course", courseId);
  }

  const tenantId = getTenantId();
  const c: any = course;

  if (tenantId) {
    c.tenantId = c.tenantId || c.tenant_id || tenantId;
  }

  c.synced = false;

  if (!course.createdAt) {
    course.createdAt = new Date().toISOString();
  }

  const existing = await db.courses.get(courseId);

  if (existing) {
    const merged = {
      ...existing,
      ...course,
      id: courseId,
      synced: false,
    } as Course;

    await db.courses.put(merged);

    if (tenantId) {
      await pushCourseRow(merged, tenantId);
    }

    return courseId;
  }

  await db.courses.add(course);

  if (tenantId) {
    await pushCourseRow(course, tenantId);
  }

  return courseId;
}

export async function updateCourse(course: Course): Promise<void> {
  const courseId = course.id;

  if (!courseId) {
    throw new Error("Cannot update a course without an ID.");
  }

  if (!course.createdAt) {
    course.createdAt = new Date().toISOString();
  }

  const tenantId = getTenantId();

  const updated: any = {
    ...course,
    synced: false,
  };

  if (tenantId) {
    updated.tenantId =
      updated.tenantId || updated.tenant_id || tenantId;
  }

  await db.courses.put(updated);

  if (tenantId) {
    await pushCourseRow(updated as Course, tenantId);
  }
}

/* ============================= COURSE DELETE ============================= */

export async function deleteCourse(id: string): Promise<void> {
  const tenantId = getTenantId();

  const local: any = await db.courses.get(id).catch(() => null);
  const everSynced = !local || local.synced !== false;

  await markDeleted("course", id, tenantId, "pending");

  // Remove local materials.
  try {
    await db.materials.where("courseId").equals(id).delete();
  } catch {}

  // Remove assignments and related records.
  try {
    const assignments = await db.assignments
      .where("courseId")
      .equals(id)
      .toArray();

    for (const assignment of assignments) {
      const assignmentId = assignment.id;

      if (typeof assignmentId !== "string" || !assignmentId) {
        continue;
      }

      await db.assignmentFields
        .where("assignmentId")
        .equals(assignmentId)
        .delete();

      await db.assignmentSubmissions
        .where("assignmentId")
        .equals(assignmentId)
        .delete();
    }

    await db.assignments.where("courseId").equals(id).delete();
  } catch {}

  try {
    await db.enrollments.where("courseId").equals(id).delete();
  } catch {}

  try {
    await db.schedules.where("courseId").equals(id).delete();
  } catch {}

  try {
    await db.chatMessages.where("courseId").equals(id).delete();
  } catch {}

  try {
    await db.liveSessions.where("courseId").equals(id).delete();
  } catch {}

  try {
    await db.livePresentations.where("courseId").equals(id).delete();
  } catch {}

  await db.courses.delete(id);

  if (!tenantId || !everSynced) {
    await unmarkDeleted("course", id);
    return;
  }

  if (
    typeof navigator !== "undefined" &&
    navigator.onLine === false
  ) {
    await markDeleted(
      "course",
      id,
      tenantId,
      "failed",
      "Offline — cloud delete queued for retry"
    );
    return;
  }

  try {
    await deleteCourseFromSupabase(id, tenantId);
    await unmarkDeleted("course", id);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unknown error";

    if (
      local?.synced !== true &&
      /matched no row/i.test(message)
    ) {
      await unmarkDeleted("course", id);
      return;
    }

    await markDeleted(
      "course",
      id,
      tenantId,
      "failed",
      message
    );

    throw new Error(
      `Course deleted locally but cloud delete failed: ${message}`
    );
  }
}

/* ============================= ROLE-SPECIFIC RETRIEVAL ============================= */

export async function getTrainerCourses(
  trainerId: string
): Promise<Course[]> {
  return getCoursesForRole(trainerId, "trainer");
}

export async function getTraineeCourses(
  traineeId: string
): Promise<Course[]> {
  return getCoursesForRole(traineeId, "trainee");
}
