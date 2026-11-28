
// src/database/courseDB.ts — v7.1: OFFLINE-FIRST, TENANT-SCOPED COURSE RETRIEVAL

import { db } from "./db";
import type { Course } from "../types";
import {
  pushCourseToSupabase,
  deleteCourseFromSupabase,
} from "./supabaseCourseSync";
import {
  markDeleted,
  unmarkDeleted,
  isDeleted,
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
