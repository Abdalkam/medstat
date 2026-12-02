
// src/database/scheduleDB.ts

import { db } from "./db";
import type { Schedule } from "../types";

import {
  pushScheduleToSupabase,
  deleteScheduleFromSupabase,
  type SyncResult,
} from "./supabaseCourseSync";

function getTenantId(): string | null {
  try {
    const raw = localStorage.getItem("currentUser");

    if (!raw) return null;

    const user = JSON.parse(raw) as {
      tenantId?: unknown;
      tenant_id?: unknown;
    };

    const tenant = user.tenantId ?? user.tenant_id;

    return typeof tenant === "string" && tenant.trim()
      ? tenant.trim()
      : null;
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : String(error ?? "Unknown error");
}

/**
 * Upload a locally stored schedule.
 *
 * Local data is retained if the cloud operation fails.
 */
export async function syncSchedule(
  schedule: Schedule,
  tenantId?: string,
): Promise<SyncResult> {
  const tenant = tenantId ?? getTenantId();

  if (!tenant) {
    return {
      ok: false,
      error: "No institution ID is available.",
    };
  }

  try {
    const result = await pushScheduleToSupabase(
      schedule,
      tenant,
    );

    if (result.ok && schedule.id) {
      await db.schedules.update(schedule.id, {
        pendingSync: false,
        synced: true,
        syncedAt: new Date().toISOString(),
        tenantId: tenant,
      } as Partial<Schedule>);
    } else if (schedule.id) {
      await db.schedules.update(schedule.id, {
        pendingSync: true,
        synced: false,
      } as Partial<Schedule>);
    }

    return result;
  } catch (error) {
    const message = errorMessage(error);

    console.error(
      "[scheduleDB] Schedule synchronization failed:",
      message,
    );

    if (schedule.id) {
      await db.schedules.update(schedule.id, {
        pendingSync: true,
        synced: false,
      } as Partial<Schedule>);
    }

    return {
      ok: false,
      error: message,
    };
  }
}

/**
 * Create a schedule locally, then attempt cloud synchronization.
 *
 * Local creation succeeds independently of cloud availability.
 */
export async function createSchedule(
  schedule: Schedule,
): Promise<void> {
  if (!schedule.id) {
    throw new Error("Cannot create a schedule without an ID.");
  }

  const tenantId = getTenantId();

  const localSchedule: Schedule = {
    ...schedule,
    tenantId: schedule.tenantId ?? tenantId ?? undefined,
    pendingSync: true,
    synced: false,
  };

  await db.schedules.add(localSchedule);

  const result = await syncSchedule(
    localSchedule,
    tenantId ?? undefined,
  );

  if (!result.ok) {
    console.warn(
      "[scheduleDB] Schedule saved locally; cloud retry pending:",
      result.error,
    );
  }
}

/**
 * Return schedules belonging to a course.
 */
export async function getSchedulesByCourse(
  courseId: string,
): Promise<Schedule[]> {
  const schedules = await db.schedules
    .where("courseId")
    .equals(courseId)
    .toArray();

  return schedules.sort((a, b) => {
    const dateA = String(
      a.startDate ?? a.day ?? "",
    );

    const dateB = String(
      b.startDate ?? b.day ?? "",
    );

    const dateCompare = dateA.localeCompare(dateB);

    if (dateCompare !== 0) return dateCompare;

    return String(a.startTime ?? "").localeCompare(
      String(b.startTime ?? ""),
    );
  });
}

/**
 * Retry schedules that were previously saved locally
 * but were not successfully uploaded.
 *
 * No Dexie index change is needed; this scans the local table.
 */
export async function retryPendingScheduleSync(): Promise<{
  attempted: number;
  succeeded: number;
  failed: number;
}> {
  const tenantId = getTenantId();

  if (!tenantId) {
    return {
      attempted: 0,
      succeeded: 0,
      failed: 0,
    };
  }

  const schedules = await db.schedules
    .filter(
      (schedule: Schedule) =>
        schedule.pendingSync === true ||
        schedule.synced === false,
    )
    .toArray();

  let succeeded = 0;
  let failed = 0;

  for (const schedule of schedules) {
    // Do not upload a record belonging to another institution.
    if (
      schedule.tenantId &&
      schedule.tenantId !== tenantId
    ) {
      continue;
    }

    const result = await syncSchedule(
      schedule,
      tenantId,
    );

    if (result.ok) {
      succeeded++;
    } else {
      failed++;
    }
  }

  return {
    attempted: succeeded + failed,
    succeeded,
    failed,
  };
}

/**
 * Delete a schedule locally and create a durable cloud-delete tombstone.
 *
 * A failed or offline cloud deletion remains pending in Dexie.
 */
export async function deleteSchedule(
  scheduleId: string,
): Promise<void> {
  const tenantId = getTenantId();

  const schedule = await db.schedules.get(scheduleId);

  if (!schedule) return;

  if (!tenantId) {
    throw new Error(
      "Cannot safely delete a schedule without an institution ID.",
    );
  }

  if (
    schedule.tenantId &&
    schedule.tenantId !== tenantId
  ) {
    throw new Error(
      "Cannot delete a schedule belonging to another institution.",
    );
  }

  const now = new Date().toISOString();
  const tombstoneId = `schedule:${scheduleId}`;

  // Record the deletion before removing the local schedule.
  await db.transaction(
    "rw",
    db.schedules,
    db.tombstones,
    async () => {
      await db.tombstones.put({
        id: tombstoneId,
        entityType: "schedule",
        entityId: scheduleId,
        tenantId,
        status: "pending",
        createdAt: now,
        updatedAt: now,
      });

      await db.schedules.delete(scheduleId);
    },
  );

  // Try cloud deletion immediately. The tombstone remains
  // if this fails, allowing a later retry.
  const result = await deleteScheduleFromSupabase(
    scheduleId,
    tenantId,
  );

  await db.tombstones.update(tombstoneId, {
    status: result.ok ? "confirmed" : "failed",
    errorMessage: result.ok ? undefined : result.error,
    updatedAt: new Date().toISOString(),
  });

  if (!result.ok) {
    console.warn(
      "[scheduleDB] Local deletion saved; cloud deletion pending:",
      result.error,
    );
  }
}

/**
 * Retry pending schedule deletions.
 *
 * This function can be called by the application's normal
 * background synchronization process.
 */
export async function retryPendingScheduleDeletes(): Promise<{
  attempted: number;
  succeeded: number;
  failed: number;
}> {
  const tenantId = getTenantId();

  if (!tenantId) {
    return {
      attempted: 0,
      succeeded: 0,
      failed: 0,
    };
  }

  const tombstones = await db.tombstones
    .where("entityType")
    .equals("schedule")
    .filter(
      (item) =>
        item.status === "pending" ||
        item.status === "failed",
    )
    .toArray();

  let succeeded = 0;
  let failed = 0;

  for (const tombstone of tombstones) {
    if (tombstone.tenantId !== tenantId) continue;

    const result = await deleteScheduleFromSupabase(
      tombstone.entityId,
      tenantId,
    );

    await db.tombstones.update(tombstone.id, {
      status: result.ok ? "confirmed" : "failed",
      errorMessage: result.ok ? undefined : result.error,
      updatedAt: new Date().toISOString(),
    });

    if (result.ok) {
      succeeded++;
    } else {
      failed++;
    }
  }

  return {
    attempted: succeeded + failed,
    succeeded,
    failed,
  };
}
