// src/database/supabaseUserSync.ts
// User write-path for the anon (MedStat token) Supabase client.
//
// WHY THIS FILE EXISTS
//   The browser Supabase client runs as the anon role, so a direct
//     supabase.from("users").upsert(row)
//   is blocked by RLS ("permission denied for table users"), and the
//   legacy Render route POST /api/sync/push-users no longer exists (404).
//   Both paths are replaced here by SECURITY DEFINER RPCs (see the
//   companion file download/anon-cloud-rpc-users.sql) that run as the
//   table owner, are tenant-scoped, and never return the password --
//   mirroring the existing fetch_tenant_users read RPC that already
//   returns 200 for anon.
//
// INTERFACE (unchanged from the previous version -- drop-in replacement)
//   export async function pushUserRowToSupabase(row, tenantId): Promise<void>
//   export async function deleteUserRowFromSupabase(userId, tenantId): Promise<void>
//   Both throw on any error so the caller (UserManagement.tsx and the
//   background sync queue in database/sync.ts) can surface / retry.
//
// NOTE: review this against your current database/supabaseUserSync.ts
//   before swapping in. The two exported names and signatures match what
//   UserManagement.tsx already imports; merge any extra behaviour you had
//   (logging, retry hints, etc.) on top of this RPC-based implementation.

import { supabase } from "../auth/supabase";

/** First present value from a row by any of the given keys. */
function pick(row: Record<string, any>, ...keys: string[]): unknown {
  for (const k of keys) {
    if (row[k] !== undefined && row[k] !== null) return row[k];
  }
  return undefined;
}

/** Coerce a value to a JSON array (empty array when missing/not array). */
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Build the jsonb payload the RPC expects: snake_case columns, with the
 * camelCase `assignedDepartments` column preserved exactly as the table
 * stores it. Local-only fields (synced, syncedAt, noteUserPushed flags)
 * are stripped -- they never belong in the cloud row.
 */
function toUserPayload(row: Record<string, any>): Record<string, unknown> {
  return {
    id: pick(row, "id"),
    username: pick(row, "username"),
    email: pick(row, "email"),
    phone: pick(row, "phone"),
    // Already bcrypt-hashed by UserManagement.tsx before it reaches us.
    password: pick(row, "password"),
    role: pick(row, "role"),
    profile_pic: pick(row, "profile_pic", "profilePic"),
    assigned_courses: asArray(pick(row, "assigned_courses", "assignedCourses")),
    assignedDepartments: asArray(pick(row, "assignedDepartments", "assigned_departments")),
    tuition: pick(row, "tuition"),
    remuneration: pick(row, "remuneration"),
    created_at: pick(row, "created_at", "createdAt"),
    updated_at: pick(row, "updated_at", "updatedAt"),
  };
}

/**
 * Upsert a user row through the SECURITY DEFINER RPC.
 * Throws on any error so the caller (and the sync queue) can retry.
 */
export async function pushUserRowToSupabase(
  row: Record<string, any>,
  tenantId: string
): Promise<void> {
  if (!tenantId) throw new Error("tenant_id is required to sync a user");
  const id = pick(row, "id");
  if (!id) throw new Error("user id is required to sync a user");

  const { error } = await supabase.rpc("upsert_tenant_user", {
    p_row: toUserPayload(row),
    p_tenant_id: tenantId,
  });

  if (error) {
    throw new Error(`upsert_tenant_user failed: ${error.message}`);
  }
}

/**
 * Delete a user row through the SECURITY DEFINER RPC.
 * Tenant-scoped: only a row in the caller's tenant is touched.
 */
export async function deleteUserRowFromSupabase(
  userId: string,
  tenantId: string
): Promise<void> {
  if (!tenantId) throw new Error("tenant_id is required to delete a user");
  if (!userId) throw new Error("user id is required to delete a user");

  const { error } = await supabase.rpc("delete_tenant_user", {
    p_user_id: userId,
    p_tenant_id: tenantId,
  });

  if (error) {
    throw new Error(`delete_tenant_user failed: ${error.message}`);
  }
}
