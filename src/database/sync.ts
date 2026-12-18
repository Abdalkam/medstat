// src/database/sync.ts — v12.3: ALWAYS-DRAINING OFFLINE-FIRST ENGINE
// Fixes:
// 1. Assignments use JSONB `data` — not flat columns.
// 2. No deleted_at filter on assignments (column does not exist).
// 3. Pending local assignment edits are never overwritten by cloud pulls.
// 4. Assignment tombstones continue to prevent deleted records returning.
// 5. Existing users, courses, enrollments, SMS, retry and status logic retained.
// 6. v12.2: the users retry queue pushes through the upsert_tenant_user RPC —
//    the old direct .from("users").upsert() fallback is RLS-blocked for the
//    anon (MedStat token) client, so pending users never left the device.
// 7. v12.3: the users PULL goes through fetch_tenant_users too. The old
//    sbFetch("users", …) was the last direct anon GET on public.users —
//    RLS blocks it (the recurring 401 spam), and its `is: { deleted_at }`
//    option was never applied by applyCommonFilters, so the request was
//    unfiltered as well.

import { useEffect, useState } from "react";
import { db } from "./db";
import { supabase, sbFetch } from "../auth/supabase";
import {
  purgeDeletedFromDexie,
  retryFailedCloudDeletes,
  getTombstoneStats,
  getDeletedIds,
} from "./deletedIdsTracker";
import {
  getPendingRemovals,
  syncPendingEnrollments,
} from "./enrollmentDB";
// v12.2 — the users retry queue routes through the tenant-scoped
// SECURITY DEFINER RPC (same path UserManagement's pushToCloud uses).
import { pushUserRowToSupabase } from "./supabaseUserSync";
// v12.1 — fetchCoursesFromSupabase / retryPendingCoursePushes were imports
// from ./supabaseCourseSync and ./courseDB. Both talked to public.courses
// directly, which RLS blocks for the ANON client (MedStat tokens, not
// Supabase Auth). They are now local, RPC-based functions (section 3.5
// below) with the same names and contracts, so every call site is
// unchanged. The RPCs live in download/anon-cloud-rpc-users.sql.

let periodicPullInterval: ReturnType<typeof setInterval> | null = null;
let flushInFlight: Promise<void> | null = null;
let listenersBound = false;
let authFlushTimer: ReturnType<typeof setTimeout> | null = null;

function isOnline(): boolean {
  return typeof navigator === "undefined" ? true : navigator.onLine !== false;
}

const API_BASE_URL = import.meta.env.PROD
  ? "https://medstat-3rxl.onrender.com"
  : "";

const OFFLINE_LOGIN_TOKEN = "offline-mode-pending-sync";

// ==========================================
// 1. LOCAL AUTH HELPERS
// ==========================================

// A truthy authToken is NOT proof of a usable session: the offline login
// stores the OFFLINE_LOGIN_TOKEN placeholder, and an older build may have
// left a non-JWT marker (a UUID, a "session-…" string) or an expired JWT
// in localStorage. Every one of those is a guaranteed 401 against the
// Express API — the guards below treat them all as "no live session"
// instead of firing doomed requests.
function decodeJwtPayload(
  token: string
): Record<string, any> | null {
  try {
    const parts = token.split(".");

    if (parts.length !== 3) return null;

    let b64 = parts[1]
      .replace(/-/g, "+")
      .replace(/_/g, "/");

    b64 += "=".repeat((4 - (b64.length % 4)) % 4);

    const bytes = Uint8Array.from(atob(b64), (c) =>
      c.charCodeAt(0)
    );

    return JSON.parse(
      new TextDecoder().decode(bytes)
    );
  } catch {
    return null;
  }
}

function isLiveJwt(token: unknown): token is string {
  if (
    typeof token !== "string" ||
    !token ||
    token === OFFLINE_LOGIN_TOKEN
  ) {
    return false;
  }

  const payload = decodeJwtPayload(token);

  if (!payload) return false;

  return (
    typeof payload.exp === "number" &&
    payload.exp * 1000 > Date.now()
  );
}

function getLiveAuthToken(): string | null {
  try {
    const token = localStorage.getItem("authToken");

    return isLiveJwt(token) ? token : null;
  } catch {
    return null;
  }
}

function hasValidAuth(): boolean {
  return (
    isLiveJwt(localStorage.getItem("authToken")) &&
    !!localStorage.getItem("currentUser")
  );
}

function getAuthHeaders(): Record<string, string> {
  const token = getLiveAuthToken();

  return {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

async function apiFetch(path: string) {
  if (!hasValidAuth()) {
    throw new Error("No auth token available");
  }

  const res = await fetch(`${API_BASE_URL}${path}`, {
    headers: getAuthHeaders(),
  });

  if (!res.ok) {
    throw new Error(`API fetch failed: ${res.status}`);
  }

  return res.json();
}

export function hardRedirectToLogin() {
  stopPeriodicPull();

  localStorage.removeItem("authToken");
  localStorage.removeItem("currentUser");
  localStorage.removeItem("activeTenantId");

  window.dispatchEvent(new Event("authStateChanged"));
}

// ==========================================
// 2. REALTIME SYNC — POLLING MODE
// ==========================================

export function enableSyncHooks() {
  console.log("Sync hooks enabled (Polling mode).");
}

// ==========================================
// 3. PER-QUEUE BACKOFF
// ==========================================

const BACKOFF_BASE_MS = 60000;
const BACKOFF_MAX_MS = 600000;

const queueBackoff: Record<
  string,
  { failures: number; nextAt: number }
> = {};

function queueDue(queue: string, bypass: boolean): boolean {
  if (bypass) return true;

  const state = queueBackoff[queue];

  return !state || Date.now() >= state.nextAt;
}

function markQueueSuccess(queue: string): void {
  delete queueBackoff[queue];
}

function markQueueFailure(
  queue: string,
  msg: string,
  silent = false
): void {
  const failures = (queueBackoff[queue]?.failures || 0) + 1;

  const delay = Math.min(
    BACKOFF_BASE_MS * Math.pow(2, failures - 1),
    BACKOFF_MAX_MS
  );

  queueBackoff[queue] = {
    failures,
    nextAt: Date.now() + delay,
  };

  if (!silent) {
    console.warn(
      `[sync] ${queue} failed (${failures}x) — backing off ${
        Math.round(delay / 1000)
      }s: ${msg}`
    );
  }
}

function resetAllBackoff(): void {
  for (const key of Object.keys(queueBackoff)) {
    delete queueBackoff[key];
  }
}

// ==========================================
// 3.5 COURSE RPC BRIDGE (v12.1)
// Local replacements for the courseDB / supabaseCourseSync functions: the
// direct .from("courses") reads/writes those used are blocked by RLS for
// the ANON client. The SECURITY DEFINER RPCs in
// download/anon-cloud-rpc-users.sql run as the table owner instead — the
// same fix that already worked for users (fetch_tenant_users).
// ==========================================

/** Envelope / local-only keys — never part of the cloud `data` document
 *  (the courses table stores the whole course inside `data` jsonb; `name`
 *  is a GENERATED column and must never be written directly). */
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

/** Flat local course row -> doc-model payload {id, course_id, data, ...}. */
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

/** Pull all tenant courses via the fetch_tenant_courses RPC, mapped back to
 *  the local Course shape the merge puts into Dexie. Returns null on
 *  failure (never throws) — same contract the supabaseCourseSync version
 *  had, so the call site in section 6 is unchanged. */
async function fetchCoursesFromSupabase(
  tenantId: string
): Promise<any[] | null> {
  if (!tenantId) return null;

  const { data, error } = await supabase.rpc("fetch_tenant_courses", {
    p_tenant_id: tenantId,
  });

  if (error) {
    console.warn("[sync] fetch_tenant_courses RPC failed:", error.message);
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

/** Push every synced:false course via the upsert_tenant_course RPC, then
 *  mark it synced. Throws on the first failure so the flush records it and
 *  backs off — same contract the courseDB version had. */
async function retryPendingCoursePushes(): Promise<void> {
  // Loosely typed on purpose: on the shared Course type `id` is optional and
  // the tenant / sync envelope fields are not declared, so a typed row trips
  // the compiler here (TS2345 on update()'s key, TS2339 on the envelope
  // reads). The id guard below keeps the Dexie key a real string at runtime.
  const pending: any[] = (await db.courses.toArray()).filter(
    (c: any) => c && c.synced === false
  );

  if (pending.length === 0) return;

  for (const row of pending) {
    // An id-less row can neither be pushed nor keyed in Dexie — local
    // writes always set one, so this is purely defensive.
    if (!row?.id) continue;

    const tenantId: string =
      row?.tenantId || row?.tenant_id || currentTenantId();

    if (!tenantId) {
      throw new Error(
        `course ${row?.id || "(no id)"} has no tenant_id — cannot push`
      );
    }

    const { error } = await supabase.rpc("upsert_tenant_course", {
      p_row: toCourseCloudPayload(row),
      p_tenant_id: tenantId,
    });

    if (error) {
      throw new Error(`upsert_tenant_course: ${error.message}`);
    }

    // Pre-typed patch (not a fresh literal): Course does not declare the
    // sync envelope fields, so an object literal written directly in the
    // call would trip excess-property checking against update()'s
    // Partial<Course> changes.
    const patch: any = { synced: true, syncedAt: new Date().toISOString() };
    await db.courses.update(row.id, patch);
  }
}

// ==========================================
// 4. THE FLUSH — ONE PATH FOR EVERY QUEUE
// ==========================================

async function doFlush(
  tenantId: string,
  bypassBackoff: boolean
): Promise<void> {
  if (!isOnline()) return;

  notifySyncStart();

  let hadError = false;
  let errMsg = "";

  // 1. Retry pending course pushes.
  if (queueDue("courses", bypassBackoff)) {
    try {
      await retryPendingCoursePushes();
      markQueueSuccess("courses");
    } catch (e) {
      hadError = true;

      if (!errMsg) {
        errMsg = `Course push: ${errMsgOf(e)}`;
      }

      markQueueFailure("courses", errMsgOf(e));
    }
  }

  // 2. Retry failed cloud deletes.
  if (queueDue("deletes", bypassBackoff)) {
    try {
      await retryFailedCloudDeletes();
      markQueueSuccess("deletes");
    } catch (e) {
      hadError = true;

      if (!errMsg) {
        errMsg = `Cloud deletes: ${errMsgOf(e)}`;
      }

      markQueueFailure("deletes", errMsgOf(e));
    }
  }

  // 3. Push pending users.
  try {
    const usersOk = await syncUp(bypassBackoff);

    if (!usersOk) {
      hadError = true;

      if (!errMsg) {
        errMsg = "User sync failed — will retry";
      }
    }
  } catch (e) {
    hadError = true;

    if (!errMsg) {
      errMsg = `User sync: ${errMsgOf(e)}`;
    }
  }

  // 4. Pull cloud data into Dexie.
  try {
    await pullAllTenantData(tenantId);
  } catch (e) {
    hadError = true;

    if (!errMsg) {
      errMsg = `Pull: ${errMsgOf(e)}`;
    }
  }

  notifySyncEnd(!hadError, errMsg);

  void refreshPendingCounts();
}

/** Concurrent triggers share one in-flight sync operation. */
function runFlush(
  tenantId: string,
  bypassBackoff: boolean
): Promise<void> {
  if (flushInFlight) return flushInFlight;

  flushInFlight = (async () => {
    try {
      await doFlush(tenantId, bypassBackoff);
    } finally {
      flushInFlight = null;
    }
  })();

  return flushInFlight;
}

/** Drain pending work on manual sync, reconnect, refocus or re-login. */
export function syncNow(tenantId?: string): Promise<void> {
  let tid = tenantId;

  if (!tid) {
    try {
      tid = JSON.parse(
        localStorage.getItem("currentUser") || "{}"
      )?.tenantId;
    } catch {
      tid = undefined;
    }
  }

  if (!tid || !hasValidAuth()) {
    void refreshPendingCounts();
    return Promise.resolve();
  }

  return runFlush(tid, true);
}

function errMsgOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ==========================================
// 5. TRIGGERS
// ==========================================

function currentTenantId(): string {
  try {
    return JSON.parse(
      localStorage.getItem("currentUser") || "{}"
    )?.tenantId || "";
  } catch {
    return "";
  }
}

function triggerFlush(bypassBackoff: boolean): void {
  if (!hasValidAuth()) return;

  const tenantId = currentTenantId();

  if (tenantId) {
    void runFlush(tenantId, bypassBackoff);
  }
}

export function startPeriodicPull(ms: number = 60000) {
  if (periodicPullInterval) {
    clearInterval(periodicPullInterval);
  }

  periodicPullInterval = setInterval(() => {
    if (!hasValidAuth()) return;
    if (!isOnline()) return;

    if (!getLiveAuthToken()) return;

    const tenantId = currentTenantId();

    if (tenantId) {
      void runFlush(tenantId, false);
    }
  }, ms);

  bindFlushListeners();
}

function bindFlushListeners(): void {
  if (listenersBound || typeof window === "undefined") return;

  listenersBound = true;

  window.addEventListener("online", () => {
    triggerFlush(true);
  });

  const refocus = () => {
    if (
      typeof document !== "undefined" &&
      document.visibilityState !== "visible"
    ) {
      return;
    }

    if (!isOnline()) return;

    triggerFlush(true);
  };

  document.addEventListener("visibilitychange", refocus);
  window.addEventListener("focus", refocus);

  window.addEventListener("authStateChanged", () => {
    resetAllBackoff();

    if (authFlushTimer) {
      clearTimeout(authFlushTimer);
    }

    authFlushTimer = setTimeout(() => {
      triggerFlush(true);
    }, 1500);
  });
}

export function stopPeriodicPull() {
  if (periodicPullInterval) {
    clearInterval(periodicPullInterval);
    periodicPullInterval = null;
  }
}

// ==========================================
// 6. PULL ALL TENANT DATA
// ==========================================

export async function pullAllTenantData(tenantId: string) {
  if (!tenantId || !isOnline()) return;

  if (!getLiveAuthToken()) return;

  try {
    const deletedUserIds = new Set(
      await getDeletedIds("user")
    );

    const deletedCourseIds = new Set(
      await getDeletedIds("course")
    );

    const deletedEnrollmentIds = new Set(
      await getDeletedIds("enrollment")
    );

    const deletedAssignmentIds = new Set(
      await getDeletedIds("assignment")
    );

    // --------------------------------------
    // PULL USERS
    // --------------------------------------

    try {
      // v12.3 — pull users through the fetch_tenant_users SECURITY DEFINER
      // RPC (install: download/anon-cloud-rpc-users.sql). The old
      // sbFetch("users", …) was the last direct anon GET on public.users —
      // RLS blocks it, which is the recurring 401 spam. The old
      // `is: { deleted_at: null }` option never reached the URL either:
      // applyCommonFilters implements `notDeleted`, not `is`, so the
      // request was unfiltered as well. The RPC filters deleted rows
      // server-side and omits the password column — the loop below already
      // keeps the locally stored password for offline sign-in.
      const { data: users, error: usersError } = await supabase.rpc(
        "fetch_tenant_users",
        { p_tenant_id: tenantId }
      );

      if (usersError) {
        throw new Error(usersError.message);
      }

      if (users) {
        for (const u of users) {
          if (deletedUserIds.has(u.id)) continue;
          if (u.deleted_at) continue;

          const local: any = await db.users.get(u.id);

          // Pending local changes always win.
          if (local && local.synced === false) continue;

          const mapped = mapUser(u);

          // Cloud rows no longer ship the password column (column-level
          // SELECT grant on the users table). Keep the locally stored one —
          // offline sign-in reads it from Dexie.
          if (local && local.password && !u.password) {
            mapped.password = local.password;
          }

          await db.users.put(mapped);
        }
      }
    } catch (e) {
      console.warn(
        "Pull users from Supabase failed:",
        errMsgOf(e)
      );
    }

    // --------------------------------------
    // PULL COURSES
    // --------------------------------------

    try {
      const courses = await fetchCoursesFromSupabase(tenantId);

      if (courses) {
        for (const course of courses) {
          if (!course.id) continue;
          if (deletedCourseIds.has(course.id)) continue;

          const local: any = await db.courses.get(course.id);

          if (local && local.synced === false) continue;

          await db.courses.put(course);
        }
      }
    } catch (e) {
      console.warn(
        "Pull courses from Supabase failed:",
        errMsgOf(e)
      );
    }

    // --------------------------------------
    // PULL ENROLLMENTS
    // --------------------------------------

    try {
      const { data: enrollments } = await sbFetch("enrollments", {
        select: "*",
        tenant_id: `eq.${tenantId}`,
        is: {
          column: "deleted_at",
          value: null,
        },
      });

      if (enrollments) {
        let pendingPairs: Set<string> | null = null;

        try {
          pendingPairs = getPendingRemovals();
        } catch {
          // Row-id tombstones still guard against reinsertion.
        }

        for (const e of enrollments) {
          if (deletedEnrollmentIds.has(e.id)) continue;
          if (e.deleted_at) continue;

          const userId = e.user_id || e.userId || "";
          const courseId = e.course_id || e.courseId || "";

          if (!userId || !courseId) continue;

          if (
            deletedEnrollmentIds.has(`${userId}:${courseId}`)
          ) {
            continue;
          }

          if (
            pendingPairs &&
            pendingPairs.has(`${userId}:${courseId}`)
          ) {
            continue;
          }

          const cloudRole =
            e.role === "trainer" || e.role === "trainee"
              ? e.role
              : "";

          const mapped = mapEnrollment(e);

          const existing: any = await db.enrollments
            .where({
              userId: mapped.userId,
              courseId: mapped.courseId,
            })
            .first();

          if (!existing) {
            if (!cloudRole) {
              try {
                const user: any = await db.users.get(
                  mapped.userId
                );

                if (
                  user &&
                  (user.role === "trainer" ||
                    user.role === "trainee")
                ) {
                  mapped.role = user.role;
                }
              } catch {
                // Keep mapped default.
              }
            }

            await db.enrollments.put(mapped);
          } else if (existing.id === mapped.id) {
            const patch: any = {};

            if (existing.synced === false) {
              if (!existing.role && cloudRole) {
                patch.role = cloudRole;
              }

              if (
                !existing.tenantId &&
                !existing.tenant_id &&
                mapped.tenantId
              ) {
                patch.tenantId = mapped.tenantId;
              }
            } else {
              if (
                cloudRole &&
                existing.role !== cloudRole
              ) {
                patch.role = cloudRole;
              }

              if (
                !existing.tenantId &&
                !existing.tenant_id &&
                mapped.tenantId
              ) {
                patch.tenantId = mapped.tenantId;
              }
            }

            if (Object.keys(patch).length > 0) {
              await db.enrollments.update(
                existing.id,
                patch
              );
            }
          }
        }
      }
    } catch (e) {
      console.warn(
        "Pull enrollments from Supabase failed:",
        errMsgOf(e)
      );
    }

    // --------------------------------------
    // PULL ASSIGNMENTS — JSONB DOCUMENT MODEL
    // --------------------------------------
    //
    // Confirmed schema:
    // id, tenant_id, course_id, assignment_id, data, updated_at
    //
    // Do not query deleted_at, title, description, created_at,
    // status, passmark or content as database columns.
    //
    // Assignment content lives inside `data`.

    try {
      const { data: assignments, error } = await sbFetch(
        "assignments",
        {
          select:
            "id,tenant_id,course_id,assignment_id,data,updated_at",
          tenant_id: `eq.${tenantId}`,
        }
      );

      if (error) {
        throw error;
      }

      if (assignments) {
        for (const row of assignments) {
          if (!row?.id) continue;

          if (deletedAssignmentIds.has(row.id)) {
            continue;
          }

          const local: any = await db.assignments.get(row.id);

          // Do not overwrite a locally edited assignment.
          if (local && local.synced === false) {
            continue;
          }

          await db.assignments.put(
            mapAssignment(row)
          );
        }
      }
    } catch (e) {
      console.warn(
        "Pull assignments from Supabase failed:",
        errMsgOf(e)
      );
    }

    // --------------------------------------
    // PULL SMS LOGS
    // --------------------------------------

    if (queueDue("sms-pull", false)) {
      try {
        const { data: smsLogs } = await sbFetch("sms_logs", {
          select: "*",
          tenant_id: `eq.${tenantId}`,
          order: {
            column: "sent_at",
            ascending: false,
          },
          limit: "1000",
        });

        markQueueSuccess("sms-pull");

        if (smsLogs) {
          for (const log of smsLogs) {
            if (log.deleted_at) continue;

            await db.smsLogs.put(
              mapSmsLog(log)
            );
          }
        }
      } catch (e) {
        const wasAlreadyFailing = !!queueBackoff["sms-pull"];

        markQueueFailure(
          "sms-pull",
          errMsgOf(e),
          true
        );

        if (!wasAlreadyFailing) {
          console.warn(
            "Pull SMS logs failed (non-critical — retries continue silently every few minutes):",
            errMsgOf(e)
          );
        }
      }
    }

    // Remove any tombstoned items that may have reappeared.
    await purgeDeletedFromDexie();

    // Retry pending enrollment pushes and cloud removals.
    try {
      await syncPendingEnrollments(tenantId);
    } catch {
      // Retry on next sync cycle.
    }
  } catch (error) {
    if (
      !(error instanceof Error && error.message === "401")
    ) {
      console.error(
        "Pull tenant data failed:",
        error
      );
    }
  }
}

// ==========================================
// 7. PULL SETTINGS
// ==========================================

export async function pullSettings() {
  const user = JSON.parse(
    localStorage.getItem("currentUser") || "{}"
  );

  const tenantId = user?.tenantId;

  if (!tenantId) return null;

  if (!getLiveAuthToken()) return null;

  try {
    return await apiFetch(
      `/api/settings/get?tenant_id=${tenantId}`
    );
  } catch (error) {
    if (
      !(
        error instanceof Error &&
        error.message === "API fetch failed: 401"
      )
    ) {
      console.error(
        "Failed to pull settings:",
        error
      );
    }

    return null;
  }
}

// ==========================================
// 8. MANUAL SYNC DOWN
// ==========================================

export async function syncDown() {
  const user = JSON.parse(
    localStorage.getItem("currentUser") || "{}"
  );

  if (user?.tenantId) {
    await pullAllTenantData(user.tenantId);
  }
}

// ==========================================
// 9. PUSH LOCAL USERS TO CLOUD
// ==========================================

function isOfflineLoginSession(): boolean {
  // Any stored token that is not a live JWT — the offline placeholder,
  // a stale marker from an older build, or an expired JWT — means this
  // session cannot talk to the Express API, so pushes must not fire.
  const token = localStorage.getItem("authToken");

  return !!token && !isLiveJwt(token);
}

async function pushUsersViaExpress(
  chunk: any[]
): Promise<boolean> {
  const res = await fetch(
    `${API_BASE_URL}/api/sync/push-users`,
    {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify({
        users: chunk,
      }),
    }
  );

  if (!res.ok) {
    let body = "";

    try {
      body = (await res.text()).slice(0, 300);
    } catch {
      // Ignore response read failure.
    }

    console.warn(
      `[sync] push-users failed: ${res.status}${
        body ? ` — ${body}` : ""
      }`
    );

    return false;
  }

  try {
    const data: any = await res.json();

    if (
      data &&
      Array.isArray(data.failed) &&
      data.failed.length > 0
    ) {
      console.warn(
        `[sync] push-users reported ${data.failed.length} rejected row(s)`
      );

      return false;
    }
  } catch {
    // Non-JSON success response.
  }

  return true;
}

function toNum(value: any): number {
  const number = parseFloat(
    String(value ?? 0).replace(/,/g, "")
  );

  return Number.isNaN(number) ? 0 : number;
}

async function pushUsersViaSupabase(
  chunk: any[]
): Promise<boolean> {
  // v12.2 — the previous body did a direct .from("users").upsert(), which
  // RLS blocks for the anon (MedStat token) client, so this fallback NEVER
  // succeeded and pending users stayed local-only forever. Every row now
  // goes through the tenant-scoped SECURITY DEFINER RPC — the same path
  // UserManagement's pushToCloud uses. Rows that succeed are marked synced
  // here so one bad row cannot keep the whole chunk re-pushing.
  let allOk = true;

  for (const user of chunk) {
    const tenantId: string =
      user?.tenantId || user?.tenant_id || currentTenantId();

    if (!tenantId) {
      allOk = false;
      continue;
    }

    try {
      await pushUserRowToSupabase(user, tenantId);

      try {
        await db.users.update(user.id, {
          synced: true,
        } as any);
      } catch {
        // Local flag update failed — the cloud row exists; retried later.
      }
    } catch (error: any) {
      console.warn(
        "[sync] user RPC push failed:",
        error?.message ?? error
      );
      allOk = false;
    }
  }

  return allOk;
}

export async function syncUp(
  bypassBackoff = false
): Promise<boolean> {
  if (!hasValidAuth()) return true;

  if (isOfflineLoginSession()) return true;

  if (!queueDue("users", bypassBackoff)) {
    return true;
  }

  try {
    const localUsers = await db.users.toArray();

    let usersToSync: any[] = localUsers.filter(
      (user: any) => user.synced === false
    );

    if (usersToSync.length === 0) {
      markQueueSuccess("users");
      return true;
    }

    const deletedUserIds = new Set(
      await getDeletedIds("user")
    );

    usersToSync = usersToSync.filter(
      (user) => !deletedUserIds.has(user.id)
    );

    if (usersToSync.length === 0) {
      markQueueSuccess("users");
      return true;
    }

    console.info(
      `[sync] Pushing ${usersToSync.length} pending user(s)…`
    );

    const CHUNK = 25;
    const failedRows: any[] = [];

    for (
      let i = 0;
      i < usersToSync.length;
      i += CHUNK
    ) {
      const chunk = usersToSync.slice(
        i,
        i + CHUNK
      );

      let ok = false;

      try {
        ok = await pushUsersViaExpress(chunk);
      } catch {
        // Try Supabase fallback.
      }

      if (!ok) {
        try {
          ok = await pushUsersViaSupabase(chunk);
        } catch {
          // Leave rows pending.
        }
      }

      if (ok) {
        for (const user of chunk) {
          try {
            await db.users.update(
              user.id,
              { synced: true } as any
            );
          } catch {
            // Ignore individual local update failure.
          }
        }
      } else {
        failedRows.push(...chunk);
      }
    }

    if (failedRows.length === 0) {
      markQueueSuccess("users");

      console.info("[sync] User push complete.");

      return true;
    }

    markQueueFailure(
      "users",
      `${failedRows.length} user(s) not accepted`
    );

    return false;
  } catch (error) {
    markQueueFailure(
      "users",
      errMsgOf(error)
    );

    return false;
  }
}

// ==========================================
// 10. MAPPER HELPERS
// ==========================================

/** Normalise a tuition JSONB (cloud or local) to { expected, paid } numbers. */
function shapeTuition(tuition: any) {
  const t = tuition || {};
  return {
    expected: toNum(t.expected),
    paid: toNum(t.paid),
  };
}

/** Normalise a remuneration JSONB to the LOCAL camelCase shape
 *  { perDiem, netSalary }, tolerant of snake_case cloud rows. */
function shapeRemunerationLocal(remuneration: any) {
  const r = remuneration || {};
  return {
    perDiem: toNum(r.perDiem ?? r.per_diem),
    netSalary: toNum(r.netSalary ?? r.net_salary),
  };
}

function mapTuitionLocal(tuition: any) {
  return shapeTuition(tuition);
}

function mapRemunerationLocal(
  remuneration: any
) {
  return shapeRemunerationLocal(remuneration);
}

function mapUser(u: any) {
  const courses =
    u.assigned_courses ||
    u.assignedCourses ||
    [];

  const departments =
    u.assignedDepartments ||
    u.assigned_departments ||
    [];

  return {
    id: u.id,
    username: u.username,
    email: u.email || "",
    phone: u.phone || "",
    password: u.password || "",
    role: u.role || "trainee",
    profilePic:
      u.profile_pic || u.profilePic || "",
    assigned_courses: courses,
    assignedCourses: courses,
    assignedDepartments: departments,
    tuition: mapTuitionLocal(u.tuition),
    remuneration: mapRemunerationLocal(
      u.remuneration
    ),
    tenantId: u.tenant_id || u.tenantId,
    createdAt:
      u.created_at ||
      u.createdAt ||
      new Date().toISOString(),
    synced: true,
  };
}

function mapEnrollment(e: any) {
  return {
    id: e.id,
    userId: e.user_id || e.userId || "",
    courseId: e.course_id || e.courseId || "",
    role: e.role || "trainee",
    tenantId: e.tenant_id || e.tenantId,
    enrolledAt:
      e.enrolled_at ||
      e.enrolledAt ||
      new Date().toISOString(),
    createdAt:
      e.created_at ||
      e.createdAt ||
      new Date().toISOString(),
    synced: true,
  };
}

/**
 * Supabase assignment row → local Dexie Assignment.
 *
 * The assignment's actual fields are stored in JSONB `data`.
 * The relational columns supply identity and tenant/course context.
 *
 * Flat-column fallbacks are retained for compatibility with older
 * records, but the current query does not request those columns.
 */
function mapAssignment(row: any) {
  const data =
    row?.data &&
    typeof row.data === "object" &&
    !Array.isArray(row.data)
      ? row.data
      : {};

  return {
    ...data,

    id: row.id,

    tenantId:
      row.tenant_id ||
      data.tenantId ||
      data.tenant_id ||
      "",

    courseId:
      row.course_id ||
      data.courseId ||
      data.course_id ||
      "",

    trainerId:
      data.trainerId ||
      data.trainer_id ||
      row.trainer_id ||
      "",

    title:
      data.title ??
      row.title ??
      "",

    description:
      data.description ??
      row.description ??
      "",

    dueDate:
      data.dueDate ||
      data.due_date ||
      row.due_date ||
      "",

    createdAt:
      data.createdAt ||
      data.created_at ||
      row.created_at ||
      row.updated_at ||
      new Date().toISOString(),

    status:
      data.status ??
      row.status ??
      "",

    passmark:
      data.passmark ??
      row.passmark ??
      0,

    content:
      data.content ??
      row.content ??
      null,

    synced: true,
  };
}

function mapSmsLog(log: any) {
  return {
    id: log.id,
    tenant_id:
      log.tenant_id ||
      log.tenantId ||
      "",
    phone: log.phone || "",
    message: log.message || "",
    status: log.status || "Unknown",
    sent_by:
      log.sent_by ||
      log.sentBy ||
      "",
    sentAt: log.sent_at
      ? new Date(log.sent_at).toISOString()
      : new Date().toISOString(),
  };
}

// ==========================================
// 11. LIVE SYNC-STATUS STORE + REACT HOOK
// ==========================================

export type SyncPhase =
  | "idle"
  | "syncing"
  | "error";

export interface SyncSnapshot {
  online: boolean;
  offlineLogin: boolean;
  phase: SyncPhase;
  pendingUsers: number;
  pendingCourses: number;
  pendingEnrollments: number;
  pendingDeletes: number;
  lastSyncAt: number;
  lastError: string;
}

const syncListeners = new Set<() => void>();

let syncSnapshot: SyncSnapshot = {
  online:
    typeof navigator === "undefined"
      ? true
      : navigator.onLine !== false,
  offlineLogin: false,
  phase: "idle",
  pendingUsers: 0,
  pendingCourses: 0,
  pendingEnrollments: 0,
  pendingDeletes: 0,
  lastSyncAt: 0,
  lastError: "",
};

function publishSyncSnapshot(
  next: SyncSnapshot
): void {
  syncSnapshot = next;

  for (const callback of syncListeners) {
    try {
      callback();
    } catch {
      // Subscriber errors must not break the store.
    }
  }
}

function patchSyncSnapshot(
  patch: Partial<SyncSnapshot>
): void {
  publishSyncSnapshot({
    ...syncSnapshot,
    ...patch,
  });
}

export function notifySyncStart(): void {
  patchSyncSnapshot({
    phase: "syncing",
  });
}

export function notifySyncEnd(
  ok: boolean,
  errMsg?: string
): void {
  patchSyncSnapshot(
    ok
      ? {
          phase: "idle",
          lastError: "",
          lastSyncAt: Date.now(),
        }
      : {
          phase: "error",
          lastError: errMsg || "Sync failed",
        }
  );
}

async function countUnsynced(
  table: "users" | "courses" | "enrollments"
): Promise<number> {
  try {
    return await (db as any)[table]
      .filter(
        (row: any) => row?.synced === false
      )
      .count();
  } catch {
    return 0;
  }
}

export async function refreshPendingCounts(): Promise<void> {
  const [
    pendingUsers,
    pendingCourses,
    pendingEnrollments,
  ] = await Promise.all([
    countUnsynced("users"),
    countUnsynced("courses"),
    countUnsynced("enrollments"),
  ]);

  let failedDeletes = 0;

  try {
    const tombstones = await getTombstoneStats();

    failedDeletes =
      tombstones.failed +
      tombstones.pending;
  } catch {
    // Ignore counter failure.
  }

  let pendingRemovalPairs = 0;

  try {
    pendingRemovalPairs =
      getPendingRemovals().size;
  } catch {
    // Ignore counter failure.
  }

  let online = syncSnapshot.online;

  try {
    online = navigator.onLine !== false;
  } catch {
    // Keep previous value.
  }

  let offlineLogin = false;

  try {
    const token = localStorage.getItem("authToken");

    offlineLogin = !!token && !isLiveJwt(token);
  } catch {
    // Ignore.
  }

  publishSyncSnapshot({
    ...syncSnapshot,
    online,
    offlineLogin,
    pendingUsers,
    pendingCourses,
    pendingEnrollments,
    pendingDeletes:
      failedDeletes + pendingRemovalPairs,
  });
}

export function totalPending(
  snapshot: SyncSnapshot
): number {
  return (
    snapshot.pendingUsers +
    snapshot.pendingCourses +
    snapshot.pendingEnrollments +
    snapshot.pendingDeletes
  );
}

export function getSyncSnapshot(): SyncSnapshot {
  return syncSnapshot;
}

export function subscribeSyncStatus(
  callback: () => void
): () => void {
  syncListeners.add(callback);

  if (syncListeners.size === 1) {
    startSyncWatch();
  }

  return () => {
    syncListeners.delete(callback);

    if (syncListeners.size === 0) {
      stopSyncWatch();
    }
  };
}

// ==========================================
// BACKGROUND STATUS WATCH
// ==========================================

const SYNC_WATCH_MS = 20000;

let syncWatchTimer: ReturnType<typeof setInterval> | null =
  null;

let syncWatchBound = false;

function onSyncWatchOnline(): void {
  patchSyncSnapshot({
    online: true,
  });

  void refreshPendingCounts();
}

function onSyncWatchOffline(): void {
  patchSyncSnapshot({
    online: false,
  });
}

function onSyncWatchAuth(): void {
  void refreshPendingCounts();
}

function onSyncWatchVisible(): void {
  if (
    typeof document === "undefined" ||
    document.visibilityState === "visible"
  ) {
    void refreshPendingCounts();
  }
}

function startSyncWatch(): void {
  if (syncWatchTimer) {
    clearInterval(syncWatchTimer);
  }

  syncWatchTimer = setInterval(
    () => void refreshPendingCounts(),
    SYNC_WATCH_MS
  );

  if (
    !syncWatchBound &&
    typeof window !== "undefined"
  ) {
    syncWatchBound = true;

    window.addEventListener(
      "online",
      onSyncWatchOnline
    );

    window.addEventListener(
      "offline",
      onSyncWatchOffline
    );

    window.addEventListener(
      "authStateChanged",
      onSyncWatchAuth
    );

    window.addEventListener(
      "storage",
      onSyncWatchAuth
    );

    document.addEventListener(
      "visibilitychange",
      onSyncWatchVisible
    );
  }

  void refreshPendingCounts();
}

function stopSyncWatch(): void {
  if (syncWatchTimer) {
    clearInterval(syncWatchTimer);
    syncWatchTimer = null;
  }
}

/** React binding for the live sync-status store. */
export function useSyncStatus(): SyncSnapshot {
  const [snapshot, setSnapshot] =
    useState<SyncSnapshot>(getSyncSnapshot);

  useEffect(() => {
    setSnapshot(getSyncSnapshot());

    return subscribeSyncStatus(() => {
      setSnapshot(getSyncSnapshot());
    });
  }, []);

  return snapshot;
}
