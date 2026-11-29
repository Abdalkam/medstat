// src/database/userDB.ts — v6: 

import { db } from "./db";
import type { User } from "../types";
import { compareSync, genSaltSync, hashSync } from "bcryptjs";
import {
  deleteUserRowFromSupabase,
  pushUserRowToSupabase,
} from "./supabaseUserSync";
import {
  getDeletedIds,
  markDeleted,
  unmarkDeleted,
  isDeleted,
} from "./deletedIdsTracker";

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export interface MedStatUser {
  id: string;
  username: string;
  phone: string | null;
  email: string | null;
  role: string;
  tenant_id: string;
  tenantId?: string;
  assigned_courses?: string[];
  assignedCourses?: string[];
  profile_pic?: string | null;
  profilePic?: string | null;
  created_at?: string;
  createdAt?: string;
  tuition?: { expected: number; paid: number };
  remuneration?: { net_salary: number; per_diem: number };
  password?: string;
  synced?: boolean;
  authToken?: string;
  token?: string;
}

export interface LoginInput {
  username: string;
  password: string;
  phone?: string;
  tenantId?: string;
  business_name?: string;
  businessName?: string;
}

/** Extended login input used by the login screen: `business` is whatever the
 *  user typed in the "Business (name or phone)" field — resolved here. */
export interface LoginWithIdentifierInput extends LoginInput {
  /** Raw business identifier: tenant UUID, institution phone, or name. */
  business?: string;
}

export interface NewUserInput {
  id?: string;
  username: string;
  password?: string;
  phone?: string;
  email?: string;
  role?: string;
  assigned_courses?: string[];
  profile_pic?: string | null;
  tuition?: { expected: number; paid: number };
  remuneration?: { net_salary: number; per_diem: number };
  businessName?: string;
  business_name?: string;
  /** Unused since registration moved to authApi.registerTenant. Kept for
   *  callers that may still pass it; it is ignored here. */
  tempToken?: string;
}

/* -------------------------------------------------------------------------- */
/* Session helpers                                                            */
/* -------------------------------------------------------------------------- */

export function getToken(): string | null {
  try {
    const currentUser = JSON.parse(
      localStorage.getItem("currentUser") || "null",
    );

    return (
      localStorage.getItem("authToken") ||
      localStorage.getItem("token") ||
      currentUser?.authToken ||
      currentUser?.token ||
      null
    );
  } catch {
    return null;
  }
}

export function setSession(
  authToken: string,
  user: MedStatUser,
): MedStatUser {
  const sessionUser = {
    ...user,
    authToken,
    token: authToken,
  };

  try {
    localStorage.setItem("authToken", authToken);
    localStorage.setItem("token", authToken);
    localStorage.setItem("currentUser", JSON.stringify(sessionUser));
    const tenantId = user.tenantId || user.tenant_id || "";
    if (tenantId) localStorage.setItem("activeTenantId", tenantId);
  } catch {
    // Session persistence may be unavailable in private browsing.
  }

  return sessionUser;
}

export function clearSession(): void {
  try {
    localStorage.removeItem("authToken");
    localStorage.removeItem("token");
    localStorage.removeItem("currentUser");
  } catch {
    // Ignore unavailable storage.
  }
}

/* -------------------------------------------------------------------------- */
/* Supabase access (dynamic import — keeps env-missing crashes isolated)       */
/* -------------------------------------------------------------------------- */

async function getSupabase(): Promise<any | null> {
  try {
    const module: any = await import("../auth/supabase");
    return module?.supabase?.from ? module.supabase : null;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Local database and utility helpers                                         */
/* -------------------------------------------------------------------------- */

async function dexieUsers(): Promise<any[]> {
  try {
    return (await (db as any).users.toArray()) || [];
  } catch {
    return [];
  }
}

function makeId(): string {
  try {
    if (typeof crypto !== "undefined" && crypto.randomUUID) {
      return crypto.randomUUID();
    }
  } catch {
    // Use the fallback below.
  }

  return `u-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

function sameText(a: unknown, b: unknown): boolean {
  const first = String(a ?? "").trim();
  const second = String(b ?? "").trim();

  return (
    first !== "" &&
    second !== "" &&
    first.toLowerCase() === second.toLowerCase()
  );
}

/** "0722 123 456" / "+254-722-123-456" → phone-like digits; else null. */
function asPhone(identifier: string): string | null {
  const compact = String(identifier || "").replace(/[\s\-().]/g, "");
  return /^\+?\d{7,15}$/.test(compact) ? compact : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeUser(row: any): MedStatUser {
  const courses = Array.isArray(row?.assigned_courses)
    ? row.assigned_courses
    : Array.isArray(row?.assignedCourses)
      ? row.assignedCourses
      : undefined;

  const profilePic = row?.profile_pic ?? row?.profilePic ?? null;
  const createdAt = row?.created_at ?? row?.createdAt ?? undefined;
  const tenantId = String(row?.tenant_id ?? row?.tenantId ?? "");

  const user: MedStatUser = {
    id: String(row?.id ?? row?.user_id ?? makeId()),
    username: String(row?.username ?? ""),
    phone: row?.phone ?? null,
    email: row?.email ?? null,
    role: String(row?.role ?? "admin"),
    tenant_id: tenantId,
    tenantId: tenantId || undefined,
    assigned_courses: courses,
    assignedCourses: courses,
    profile_pic: profilePic,
    profilePic,
    created_at: createdAt,
    createdAt,
  };

  if (row?.password != null) user.password = row.password;
  if (row?.synced != null) user.synced = row.synced;
  if (row?.tuition != null) user.tuition = row.tuition;
  if (row?.remuneration != null) user.remuneration = row.remuneration;

  return user;
}

/** A row matches a tenant when we either don't care or the row carries the
 *  same tenant in camelCase (local writes) or snake_case (Supabase mirror). */
function tenantMatches(row: any, tenantId?: string): boolean {
  if (!tenantId) return true;
  return row?.tenant_id === tenantId || row?.tenantId === tenantId;
}

/* -------------------------------------------------------------------------- */
/* Tenant resolution (business identifier → tenant_id)                        */
/* -------------------------------------------------------------------------- */

/**
 * Resolves whatever the user typed into the "Business" field to a tenant id.
 * Accepts a tenant UUID directly, an institution phone number, or a business
 * name (case-insensitive; exact match preferred, contains-match accepted).
 * Returns "" when nothing matches — the caller then tries an unscoped login.
 */
export async function resolveTenantIdentifier(
  identifier: string,
): Promise<string> {
  const raw = String(identifier || "").trim();
  if (!raw) return "";

  const supabase = await getSupabase();
  if (!supabase) return "";

  // A UUID IS the tenant id — no lookup needed.
  if (UUID_RE.test(raw)) return raw;

  // v3: Use the Supabase SECURITY DEFINER function resolve_tenant().
  // This bypasses RLS (so it works even if the anon-read policy on
  // tenants hasn't been applied yet) and resolves by name, phone, or UUID
  // in one call. Falls back to direct anon reads below if the function
  // doesn't exist (e.g. supabase_auth.sql not applied yet).
  try {
    const { data, error } = await supabase.rpc("resolve_tenant", {
      p_identifier: raw,
    });
    if (!error && data) return String(data);
  } catch {
    /* function doesn't exist yet — fall through to direct reads */
  }

  // Fallback: direct anon reads on public.tenants (needs the RLS policy
  // from rls_policies.sql / supabase_auth.sql).
  const phone = asPhone(raw);
  if (phone) {
    try {
      const { data } = await supabase
        .from("tenants")
        .select("id")
        .eq("phone", phone)
        .limit(1);
      if (data?.[0]?.id) return String(data[0].id);
    } catch {
      // Fall through to the name lookup.
    }
  }

  try {
    const exact = await supabase
      .from("tenants")
      .select("id")
      .ilike("business_name", raw.replace(/[%_]/g, (m) => `\\${m}`))
      .limit(1);
    if (exact?.data?.[0]?.id) return String(exact.data[0].id);

    const contains = await supabase
      .from("tenants")
      .select("id")
      .ilike("business_name", `%${raw.replace(/[%_]/g, (m) => `\\${m}`)}%`)
      .limit(1);
    if (contains?.data?.[0]?.id) return String(contains.data[0].id);
  } catch {
    // Offline or table blocked — return "" and let login proceed unscoped.
  }

  return "";
}

/* -------------------------------------------------------------------------- */
/* Password verification (bcrypt-aware)                                       */
/* -------------------------------------------------------------------------- */

/**
 * Supports legacy plaintext records and bcrypt hashes.
 * Missing passwords are rejected rather than treating a cached account
 * as authenticated without a password check.
 */
async function verifyPassword(
  typedPassword: string,
  storedPassword: unknown,
): Promise<boolean> {
  const typed = String(typedPassword ?? "");
  const stored = String(storedPassword ?? "");

  if (!typed || !stored) return false;

  // Legacy records may still contain plaintext passwords.
  if (stored === typed) return true;

  if (/^\$2[aby]\$/.test(stored)) {
    try {
      return compareSync(typed, stored);
    } catch {
      return false;
    }
  }

  return false;
}

/* -------------------------------------------------------------------------- */
/* Credential lookup: Dexie local cache + last-user (offline fallback)        */
/* -------------------------------------------------------------------------- */

/**
 * Locally saved accounts: Dexie first, then the cached session user.
 * Covers accounts created offline (synced:false) and previously signed-in
 * users, so login still works with no network at all. When tenantId is
 * known, only rows of that tenant qualify (camel/snake tolerant).
 */
async function findLocalUser(
  username: string,
  phone: string,
  tenantId?: string,
): Promise<any | null> {
  // 1. Dexie local users.
  const users = await dexieUsers();
  const localUser = users.find(
    (user) =>
      tenantMatches(user, tenantId) &&
      (sameText(user?.username, username) ||
        (phone && sameText(user?.phone, phone))),
  );

  if (localUser) return localUser;

  // 2. Previously signed-in user.
  let cachedUser: any = null;

  try {
    cachedUser = JSON.parse(
      localStorage.getItem("currentUser") || "null",
    );
  } catch {
    cachedUser = null;
  }

  if (
    cachedUser &&
    tenantMatches(cachedUser, tenantId) &&
    (sameText(cachedUser.username, username) ||
      (phone && sameText(cachedUser.phone, phone)))
  ) {
    return cachedUser;
  }

  return null;
}

/* -------------------------------------------------------------------------- */
/* Login                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Verifies login by calling the Supabase SECURITY DEFINER function
 * verify_login(p_tenant_id, p_business_name, p_username, p_password).
 *
 * The function runs with the database owner's privileges (bypasses RLS),
 * reads the user row, does bcrypt.compare via pgcrypto's crypt(), and
 * returns the user row MINUS the password column. Password hashes NEVER
 * leave the database.
 *
 * Returns { user, error } — error is null on success.
 */
async function verifyLoginViaSupabase(
  tenantId: string,
  businessName: string,
  username: string,
  password: string,
): Promise<{ user: any | null; error: string | null }> {
  const supabase = await getSupabase();
  if (!supabase) {
    return { user: null, error: "Supabase client unavailable." };
  }

  try {
    const { data, error } = await supabase.rpc("verify_login", {
      p_tenant_id: tenantId || null,
      p_business_name: businessName || null,
      p_username: username,
      p_password: password,
    });

    if (error) {
      return { user: null, error: error.message };
    }

    if (!data || data.success !== true) {
      return {
        user: null,
        error: data?.error || "Invalid username or password.",
      };
    }

    return { user: data.user || null, error: null };
  } catch (err: any) {
    const msg = err?.message || String(err);
    // Network error vs RPC doesn't-exist error both end up here
    return { user: null, error: msg };
  }
}

export async function loginUser(
  input: string | LoginInput,
  passwordArg?: string,
  phoneArg?: string,
): Promise<MedStatUser> {
  const credentials: LoginInput =
    typeof input === "string"
      ? {
          username: input,
          password: passwordArg || "",
          phone: phoneArg,
        }
      : input;

  if (!credentials?.username || !credentials?.password) {
    throw new Error("Username and password are required.");
  }

  const username = String(credentials.username || "").trim();
  const phone = String(credentials.phone || "").trim();
  const password = credentials.password;
  const tenantId = credentials.tenantId || "";

  // 1. PRIMARY PATH — Supabase RPC verify_login (bypasses RLS, bcrypt-aware).
  //    No Render backend involved — direct Supabase call.
  const { user: verifiedUser, error: rpcError } =
    await verifyLoginViaSupabase(
      tenantId,
      "", // businessName unknown here — loginUser only gets tenantId
      username,
      password,
    );

  if (verifiedUser) {
    const user = normalizeUser(verifiedUser);
    // Cache the PLAINTEXT password (not the bcrypt hash) so offline login
    // (verifyPassword) and tryReauthenticate() both work.
    user.password = password;

    try {
      await (db as any).users.put({ ...user, synced: true });
    } catch {
      /* cache failure is non-fatal */
    }

    return setSession(
      getToken() || `session-${user.id || makeId()}`,
      user,
    );
  }

  // 2. FALLBACK — locally cached account (Dexie + last-user).
  //    Covers: offline, Supabase unreachable, or the user was created
  //    locally (synced:false) and hasn't been pushed yet.
  const localUser = await findLocalUser(username, phone, tenantId || undefined);

  if (localUser) {
    if (!(await verifyPassword(password, localUser.password))) {
      throw new Error("Invalid username or password.");
    }

    const user = normalizeUser(localUser);
    user.password = password;

    console.warn(
      "[userDB] Signed in using locally stored credentials (Supabase RPC unavailable).",
    );

    return setSession(
      getToken() || `offline-${user.id || makeId()}`,
      user,
    );
  }

  // 3. Nothing matched.
  if (rpcError && isNetworkError(rpcError)) {
    throw new Error(
      "Cannot sign in right now: you appear to be offline and no saved " +
        "account on this device matches these credentials.",
    );
  }

  throw new Error(rpcError || "Invalid username or password.");
}

/**
 * One-call login for the login screen: resolves the business identifier
 * (tenant UUID | institution phone | business name) to a tenant via the
 * Supabase resolve_tenant RPC, then authenticates via the Supabase
 * verify_login RPC. Falls back to the Dexie local cache when Supabase
 * is unreachable.
 *
 * NO RENDER BACKEND — Supabase RPC + Dexie only.
 */
export async function loginWithIdentifier(
  input: LoginWithIdentifierInput,
): Promise<MedStatUser> {
  if (!input?.username?.trim() || !input?.password) {
    throw new Error("Username and password are required.");
  }

  const username = input.username.trim();
  const password = input.password;
  const businessIdentifier =
    input.business ||
    input.business_name ||
    input.businessName ||
    "";

  // Resolve the tenant via the Supabase resolve_tenant RPC (bypasses RLS).
  const tenantId =
    (input.tenantId || "").trim() ||
    (await resolveTenantIdentifier(businessIdentifier));

  // 1. PRIMARY PATH — Supabase RPC verify_login.
  const { user: verifiedUser, error: rpcError } =
    await verifyLoginViaSupabase(
      tenantId,
      businessIdentifier.trim(),
      username,
      password,
    );

  if (verifiedUser) {
    const user = normalizeUser(verifiedUser);
    // Cache the PLAINTEXT password for offline login + re-auth.
    user.password = password;

    try {
      await (db as any).users.put({ ...user, synced: true });
    } catch {
      /* cache failure is non-fatal */
    }

    return setSession(
      getToken() || `session-${user.id || makeId()}`,
      user,
    );
  }

  // 2. FALLBACK — Dexie local cache (offline / Supabase RPC failed).
  const localUser = await findLocalUser(
    username,
    input.phone || "",
    tenantId || undefined,
  );

  if (localUser) {
    if (await verifyPassword(password, localUser.password)) {
      console.warn(
        "[userDB] Supabase RPC login failed, but a LOCAL cached account " +
          "matches. Signing in with the offline token.",
        "\n  RPC error:", rpcError || "(none)",
      );
      const user = normalizeUser(localUser);
      user.password = password;
      return setSession(
        `offline-${user.id || makeId()}`,
        user,
      );
    } else {
      throw new Error("Invalid username or password.");
    }
  }

  // 3. No match anywhere.
  if (rpcError && isNetworkError(rpcError)) {
    throw new Error(
      "Cannot sign in right now: you appear to be offline and no saved " +
        "account on this device matches these credentials.",
    );
  }

  throw new Error(rpcError || "Invalid username or password.");
}

/**
 * True when an error means "could not reach Supabase" (as opposed to
 * "wrong credentials"). On a network error, loginWithIdentifier falls
 * through to the Dexie local cache.
 */
function isNetworkError(error: string | Error | any): boolean {
  if (error instanceof TypeError) return true;
  const msg = String(error?.message ?? error ?? "").toLowerCase();
  return (
    /failed to fetch|network|err_name|err_connection|err_internet|unreachable|timeout|load failed|networkerror|fetch is not defined/.test(
      msg,
    )
  );
}

/* -------------------------------------------------------------------------- */
/* Add user — admin user creation (NO Render; cloud push via sync engine)     */
/* -------------------------------------------------------------------------- */

/**
 * Adds (or merges) a user into the local Dexie cache for an admin action.
 *
 * Registration of a NEW institution + first admin is NOT done here — that
 * goes through authApi.registerTenant (Supabase `register_tenant` RPC, OTP
 * JWT verified server-side). This function is only for an already-signed-in
 * admin adding/merging users within their institution.
 *
 * Cloud creation is performed by the sync engine (pushUserRowToSupabase),
 * which handles password hashing correctly. We do not push the password
 * column directly from here to avoid double-hashing the mixed-format
 * (plaintext / hash) rows that live in Dexie.
 */
export async function addUser(
  input: NewUserInput,
): Promise<MedStatUser> {
  if (!input?.username?.trim()) {
    throw new Error("Username is required.");
  }

  const token = getToken();
  const users = await dexieUsers();
  const username = input.username.trim();
  const phone = String(input.phone || "").trim();

  const existingByUsername =
    users.find(
      (user) =>
        sameText(user?.username, username) && user?.id !== input.id,
    ) || null;

  const existingByPhone =
    (phone &&
      users.find(
        (user) =>
          sameText(user?.phone, phone) && user?.id !== input.id,
      )) ||
    null;

  if ((existingByUsername || existingByPhone) && token) {
    throw new Error(
      existingByUsername
        ? "Username already exists."
        : "Phone number already registered to another user.",
    );
  }

  const existing = existingByUsername || existingByPhone;

  const localRow: any = existing
    ? {
        ...existing,
        ...input,
        id: existing.id,
        synced: existing.synced ?? false,
      }
    : {
        ...input,
        id: input.id || makeId(),
        // Respect a caller-provided flag: the login flow passes synced:true
        // because the row already exists in Supabase. Only genuinely
        // offline-created users default to false.
        synced: (input as any).synced ?? false,
      };

  localRow.username = username;
  localRow.role = localRow.role || "admin";
  localRow.tenant_id =
    localRow.tenant_id ||
    (input as any).tenant_id ||
    (input as any).tenantId ||
    localStorage.getItem("activeTenantId") ||
    "";
  localRow.phone = localRow.phone ?? null;
  localRow.email = localRow.email ?? null;

  try {
    await (db as any).users.put(localRow);
  } catch {
    // The sync engine may still perform the cloud operation.
  }

  if (token) return normalizeUser(localRow);

  if (existing) return normalizeUser(localRow);

  console.warn(
    "[userDB] User saved locally only (synced:false). Cloud sync will occur after sign-in.",
  );

  return normalizeUser(localRow);
}

/* -------------------------------------------------------------------------- */
/* Get user — Supabase first, Dexie fallback (no backend)                     */
/* -------------------------------------------------------------------------- */

export async function getUser(
  id?: string,
): Promise<MedStatUser | null> {
  let currentUser: MedStatUser | null = null;

  try {
    currentUser = JSON.parse(
      localStorage.getItem("currentUser") || "null",
    );
  } catch {
    currentUser = null;
  }

  if (!id) return currentUser;
  if (currentUser?.id === id) return currentUser;

  // 1. Supabase (direct — replaces GET /api/users/list).
  const supabase = await getSupabase();

  if (supabase) {
    try {
      const { data, error } = await supabase
        .from("users")
        .select("*")
        .eq("id", id)
        .is("deleted_at", null)
        .maybeSingle();

      if (!error && data) {
        try {
          await (db as any).users.put({ ...data, synced: true });
        } catch {
          // Cache failure is non-fatal.
        }
        return normalizeUser(data);
      }
    } catch {
      // Supabase may be unreachable while offline — fall through to Dexie.
    }
  }

  // 2. Local Dexie fallback.
  const users = await dexieUsers();
  const found = users.find((user) => user?.id === id);

  return found ? normalizeUser(found) : null;
}

/* -------------------------------------------------------------------------- */
/* Get all users — Supabase first (any device sees the same list), local      */
/* fallback (any time: works with no network), tombstone-aware                */
/* -------------------------------------------------------------------------- */

/** Best-effort access to the deletedIdsTracker module (multi-name tolerant,
 *  same policy as deleteUser above). Returns null when unavailable — the
 *  list then simply skips tombstone filtering. */
async function loadUserTracker(): Promise<{
  isDeleted: (kind: string, id: string) => Promise<boolean>;
} | null> {
  try {
    const tracker: any = await import("./deletedIdsTracker");
    const check =
      tracker.isDeleted ??
      tracker.isDeletedId ??
      tracker.hasDeletedId ??
      tracker.containsDeletedId;
    if (typeof check === "function") {
      return { isDeleted: check };
    }
  } catch {
    // Tracker module unavailable — tombstone filtering is skipped.
  }
  return null;
}

export interface UserListResult {
  users: MedStatUser[];
  /** true when Supabase was unreachable and the list came from this device. */
  offline: boolean;
  source: "supabase" | "local";
}

/**
 * Cloud-first user list for admin screens.
 *
 * 1. Supabase (authoritative): every active row, tenant-scoped when a
 *    tenantId is given — so a fresh device sees the full institution
 *    immediately after sign-in.
 * 2. Local pending rows are MERGED in: users created/edited offline on this
 *    device (synced:false) stay visible even before the cloud push lands.
 * 3. Tombstoned ids are filtered out on both paths, so a row that was
 *    deleted here can never reappear from the cloud list.
 * 4. Supabase down → the Dexie cache answers instead (offline:true), which
 *    keeps the screen usable at any time.
 */
export async function getUsersDetailed(
  tenantId?: string,
): Promise<UserListResult> {
  const tracker = await loadUserTracker();
  const tombstoned = async (id: string): Promise<boolean> => {
    if (!tracker) return false;
    try {
      return Boolean(await tracker.isDeleted("user", id));
    } catch {
      return false;
    }
  };

  const mergeLocals = async (
    cloudIds: Set<string>,
    base: MedStatUser[],
  ): Promise<MedStatUser[]> => {
    const locals = await dexieUsers();

    for (const raw of locals) {
      const id = String(raw?.id ?? "");
      if (!id || cloudIds.has(id)) continue;
      if (tenantId && !tenantMatches(raw, tenantId)) continue;
      if (await tombstoned(id)) continue;
      base.push(normalizeUser({ ...raw, synced: raw?.synced ?? false }));
    }

    return base;
  };

  const supabase = await getSupabase();

  if (supabase) {
    try {
      // v6 — the browser client runs as the ANON role (MedStat tokens, not
      // Supabase Auth), so a direct .from("users") read returns zero rows
      // under the TO authenticated RLS policies. Read via the SECURITY
      // DEFINER RPC instead — tenant-scoped, deleted_at filtered and
      // password stripped server-side (see anon-cloud-rpc.sql). Rows come
      // back newest-first, exactly like the old .order() below.
      const { data, error } = await supabase.rpc("fetch_tenant_users", {
        p_tenant_id: tenantId || "",
      });

      if (!error && Array.isArray(data)) {
        const users: MedStatUser[] = [];
        const cloudIds = new Set<string>();

        for (const row of data) {
          const id = String(row?.id ?? "");
          if (!id || cloudIds.has(id)) continue;
          if (await tombstoned(id)) continue;
          cloudIds.add(id);
          // A row that exists in Supabase is by definition in sync — even
          // when the synced flag itself is null on the server.
          users.push(normalizeUser({ ...row, synced: row?.synced ?? true }));
        }

        const merged = await mergeLocals(cloudIds, users);
        merged.sort((a, b) =>
          String(a?.username ?? "").localeCompare(String(b?.username ?? "")),
        );

        // Refresh the offline cache with the authoritative rows.
        try {
          await (db as any).users.bulkPut(
            data.map((row: any) => ({ ...row, synced: true })),
          );
        } catch {
          // Cache refresh is non-fatal.
        }

        return { users: merged, offline: false, source: "supabase" };
      }
      // A Supabase error (RLS / network) falls through to the local path.
    } catch {
      // Fall through to the local path.
    }
  }

  // Offline path — Dexie only, tenant-scoped and tombstone-aware.
  const locals = await dexieUsers();
  const users: MedStatUser[] = [];
  const seen = new Set<string>();

  for (const raw of locals) {
    const id = String(raw?.id ?? "");
    if (!id || seen.has(id)) continue;
    if (tenantId && !tenantMatches(raw, tenantId)) continue;
    if (raw?.deleted_at) continue;
    if (await tombstoned(id)) continue;
    seen.add(id);
    users.push(normalizeUser(raw));
  }

  users.sort((a, b) =>
    String(a?.username ?? "").localeCompare(String(b?.username ?? "")),
  );

  return { users, offline: true, source: "local" };
}

/** Back-compatible list. Pass tenantId to scope to one institution. */
export async function getUsers(tenantId?: string): Promise<User[]> {
  const { users } = await getUsersDetailed(tenantId);
  return users as unknown as User[];
}

/* -------------------------------------------------------------------------- */
/* Update user                                                                */
/* -------------------------------------------------------------------------- */

export async function updateUser(
  user: Partial<User> & { id: string },
): Promise<void> {
  if (!user?.id) throw new Error("User ID is required.");

  try {
    const existing = await (db as any).users.get(user.id);

    await (db as any).users.put({
      ...(existing || {}),
      ...user,
      synced: false,
    });
  } catch {
    // Cloud update may still be handled by the caller.
  }
}

/* -------------------------------------------------------------------------- */
/* Delete user — Supabase soft-delete first, then local                       */
/* -------------------------------------------------------------------------- */

export async function deleteUser(id: string): Promise<void> {
  if (!id) throw new Error("User ID is required.");

  // 1. Soft-delete in Supabase FIRST (replaces POST /api/users/delete).
  //    Cloud-first order: if the network is down we throw BEFORE touching the
  //    local row, so the delete can simply be retried later instead of the
  //    user disappearing locally and resurrecting on the next pull.
  const supabase = await getSupabase();

  if (!supabase) {
    throw new Error("Supabase client unavailable — cloud delete skipped.");
  }

  // v6 — a direct .update() fails with 42501 for the anon client;
  // soft-delete via the tenant-guarded SECURITY DEFINER RPC instead.
  let cloudTenantId = "";
  try {
    cloudTenantId = localStorage.getItem("activeTenantId") || "";
    if (!cloudTenantId) {
      const cached = JSON.parse(localStorage.getItem("currentUser") || "{}");
      cloudTenantId = String(cached?.tenantId || cached?.tenant_id || "");
    }
  } catch {
    cloudTenantId = "";
  }

  const { error } = await supabase.rpc("soft_delete_user", {
    p_user_id: id,
    p_tenant_id: cloudTenantId,
  });

  if (error) throw new Error(error.message);

  // 2. Local delete.
  try {
    await (db as any).users.delete(id);
  } catch {
    // purgeDeletedFromDexie() will catch stragglers on the next pull.
  }

  // 3. Best-effort tombstone, so the row can never be resurrected even if
  //    someone hard-deletes it from the Supabase dashboard later.
  try {
    const tracker: any = await import("./deletedIdsTracker");
    const mark =
      tracker.trackDeletedId ??
      tracker.markDeletedId ??
      tracker.recordDeletedId ??
      tracker.addDeletedId ??
      tracker.noteDeletedId ??
      tracker.markDeleted;
    if (typeof mark === "function") {
      // v2: record the tenant so retryFailedCloudDeletes re-deletes with the
      // same tenant scope the original delete used (markDeleted signature:
      // entityType, entityId, tenantId, status?, errorMessage?).
      let tenantId = "";
      try {
        tenantId = localStorage.getItem("activeTenantId") || "";
        if (!tenantId) {
          const cached = JSON.parse(localStorage.getItem("currentUser") || "{}");
          tenantId = String(cached?.tenantId || cached?.tenant_id || "");
        }
      } catch {
        tenantId = "";
      }
      await mark("user", id, tenantId);
    }
  } catch {
    // The tracker may expose a different marker or be unavailable — the
    // deleted_at soft-delete above is the primary resurrection guard.
  }
}

/* -------------------------------------------------------------------------- */
/* Recently pushed users — protects against read-after-write lag              */
/* -------------------------------------------------------------------------- */

const PUSH_LOG_KEY = "userPushLog";
const PUSH_LOG_WINDOW_MS = 60_000;
const PUSH_LOG_MAX = 200;

export function noteUserPushed(id: string): void {
  if (!id) return;

  try {
    const now = Date.now();
    const previous: { id: string; ts: number }[] = JSON.parse(
      localStorage.getItem(PUSH_LOG_KEY) || "[]",
    );

    const updated = [{ id, ts: now }, ...previous]
      .filter(
        (entry) =>
          entry?.id && now - entry.ts < PUSH_LOG_WINDOW_MS,
      )
      .slice(0, PUSH_LOG_MAX);

    localStorage.setItem(PUSH_LOG_KEY, JSON.stringify(updated));
  } catch {
    // Storage may be unavailable.
  }
}

export async function getRecentlyPushedUserIds(): Promise<string[]> {
  try {
    const now = Date.now();
    const entries: { id: string; ts: number }[] = JSON.parse(
      localStorage.getItem(PUSH_LOG_KEY) || "[]",
    );

    return entries
      .filter(
        (entry) =>
          entry?.id && now - entry.ts < PUSH_LOG_WINDOW_MS,
      )
      .map((entry) => entry.id);
  } catch {
    return [];
  }
}


/* -------------------------------------------------------------------------- */
/* Trainer operations — trainers share the same `db.users` table             */
/* -------------------------------------------------------------------------- */

/**
 * Trainer accounts are ordinary rows in `db.users` with role="trainer".
 * These functions live here so account CRUD and authentication share one
 * database module. They do not create or access a separate trainer table.
 * Ported 1:1 from trainerDB.ts v5; trainerDB.ts re-exports them for backward
 * compatibility until its importers are migrated.
 */

function getActiveTenantId(): string {
  try {
    const current = JSON.parse(localStorage.getItem("currentUser") || "{}");
    return String(
      current?.tenantId ||
      current?.tenant_id ||
      localStorage.getItem("activeTenantId") ||
      ""
    );
  } catch {
    return localStorage.getItem("activeTenantId") || "";
  }
}

function trainerTenantMatches(row: any, tenantId?: string): boolean {
  if (!tenantId) return true;
  return row?.tenantId === tenantId || row?.tenant_id === tenantId;
}

function trainerTenantOf(row: any): string {
  return String(row?.tenantId || row?.tenant_id || getActiveTenantId());
}

/** Get trainers from the shared users table, scoped to an institution. */
export async function getTrainers(tenantId?: string): Promise<User[]> {
  let deletedIds = new Set<string>();
  try {
    deletedIds = new Set(await getDeletedIds("user"));
  } catch {
    // If the tombstone tracker is unavailable, return the non-deleted rows.
  }

  const all = await db.users
    .filter((user: any) => user.role === "trainer")
    .toArray();

  return all.filter(
    (user: any) =>
      !deletedIds.has(String(user.id)) &&
      trainerTenantMatches(user, tenantId)
  ) as User[];
}

/** Get one trainer by ID from the shared users table. */
export async function getTrainer(id: string): Promise<User | undefined> {
  return (await db.users.get(id)) as User | undefined;
}

/**
 * Password normalizer for the trainer CRUD.
 *
 * verify_login checks the Supabase password column with pgcrypto's
 * crypt(), which verifies the $2a$ bcrypt variant (what gen_salt('bf')
 * produces). The column must therefore hold a $2a$ bcrypt hash — never
 * plaintext, and never a $2b$/$2y$-prefixed bcryptjs hash (pgcrypto
 * cannot verify those; that mismatch is why trainers created through
 * this push path could not log in while admins/trainees — whose rows
 * are hashed by the sync engine — could). See fix_trainer_passwords.sql
 * for the server-side repair of the rows already stored.
 *
 *   plaintext        → hashed with bcryptjs (10 rounds), prefix $2a$
 *   $2b$ / $2y$ hash → prefix rewritten to $2a$ (byte-identical output for
 *                      passwords up to bcrypt's 72-byte limit; the
 *                      variants differ only on a legacy edge case)
 *   $2a$ hash        → untouched (idempotent)
 *   empty            → "" (row has no password yet — set one in the UI)
 *
 * Dexie stores the same normalized hash, so the offline fallback
 * (verifyPassword → compareSync) keeps working: bcryptjs verifies $2a$.
 *
 * Assumption: pushUserRowToSupabase passes values that already look like
 * bcrypt hashes ($2…$) through unchanged instead of hashing them again —
 * that is what the addUser header means by "handles password hashing
 * correctly". If it re-hashes, rows would be double-hashed; the DIAGNOSE
 * block in fix_trainer_passwords.sql surfaces that (all trainer rows look
 * like proper $2a$ yet login still fails).
 */
function normalizeTrainerPassword(raw: unknown): string {
  const value = String(raw ?? "");
  if (!value) return "";

  // Already a bcrypt hash → force the one prefix pgcrypto verifies.
  if (/^\$2[abxy]\$/.test(value)) {
    if (/^\$2[by]\$/.test(value)) return "$2a$" + value.slice(4);
    return value; // $2a$ (good) or legacy $2x$ (left untouched)
  }

  // Plaintext from the create/edit form → hash now, force $2a$.
  try {
    return hashSync(value, genSaltSync(10)).replace(/^\$2[abxy]\$/, "$2a$");
  } catch {
    // bcryptjs failed — store as-is; fix_trainer_passwords.sql's REPAIR B
    // converts plaintext trainer rows server-side with crypt().
    return value;
  }
}

/** Create a trainer locally, then attempt the cloud push. */
export async function addTrainer(trainer: User): Promise<void> {
  const tenantId = trainerTenantOf(trainer);
  const username = String(trainer.username || "").trim().toLowerCase();

  if (username) {
    const clash = await db.users
      .filter(
        (row: any) =>
          row.id !== trainer.id &&
          String(row.username || "").trim().toLowerCase() === username &&
          trainerTenantMatches(row, tenantId)
      )
      .first();

    if (clash) {
      throw new Error(
        "A user with this username already exists in this institution (names that differ only by capitalization are not allowed)."
      );
    }
  }

  // Re-creating a previously deleted trainer is legitimate — lift the
  // tombstone (v5 parity: warn so the resurrection is traceable in logs).
  if (await isDeleted("user", trainer.id)) {
    console.warn(
      `Trainer ${trainer.id} was tombstoned. Removing the tombstone to allow re-creation.`
    );
    await unmarkDeleted("user", trainer.id);
  }

  // Keep the row locally even if the cloud is temporarily unavailable.
  // The password is normalized BEFORE both writes — Dexie and the cloud
  // push must never receive plaintext (see normalizeTrainerPassword).
  const row: any = {
    ...trainer,
    password: normalizeTrainerPassword((trainer as any)?.password),
    synced: false,
  };
  await db.users.put(row as User);

  if (!tenantId) return;

  try {
    await pushUserRowToSupabase(row, tenantId);
    await db.users.update(trainer.id, {
      synced: true,
      syncedAt: new Date().toISOString(),
    } as any);
    noteUserPushed(trainer.id);
  } catch (error: any) {
    console.warn(
      "Supabase trainer push failed (kept locally as pending):",
      error?.message || error
    );
  }
}

/** Update a trainer locally, then attempt the cloud push. */
export async function updateTrainer(trainer: User): Promise<void> {
  if (await isDeleted("user", trainer.id)) {
    console.warn(`Cannot update trainer ${trainer.id}: the row is tombstoned.`);
    return;
  }

  const tenantId = trainerTenantOf(trainer);
  const username = String(trainer.username || "").trim().toLowerCase();

  if (username) {
    const clash = await db.users
      .filter(
        (row: any) =>
          row.id !== trainer.id &&
          String(row.username || "").trim().toLowerCase() === username &&
          trainerTenantMatches(row, tenantId)
      )
      .first();

    if (clash) {
      throw new Error(
        "That username is already taken by another user in this institution."
      );
    }
  }

  // Merge with the stored row first: a profile edit that does not touch
  // the password field must not blank it. A typed password is normalized
  // before both writes (see normalizeTrainerPassword).
  const existing: any = await db.users.get(trainer.id).catch(() => null);
  const row: any = { ...(existing || {}), ...trainer, synced: false };
  const incoming = (trainer as any)?.password;
  if (incoming && String(incoming).trim() !== "") {
    row.password = normalizeTrainerPassword(incoming);
  } else if (existing?.password != null) {
    row.password = existing.password; // no password typed — keep the current one
  }
  await db.users.put(row as User);

  if (!tenantId) return;

  try {
    await pushUserRowToSupabase(row, tenantId);
    await db.users.update(trainer.id, {
      synced: true,
      syncedAt: new Date().toISOString(),
    } as any);
    noteUserPushed(trainer.id);
  } catch (error: any) {
    console.warn(
      "Supabase trainer update failed (kept locally as pending):",
      error?.message || error
    );
  }
}

/**
 * Delete a trainer locally and in Supabase. The tombstone is written first
 * to prevent a later sync pull from resurrecting the row.
 */
export async function deleteTrainer(id: string): Promise<void> {
  if (!id) throw new Error("Trainer ID is required.");

  const tenantId = getActiveTenantId();
  const local: any = await db.users.get(id).catch(() => null);
  const everSynced = !local || local.synced !== false;

  await markDeleted("user", id, tenantId, "pending");

  // Best-effort local cascade; some tables may not exist in older DB versions.
  try { await db.enrollments.where("userId").equals(id).delete(); } catch { /* optional table */ }
  try { await db.assignmentSubmissions.where("userId").equals(id).delete(); } catch { /* optional table */ }
  try { await db.chatMessages.where("userId").equals(id).delete(); } catch { /* optional table */ }
  try { await db.schedules.where("trainerId").equals(id).delete(); } catch { /* optional table */ }

  await db.users.delete(id);

  if (tenantId && everSynced) {
    try {
      await deleteUserRowFromSupabase(id, tenantId);
      await unmarkDeleted("user", id);
      console.log(`Trainer ${id} deleted locally and from Supabase.`);
    } catch (error: any) {
      const message = error?.message || "Unknown error";
      await markDeleted("user", id, tenantId, "failed", message);
      throw new Error(
        `Trainer deleted locally, but the cloud delete failed: ${message}. The cloud delete will be retried automatically.`
      );
    }
  } else {
    await unmarkDeleted("user", id);
    console.log(`Trainer ${id} deleted locally; no cloud row required deletion.`);
  }
}
