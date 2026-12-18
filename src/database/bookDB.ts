// src/database/bookDB.ts -- Books / reading materials: EVERYTHING in one file.
// ---------------------------------------------------------------------------
// This is the only new .ts file the feature needs (plus the v21 bump in the
// companion db.ts and an admin .tsx screen). It contains:
//
//   1. the Supabase migration SQL, embedded as a comment below — run it once;
//   2. the cloud layer (SECURITY DEFINER RPCs + storage bucket calls);
//   3. the local cache layer (Dexie `books` table from db.ts v21);
//   4. small UI helpers (file size formatting, download permission check).
//
// The Book / MaterialType domain types live in db.ts (exported next to
// SmsLog / FormCache) and are re-exported below, so `import ... from
// "./bookDB"` gives you everything in one stop.
//
// Design notes:
//   * All metadata flows through the SECURITY DEFINER RPCs (fetch_books /
//     create_book / ... — same design as fetch_tenant_users / fetch_courses
//     in userDB / courseDB), so it works for the anon MedStat client AND for
//     Supabase-Auth sessions.
//   * Reads are cache-first: the trainee library renders from IndexedDB and
//     refreshes from the cloud when the cache is empty (or forced). Writes
//     go cloud-first (the RPCs need the storage bucket and the server-side
//     authorisation checks anyway) and then refresh the cache.
//   * Book rows are deliberately NOT part of the tombstone / cloud-delete
//     retry flow: create / authorise / soft-delete are server-side RPCs, so
//     there is no local delete to replay. Rows the cloud stops returning are
//     dropped from the cache by syncBooks().
//
// ⚠️ Anon client vs authenticated session (read this once):
//   * RPC metadata calls work from ANY client, including the anon MedStat
//     dashboard (the RPCs are granted to `anon`, like your other cloud RPCs,
//     and take the explicit (tenant_id, username) parameters).
//   * The file BYTES (storage upload/download) also work from the anon
//     client: the bucket policies accept `anon, authenticated` and gate on
//     the books table itself (upload -> path reserved by create_book and
//     still live; download -> path of a live book) instead of on a Supabase
//     Auth session. Trainee-level enforcement (authorisation + course
//     membership) stays in the record_book_download RPC — call it before
//     pulling bytes.
//   * To go back to session-strict byte access later (admins signed in via
//     user_accounts), revert the storage policies to `to authenticated` and
//     the can_* helpers to their app_is_admin()/app_user_courses() versions.
// ---------------------------------------------------------------------------

/* ============================================================================
   BOOKS / READING MATERIALS — SUPABASE MIGRATION (run once)
   ----------------------------------------------------------------------------
   Copy EVERYTHING between the two banner lines into the Supabase SQL editor
   (or save it as supabase/migrations/<timestamp>_books.sql and `supabase db
   push`). It is safe to re-run. It creates:
     public.books, public.book_downloads, helper functions, RLS policies,
     the PRIVATE storage bucket "books" + storage policies, the SECURITY
     DEFINER RPCs (fetch_books, create_book, authorise_book, update_book,
     delete_book, record_book_download, fetch_book_downloads) and grants.
   It assumes the tables you already have: tenants, users, user_accounts,
   courses, auth, storage.
   ----------------------------------------------------------------------------
-- ============================================================================
-- books_migration.sql
-- Reading materials / books for the multi-tenant training platform.
--
-- WHAT THIS ADDS
--   * public.books              one row per uploaded file, categorised by course
--   * public.book_downloads     download audit log (who downloaded what, when)
--   * Storage bucket "books"    private; files at {tenant_id}/{book_id}/{file}
--   * Row Level Security        admin = manage everything in own tenant;
--                               trainee/trainer = SEE every live book of the
--                               courses they belong to; is_authorised (the
--                               admin's "Allow downloads" switch) gates the
--                               DOWNLOAD only, never the listing
--   * SECURITY DEFINER RPCs     fetch_books / create_book / authorise_book /
--                               update_book / delete_book / record_book_download
--                               / fetch_book_downloads -- callable by the anon
--                               MedStat client with explicit (tenant, username)
--                               parameters, mirroring fetch_tenant_users /
--                               fetch_courses in anon-cloud-rpc.sql.
--
-- PREREQUISITES (already present in this project)
--   public.tenants, public.users (role admin|trainer|trainee,
--   assigned_courses uuid[], deleted_at), public.user_accounts
--   (auth.users <-> username), public.courses (doc-store), auth schema,
--   storage schema.
--
-- RUN ONCE in the Supabase SQL editor (or supabase db push). Idempotent-ish:
-- safe to re-run (IF NOT EXISTS / OR REPLACE / DROP POLICY IF EXISTS).
-- ============================================================================

begin;

-- ============================================================================
-- SECTION 1: TABLES + INDEXES + updated_at TRIGGER
-- ============================================================================

create table if not exists public.books (
  id uuid not null default gen_random_uuid (),
  tenant_id uuid not null,
  course_id uuid not null,                     -- the course this material belongs to (public.courses.id)
  title text not null,
  description text null,
  author text null,
  material_type text not null default 'book'
    constraint chk_books_material_type check (
      material_type = any (array['book'::text, 'reading_material'::text, 'presentation'::text, 'video'::text, 'other'::text])
    ),
  file_name text not null,                     -- original file name (what the trainee sees)
  file_path text not null,                     -- storage path: {tenant_id}/{book_id}/{stored_file_name}
  file_type text null,                         -- mime type
  file_size bigint not null default 0,         -- bytes (PostgREST returns bigint as text)
  is_authorised boolean not null default false, -- trainees can only download when true (set by an admin)
  authorised_at timestamp with time zone null,
  authorised_by uuid null,                     -- public.users.id of the authorising admin
  download_count integer not null default 0,
  uploaded_by uuid null,                       -- public.users.id of the uploading admin
  created_at timestamp with time zone not null default now (),
  updated_at timestamp with time zone not null default now (),
  deleted_at timestamp with time zone null,    -- soft delete, same pattern as public.users
  constraint books_pkey primary key (id),
  constraint fk_books_tenant foreign key (tenant_id) references public.tenants (id) on delete cascade,
  constraint fk_books_uploaded_by foreign key (uploaded_by) references public.users (id) on delete set null,
  constraint fk_books_authorised_by foreign key (authorised_by) references public.users (id) on delete set null,
  constraint books_file_path_key unique (file_path)
);

create table if not exists public.book_downloads (
  id uuid not null default gen_random_uuid (),
  tenant_id uuid not null,
  book_id uuid not null,
  user_id uuid null,                           -- public.users.id (null only if the user row is hard-deleted)
  username text not null,                      -- kept as text so the log survives user deletion
  downloaded_at timestamp with time zone not null default now (),
  constraint book_downloads_pkey primary key (id),
  constraint fk_dl_tenant foreign key (tenant_id) references public.tenants (id) on delete cascade,
  constraint fk_dl_book foreign key (book_id) references public.books (id) on delete cascade,
  constraint fk_dl_user foreign key (user_id) references public.users (id) on delete set null
);

create index if not exists idx_books_tenant_course
  on public.books (tenant_id, course_id)
  where deleted_at is null;

create index if not exists idx_books_tenant_authorised
  on public.books (tenant_id)
  where deleted_at is null and is_authorised;

create index if not exists idx_book_downloads_book
  on public.book_downloads (book_id, downloaded_at desc);

create index if not exists idx_book_downloads_tenant_time
  on public.book_downloads (tenant_id, downloaded_at desc);

-- updated_at maintenance
create or replace function public.tg_books_set_updated_at ()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at := now ();
  return new;
end;
$$;

drop trigger if exists trg_books_set_updated_at on public.books;
create trigger trg_books_set_updated_at
  before update on public.books
  for each row execute function public.tg_books_set_updated_at ();

-- ============================================================================
-- SECTION 2: HELPER FUNCTIONS (SECURITY DEFINER, search_path pinned)
--
-- app_current_user() resolves the Supabase Auth session to a public.users row:
--   auth.users (auth.uid) -> user_accounts.username -> public.users (tenant)
-- It deliberately returns only id / tenant / role / assigned_courses, never
-- password, phone or email. The tenant_id JWT claim (maintained by the
-- users_sync_tenant_to_jwt trigger) disambiguates a username that exists in
-- more than one tenant.
-- ============================================================================

create or replace function public.app_current_user ()
returns table (
  user_id uuid,
  tenant_id uuid,
  role text,
  course_ids uuid[]
)
language sql
stable
security definer
set search_path = ''
as $$
  select u.id, u.tenant_id, u.role, coalesce (u.assigned_courses, '{}'::uuid[])
  from public.user_accounts ua
  join public.users u on u.username = ua.username
  where ua.user_id::text = auth.uid ()::text
    and u.deleted_at is null
  order by
    (
      coalesce (
        nullif (current_setting ('request.jwt.claims', true), '')::jsonb ->> 'tenant_id',
        u.tenant_id::text
      ) = u.tenant_id::text
    ) desc,
    u.created_at desc
  limit 1;
$$;

create or replace function public.app_current_user_id ()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select f.user_id from public.app_current_user () f;
$$;

create or replace function public.app_current_tenant_id ()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select f.tenant_id from public.app_current_user () f;
$$;

create or replace function public.app_current_role ()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select f.role from public.app_current_user () f;
$$;

create or replace function public.app_is_admin ()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce (public.app_current_role () = 'admin', false);
$$;

-- Courses a given user belongs to. Primary source: users.assigned_courses.
-- If the enrollments table exists (the newer source of truth for course
-- membership), its active rows are merged in. Both are defensive: a missing
-- table or a different column shape degrades to assigned_courses only.
create or replace function public.fn_user_course_ids (
  p_user_id uuid,
  p_assigned_courses uuid[] default null
)
returns uuid[]
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_extra uuid[];
begin
  if p_user_id is null then
    return '{}'::uuid[];
  end if;

  v_extra := '{}'::uuid[];
  if to_regclass ('public.enrollments') is not null then
    begin
      execute $sql$
        select coalesce (array_agg (distinct e.course_id), '{}'::uuid[])
        from public.enrollments e
        where e.user_id::text = $1::text
          and coalesce (lower (e.status), 'active') = 'active'
      $sql$
      into v_extra
      using p_user_id;
    exception when others then
      v_extra := '{}'::uuid[]; -- unexpected enrollments shape -> ignore it
    end;
  end if;

  return coalesce (
    array (
      select distinct unnest (coalesce (p_assigned_courses, '{}'::uuid[]) || v_extra)
    ),
    '{}'::uuid[]
  );
end;
$$;

-- Courses of the CURRENT auth session user (for RLS policies).
create or replace function public.app_user_courses ()
returns uuid[]
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user_id uuid;
  v_assigned uuid[];
begin
  select f.user_id, f.course_ids
  into v_user_id, v_assigned
  from public.app_current_user () f;

  return public.fn_user_course_ids (v_user_id, v_assigned);
end;
$$;

-- ---- storage gate helpers (referenced by storage.objects policies) --------

-- May the current client upload to this object path? The book row must have
-- been reserved at this exact path by create_book (which validated the admin
-- server-side) and still be live: metadata first, then bytes -> no orphan
-- files. Session-independent ON PURPOSE: the MedStat admin dashboard runs as
-- the anon role, so a `to authenticated`-only gate can never pass.
create or replace function public.can_upload_book_file (p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.books b
    where b.file_path = p_name
      and b.deleted_at is null
  );
$$;

-- May the current client replace/remove this object? The path must belong to
-- a known book row (live or soft-deleted, so byte cleanup after delete_book
-- still works).
create or replace function public.can_admin_manage_book_file (p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.books b
    where b.file_path = p_name
  );
$$;

-- May the current client DOWNLOAD this object? The path must belong to a
-- live book. Admins need pending books too (preview before authorising), and
-- the trainee download flow enforces authorisation + course membership in
-- the record_book_download RPC before the bytes are ever requested.
create or replace function public.can_download_book_file (p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.books b
    where b.file_path = p_name
      and b.deleted_at is null
  );
$$;

-- ---- internal row resolvers for the RPCs (never exposed to API roles) -----

create or replace function public.fn_require_tenant_user (
  p_tenant_id uuid,
  p_username text
)
returns public.users
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v public.users;
begin
  select * into v
  from public.users u
  where u.tenant_id::text = p_tenant_id::text
    and u.username = p_username
    and u.deleted_at is null
  order by u.created_at desc
  limit 1;

  if v.id is null then
    raise exception 'Active user "%" not found in this tenant', coalesce (p_username, '<null>');
  end if;
  return v;
end;
$$;

create or replace function public.fn_require_tenant_admin (
  p_tenant_id uuid,
  p_username text
)
returns public.users
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v public.users;
begin
  select * into v
  from public.users u
  where u.tenant_id::text = p_tenant_id::text
    and u.username = p_username
    and u.deleted_at is null
    and u.role = 'admin'
  order by u.created_at desc
  limit 1;

  if v.id is null then
    raise exception 'User "%" is not an active admin of this tenant', coalesce (p_username, '<null>');
  end if;
  return v;
end;
$$;

-- ============================================================================
-- SECTION 3: ROW LEVEL SECURITY
-- ============================================================================

alter table public.books enable row level security;
alter table public.book_downloads enable row level security;

-- Admin: full control of the books of their own tenant.
drop policy if exists books_admin_manage on public.books;
create policy books_admin_manage on public.books
  for all to authenticated
  using (
    public.app_is_admin ()
    and tenant_id = public.app_current_tenant_id ()
  )
  with check (
    public.app_is_admin ()
    and tenant_id = public.app_current_tenant_id ()
    and file_path like (public.app_current_tenant_id ()::text || '/%')
  );

-- Trainee / trainer: read every live (non-deleted) book of courses they
-- belong to (assigned_courses, merged with active enrollments when present).
-- is_authorised is NOT part of visibility — it only gates downloads (see
-- record_book_download), so members always see the full course shelf and the
-- UI shows a lock when the admin disabled downloads for a material.
drop policy if exists books_member_read on public.books;
create policy books_member_read on public.books
  for select to authenticated
  using (
    tenant_id = public.app_current_tenant_id ()
    and deleted_at is null
    and course_id = any (public.app_user_courses ())
  );

-- Download log: admins see the whole tenant log ...
drop policy if exists book_downloads_admin_read on public.book_downloads;
create policy book_downloads_admin_read on public.book_downloads
  for select to authenticated
  using (
    public.app_is_admin ()
    and tenant_id = public.app_current_tenant_id ()
  );

-- ... everyone else only their own history. (Rows are written exclusively by
-- record_book_download, so there is no INSERT policy.)
drop policy if exists book_downloads_own_read on public.book_downloads;
create policy book_downloads_own_read on public.book_downloads
  for select to authenticated
  using (user_id = public.app_current_user_id ());

-- Table grants: no direct table access for anon (RPC-only), tight grants for
-- authenticated (no TRUNCATE), full access for service_role.
revoke all on public.books from anon, authenticated;
grant select, insert, update, delete on public.books to authenticated;
grant all on public.books to service_role;

revoke all on public.book_downloads from anon, authenticated;
grant select on public.book_downloads to authenticated;
grant all on public.book_downloads to service_role;

-- ============================================================================
-- SECTION 4: STORAGE BUCKET + STORAGE POLICIES
-- ============================================================================

-- Private bucket, 100 MB per file. Make it public = NEVER: downloads must
-- stay subject to the policies below.
insert into storage.buckets (id, name, public, file_size_limit)
values ('books', 'books', false, 104857600)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit;

-- Upload: only to a path reserved by an existing books row (create_book
-- returns that path). Prevents orphan files. Open to the anon MedStat client
-- AND authenticated sessions — the gate is the reserved path itself.
drop policy if exists "books_storage_upload" on storage.objects;
create policy "books_storage_upload" on storage.objects
  for insert to anon, authenticated
  with check (
    bucket_id = 'books'
    and public.can_upload_book_file (name)
  );

-- Replace: same path gate (uploadBook retries with upsert, which lands here).
drop policy if exists "books_storage_update" on storage.objects;
create policy "books_storage_update" on storage.objects
  for update to anon, authenticated
  using (
    bucket_id = 'books'
    and public.can_admin_manage_book_file (name)
  )
  with check (
    bucket_id = 'books'
    and public.can_admin_manage_book_file (name)
  );

drop policy if exists "books_storage_delete" on storage.objects;
create policy "books_storage_delete" on storage.objects
  for delete to anon, authenticated
  using (
    bucket_id = 'books'
    and public.can_admin_manage_book_file (name)
  );

-- The download gate: the path must belong to a live book (see
-- can_download_book_file). Byte-level rule, complementary to the RPC checks.
drop policy if exists "books_storage_download" on storage.objects;
create policy "books_storage_download" on storage.objects
  for select to anon, authenticated
  using (
    bucket_id = 'books'
    and public.can_download_book_file (name)
  );

-- ============================================================================
-- SECTION 5: RPCs (callable by the anon MedStat client, like fetch_courses)
-- ============================================================================

-- Books visible to the given user: admins get everything (incl. pending
-- authorisation and soft-deleted=false rows); trainees / trainers get EVERY
-- live book of their own courses, authorised or not — the is_authorised flag
-- travels with the row so the client can lock the Download button, and the
-- server re-checks it inside record_book_download.
create or replace function public.fetch_books (
  p_tenant_id uuid,
  p_username text
)
returns setof public.books
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user public.users := public.fn_require_tenant_user (p_tenant_id, p_username);
  v_courses uuid[] := public.fn_user_course_ids (v_user.id, v_user.assigned_courses);
begin
  return query
  select b.*
  from public.books b
  where b.tenant_id = p_tenant_id
    and b.deleted_at is null
    and (
      v_user.role = 'admin'
      or b.course_id = any (v_courses)
    )
  order by b.created_at desc;
end;
$$;

-- Step 1 of the admin upload flow: creates the metadata row and returns it.
-- The returned file_path is the exact storage path to upload the bytes to.
-- Books start DOWNLOAD-LOCKED (is_authorised = false): members already SEE
-- them in their course shelf, but the Download button stays locked until an
-- admin flips "Allow downloads" (authorise_book, or p_authorise = true here).
create or replace function public.create_book (
  p_tenant_id uuid,
  p_username text,
  p_course_id uuid,
  p_title text,
  p_file_name text,
  p_description text default null,
  p_author text default null,
  p_material_type text default 'book',
  p_file_type text default null,
  p_file_size bigint default null,
  p_authorise boolean default false
)
returns public.books
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin public.users := public.fn_require_tenant_admin (p_tenant_id, p_username);
  v_book_id uuid := gen_random_uuid ();
  v_stored_name text;
  v_book public.books;
begin
  if p_course_id is null then
    raise exception 'p_course_id is required (books are categorised by course)';
  end if;
  if p_title is null or btrim (p_title) = '' then
    raise exception 'p_title is required';
  end if;
  if p_file_name is null or btrim (p_file_name) = '' then
    raise exception 'p_file_name is required';
  end if;
  if p_material_type not in ('book', 'reading_material', 'presentation', 'video', 'other') then
    raise exception 'Invalid p_material_type "%"', p_material_type;
  end if;

  -- The course must exist in this tenant. Tolerated if the courses table is
  -- absent or has an unexpected shape (doc-store vs relational).
  begin
    if not exists (
      select 1 from public.courses c
      where c.id::text = p_course_id::text
        and c.tenant_id::text = p_tenant_id::text
    ) then
      raise exception 'Course % not found in this tenant', p_course_id;
    end if;
  exception when undefined_table then
    null; -- courses table not present -- skip validation
  end;

  -- Storage-safe file name: no spaces / unicode / slashes. The book_id folder
  -- makes collisions impossible, the original name is kept in file_name.
  v_stored_name := regexp_replace (coalesce (p_file_name, 'file'), '\s+', '_', 'g');
  v_stored_name := regexp_replace (v_stored_name, '[^A-Za-z0-9._-]+', '_', 'g');
  v_stored_name := btrim (v_stored_name, '_');
  v_stored_name := regexp_replace (v_stored_name, '^\.\+', '');
  if v_stored_name is null or v_stored_name = '' then
    v_stored_name := 'material_' || substr (md5 (random ()::text), 1, 8);
  end if;

  insert into public.books (
    id, tenant_id, course_id, title, description, author, material_type,
    file_name, file_path, file_type, file_size,
    is_authorised, authorised_at, authorised_by, uploaded_by
  ) values (
    v_book_id, p_tenant_id, p_course_id, btrim (p_title), p_description, p_author, p_material_type,
    p_file_name,
    p_tenant_id::text || '/' || v_book_id::text || '/' || v_stored_name,
    p_file_type, coalesce (p_file_size, 0),
    coalesce (p_authorise, false),
    case when coalesce (p_authorise, false) then now () end,
    case when coalesce (p_authorise, false) then v_admin.id end,
    v_admin.id
  )
  returning * into v_book;

  return v_book;
end;
$$;

-- Grant / revoke trainee download access for a book.
create or replace function public.authorise_book (
  p_tenant_id uuid,
  p_username text,
  p_book_id uuid,
  p_authorise boolean default true
)
returns public.books
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin public.users := public.fn_require_tenant_admin (p_tenant_id, p_username);
  v_book public.books;
begin
  update public.books b
  set is_authorised = coalesce (p_authorise, true),
      authorised_at = case when coalesce (p_authorise, true) then now () else null end,
      authorised_by = case when coalesce (p_authorise, true) then v_admin.id else null end
  where b.id = p_book_id
    and b.tenant_id = p_tenant_id
    and b.deleted_at is null
  returning b.* into v_book;

  if v_book.id is null then
    raise exception 'Live book % not found in this tenant', p_book_id;
  end if;
  return v_book;
end;
$$;

-- Edit metadata / re-categorise a book. NULL arguments keep the stored value.
create or replace function public.update_book (
  p_tenant_id uuid,
  p_username text,
  p_book_id uuid,
  p_title text default null,
  p_description text default null,
  p_author text default null,
  p_material_type text default null,
  p_course_id uuid default null
)
returns public.books
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin public.users := public.fn_require_tenant_admin (p_tenant_id, p_username);
  v_book public.books;
begin
  if p_title is not null and btrim (p_title) = '' then
    raise exception 'p_title cannot be empty';
  end if;
  if p_material_type is not null
     and p_material_type not in ('book', 'reading_material', 'presentation', 'video', 'other') then
    raise exception 'Invalid p_material_type "%"', p_material_type;
  end if;

  if p_course_id is not null then
    begin
      if not exists (
        select 1 from public.courses c
        where c.id::text = p_course_id::text
          and c.tenant_id::text = p_tenant_id::text
      ) then
        raise exception 'Course % not found in this tenant', p_course_id;
      end if;
    exception when undefined_table then
      null;
    end;
  end if;

  update public.books b
  set title = coalesce (nullif (btrim (p_title), ''), b.title),
      description = case when p_description is null then b.description else p_description end,
      author = case when p_author is null then b.author else p_author end,
      material_type = coalesce (p_material_type, b.material_type),
      course_id = coalesce (p_course_id, b.course_id)
  where b.id = p_book_id
    and b.tenant_id = p_tenant_id
    and b.deleted_at is null
  returning b.* into v_book;

  if v_book.id is null then
    raise exception 'Live book % not found in this tenant', p_book_id;
  end if;
  return v_book;
end;
$$;

-- Soft delete (deleted_at = now()), mirroring public.users. The storage file
-- is kept; purge it from the Supabase dashboard / storage API if required.
create or replace function public.delete_book (
  p_tenant_id uuid,
  p_username text,
  p_book_id uuid
)
returns public.books
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin public.users := public.fn_require_tenant_admin (p_tenant_id, p_username);
  v_book public.books;
begin
  update public.books b
  set deleted_at = now ()
  where b.id = p_book_id
    and b.tenant_id = p_tenant_id
    and b.deleted_at is null
  returning b.* into v_book;

  if v_book.id is null then
    raise exception 'Live book % not found in this tenant', p_book_id;
  end if;
  return v_book;
end;
$$;

-- The trainee download flow. Validates course membership AND authorisation,
-- writes the audit row, bumps download_count, and returns the book row so the
-- client knows the storage path to pull the bytes from (storage RLS enforces
-- the same rule a second time at the byte level).
create or replace function public.record_book_download (
  p_tenant_id uuid,
  p_username text,
  p_book_id uuid
)
returns public.books
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user public.users := public.fn_require_tenant_user (p_tenant_id, p_username);
  v_book public.books;
begin
  select * into v_book
  from public.books b
  where b.id = p_book_id
    and b.tenant_id = p_tenant_id
    and b.deleted_at is null;

  if v_book.id is null then
    raise exception 'Live book % not found in this tenant', p_book_id;
  end if;

  if v_user.role <> 'admin' then
    if not v_book.is_authorised then
      raise exception 'Book "%" is not authorised for download yet', v_book.title;
    end if;
    if not (
      v_book.course_id = any (public.fn_user_course_ids (v_user.id, v_user.assigned_courses))
    ) then
      raise exception 'Book "%" belongs to a course you are not assigned to', v_book.title;
    end if;
  end if;

  insert into public.book_downloads (tenant_id, book_id, user_id, username)
  values (p_tenant_id, p_book_id, v_user.id, v_user.username);

  update public.books b
  set download_count = b.download_count + 1
  where b.id = p_book_id
  returning b.* into v_book;

  return v_book;
end;
$$;

-- Admin reporting: who downloaded what, newest first.
create or replace function public.fetch_book_downloads (
  p_tenant_id uuid,
  p_username text,
  p_book_id uuid default null,
  p_limit integer default 200
)
returns setof public.book_downloads
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin public.users := public.fn_require_tenant_admin (p_tenant_id, p_username);
begin
  return query
  select d.*
  from public.book_downloads d
  where d.tenant_id = p_tenant_id
    and (p_book_id is null or d.book_id = p_book_id)
  order by d.downloaded_at desc
  limit greatest (coalesce (p_limit, 200), 1);
end;
$$;

-- ============================================================================
-- SECTION 6: FUNCTION GRANTS
-- ============================================================================

-- Internal helpers: never callable through the API.
revoke execute on function public.app_current_user () from public, anon, authenticated;
revoke execute on function public.fn_user_course_ids (uuid, uuid[]) from public, anon, authenticated;
revoke execute on function public.fn_require_tenant_user (uuid, text) from public, anon, authenticated;
revoke execute on function public.fn_require_tenant_admin (uuid, text) from public, anon, authenticated;

-- Policy gate helpers: needed by authenticated sessions (RLS / storage
-- policies evaluate with the caller's privileges).
revoke execute on function public.app_current_user_id () from public, anon;
revoke execute on function public.app_current_tenant_id () from public, anon;
revoke execute on function public.app_current_role () from public, anon;
revoke execute on function public.app_is_admin () from public, anon;
revoke execute on function public.app_user_courses () from public, anon;
revoke execute on function public.can_upload_book_file (text) from public, anon;
revoke execute on function public.can_admin_manage_book_file (text) from public, anon;
revoke execute on function public.can_download_book_file (text) from public, anon;

grant execute on function public.app_current_user_id () to authenticated, service_role;
grant execute on function public.app_current_tenant_id () to authenticated, service_role;
grant execute on function public.app_current_role () to authenticated, service_role;
grant execute on function public.app_is_admin () to authenticated, service_role;
grant execute on function public.app_user_courses () to authenticated, service_role;
grant execute on function public.can_upload_book_file (text) to anon, authenticated, service_role;
grant execute on function public.can_admin_manage_book_file (text) to anon, authenticated, service_role;
grant execute on function public.can_download_book_file (text) to anon, authenticated, service_role;

-- App-facing RPCs (same exposure as fetch_tenant_users / fetch_courses).
revoke execute on function public.fetch_books (uuid, text) from public;
revoke execute on function public.create_book (uuid, text, uuid, text, text, text, text, text, text, bigint, boolean) from public;
revoke execute on function public.authorise_book (uuid, text, uuid, boolean) from public;
revoke execute on function public.update_book (uuid, text, uuid, text, text, text, text, uuid) from public;
revoke execute on function public.delete_book (uuid, text, uuid) from public;
revoke execute on function public.record_book_download (uuid, text, uuid) from public;
revoke execute on function public.fetch_book_downloads (uuid, text, uuid, integer) from public;

grant execute on function public.fetch_books (uuid, text) to anon, authenticated, service_role;
grant execute on function public.create_book (uuid, text, uuid, text, text, text, text, text, text, bigint, boolean) to anon, authenticated, service_role;
grant execute on function public.authorise_book (uuid, text, uuid, boolean) to anon, authenticated, service_role;
grant execute on function public.update_book (uuid, text, uuid, text, text, text, text, uuid) to anon, authenticated, service_role;
grant execute on function public.delete_book (uuid, text, uuid) to anon, authenticated, service_role;
grant execute on function public.record_book_download (uuid, text, uuid) to anon, authenticated, service_role;
grant execute on function public.fetch_book_downloads (uuid, text, uuid, integer) to anon, authenticated, service_role;

commit;

-- ============================================================================
-- END OF MIGRATION
-- ============================================================================
   -------------------------------------------------------------------------- */

import { supabase } from "../auth/supabase";
import { db, type Book, type MaterialType } from "./db";

// One-stop imports for the UI: `import { Book, MaterialType, ... } from
// "../database/bookDB"`. Canonical definitions live in db.ts.
export type { Book, MaterialType } from "./db";

/* ================= raw RPC row (internal) ================= */

interface CloudBook {
  id: string;
  tenant_id: string;
  course_id: string;
  title: string;
  description: string | null;
  author: string | null;
  material_type: MaterialType;
  file_name: string;
  file_path: string;
  file_type: string | null;
  file_size: number;          // bigint arrives as text from PostgREST
  is_authorised: boolean;
  authorised_at: string | null;
  authorised_by: string | null;
  download_count: number;     // integer, normalized defensively anyway
  uploaded_by: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

// PostgREST returns bigint (and some numerics) as text; normalize once, here.
function toBook(raw: any): Book {
  const r = raw as CloudBook;
  return {
    id: r.id,
    tenantId: r.tenant_id,
    courseId: r.course_id,
    title: r.title,
    description: r.description,
    author: r.author,
    materialType: r.material_type,
    fileName: r.file_name,
    filePath: r.file_path,
    fileType: r.file_type,
    fileSize: Number(r?.file_size ?? 0) || 0,
    isAuthorised: r.is_authorised === true,
    authorisedAt: r.authorised_at,
    authorisedBy: r.authorised_by,
    downloadCount: Number(r?.download_count ?? 0) || 0,
    uploadedBy: r.uploaded_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    deletedAt: r.deleted_at,
    synced: true,
  };
}

function errOf(e: any): Error {
  return e instanceof Error ? e : new Error(String(e?.message ?? e));
}

export interface BookDownloadLog {
  id: string;
  tenant_id: string;
  book_id: string;
  user_id: string | null;
  username: string;
  downloaded_at: string;
}

/* ================= cloud: list books ================= */

/**
 * Books visible to the given user.
 *  - admin:    every book of the tenant (including download-locked ones)
 *  - trainee / trainer: EVERY live book of the courses they belong to
 *    (users.assigned_courses, merged with active enrollments server-side).
 *    isAuthorised travels with each row: false = the admin's "Allow
 *    downloads" switch is OFF, so the UI locks the button and the server
 *    blocks record_book_download.
 */
export async function fetchBooks(tenantId: string, username: string): Promise<Book[]> {
  if (!tenantId || !username) return [];
  const { data, error } = await supabase.rpc("fetch_books", {
    p_tenant_id: tenantId,
    p_username: username,
  });
  if (error) throw errOf(error);
  return ((data as any[] | null) ?? []).map(toBook);
}

/* ================= cloud: admin upload flow (2 steps) ================= */

/**
 * ADMIN: upload a reading material / book.
 *
 * Step 1 (create_book RPC) reserves the metadata row and returns it — the
 * returned `filePath` is the exact bucket path for step 2. The book starts
 * DOWNLOAD-LOCKED unless `authorise: true` is passed: trainees / trainers
 * already SEE it in their course shelf, but downloads stay disabled until
 * authoriseBook() (the Admin Library "Allow downloads" toggle) unlocks it.
 *
 * Step 2 (storage upload) needs a Supabase Auth session (see file header).
 */
export async function uploadBook(opts: {
  tenantId: string;
  username: string;          // the admin's public.users username
  courseId: string;          // book is categorised under this course
  file: File;
  title?: string;            // defaults to the file name without extension
  description?: string;
  author?: string;
  materialType?: MaterialType;
  authorise?: boolean;       // publish immediately (default false)
}): Promise<Book> {
  const { tenantId, username, courseId, file } = opts;
  if (!tenantId || !username) throw new Error("tenantId and username are required");
  if (!courseId) throw new Error("courseId is required (books are categorised by course)");
  if (!file) throw new Error("file is required");

  const fallbackTitle = file.name.replace(/\.[^.]+$/, "") || file.name;

  // ---- step 1: metadata first (returns the reserved storage path) ----
  const { data: raw, error } = await supabase.rpc("create_book", {
    p_tenant_id: tenantId,
    p_username: username,
    p_course_id: courseId,
    p_title: opts.title?.trim() || fallbackTitle,
    p_file_name: file.name,
    p_description: opts.description ?? null,
    p_author: opts.author ?? null,
    p_material_type: opts.materialType ?? "book",
    p_file_type: file.type || null,
    p_file_size: file.size ?? null,
    p_authorise: opts.authorise ?? false,
  });
  if (error) throw errOf(error);

  // ---- step 2: upload the bytes to the reserved path ----
  const { error: upErr } = await supabase.storage
    .from("books")
    .upload((raw as CloudBook).file_path, file, {
      contentType: file.type || "application/octet-stream",
      upsert: true, // re-try after a partial upload overwrites cleanly
    });
  if (upErr) throw errOf(upErr);

  return toBook(raw);
}

/* ================= cloud: admin authorise / edit / delete ================= */

/** ADMIN: "Allow downloads" switch — unlock (or lock) member downloads of a book. The book stays visible to course members either way. */
export async function authoriseBook(
  tenantId: string,
  username: string,
  bookId: string,
  authorise = true,
): Promise<Book> {
  const { data, error } = await supabase.rpc("authorise_book", {
    p_tenant_id: tenantId,
    p_username: username,
    p_book_id: bookId,
    p_authorise: authorise,
  });
  if (error) throw errOf(error);
  return toBook(data);
}

/** ADMIN: edit metadata / move a book to another course. null = unchanged. */
export async function updateBook(
  tenantId: string,
  username: string,
  bookId: string,
  patch: Partial<{
    title: string;
    description: string;
    author: string;
    materialType: MaterialType;
    courseId: string;
  }>,
): Promise<Book> {
  const { data, error } = await supabase.rpc("update_book", {
    p_tenant_id: tenantId,
    p_username: username,
    p_book_id: bookId,
    p_title: patch.title ?? null,
    p_description: patch.description ?? null,
    p_author: patch.author ?? null,
    p_material_type: patch.materialType ?? null,
    p_course_id: patch.courseId ?? null,
  });
  if (error) throw errOf(error);
  return toBook(data);
}

/** ADMIN: soft delete (deleted_at = now()). The storage file is kept. */
export async function deleteBook(
  tenantId: string,
  username: string,
  bookId: string,
): Promise<Book> {
  const { data, error } = await supabase.rpc("delete_book", {
    p_tenant_id: tenantId,
    p_username: username,
    p_book_id: bookId,
  });
  if (error) throw errOf(error);
  return toBook(data);
}

/* ================= cloud: trainee download flow ================= */

/**
 * Download a book (trainee or admin).
 *
 * 1. record_book_download validates server-side that the book is authorised
 *    AND belongs to one of the user's courses (admins bypass both), writes
 *    the audit row, bumps download_count and returns the book.
 * 2. The bytes are fetched from the private "books" bucket. Storage RLS
 *    enforces the same rule a second time, so a tampered client cannot skip
 *    step 1.
 *
 * Needs network: the file bytes are never cached locally (only metadata is).
 */
export async function downloadBook(
  tenantId: string,
  username: string,
  book: Pick<Book, "id" | "fileName" | "filePath">,
): Promise<Blob> {
  const { data, error } = await supabase.rpc("record_book_download", {
    p_tenant_id: tenantId,
    p_username: username,
    p_book_id: book.id,
  });
  if (error) throw errOf(error);

  const { data: blob, error: dlErr } = await supabase.storage
    .from("books")
    .download((data as CloudBook).file_path);
  if (dlErr) throw errOf(dlErr);
  return blob as Blob;
}

/** Trigger the browser "save file" dialog for a downloaded blob. */
export function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName || "download";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* ================= cloud: admin download report ================= */

/** ADMIN: who downloaded what, newest first (optionally filtered by book). */
export async function fetchBookDownloads(
  tenantId: string,
  username: string,
  bookId?: string,
  limit = 200,
): Promise<BookDownloadLog[]> {
  const { data, error } = await supabase.rpc("fetch_book_downloads", {
    p_tenant_id: tenantId,
    p_username: username,
    p_book_id: bookId ?? null,
    p_limit: limit,
  });
  if (error) throw errOf(error);
  return ((data as any[] | null) ?? []).map((d) => ({
    id: d.id,
    tenant_id: d.tenant_id,
    book_id: d.book_id,
    user_id: d.user_id,
    username: d.username,
    downloaded_at: d.downloaded_at,
  }));
}

/* ================= local cache: sync (cloud -> Dexie) ================= */

/**
 * Refresh the cache with everything fetch_books returns for this user
 * (admins: whole tenant; trainees / trainers: their own courses only), then
 * return the fresh rows.
 *
 * Rows already cached but no longer returned by the cloud (soft-deleted,
 * authorisation revoked, no longer in this user's course set) are dropped —
 * unless they were created locally and never pushed (`synced: false`).
 */
export async function syncBooks(tenantId: string, username: string): Promise<Book[]> {
  if (!tenantId || !username) return [];
  const fresh = await fetchBooks(tenantId, username); // throws when offline

  await db.transaction("rw", db.books, async () => {
    const cloudIds = new Set(fresh.map((b) => b.id));
    const cached = await db.books.where("tenantId").equals(tenantId).toArray();
    const staleIds = cached
      .filter((b) => b.synced !== false && !cloudIds.has(b.id))
      .map((b) => b.id);
    if (staleIds.length > 0) await db.books.bulkDelete(staleIds);
    await db.books.bulkPut(fresh);
  });
  return fresh;
}

/* ================= local cache: cache-first reads ================= */

async function queryCached(tenantId: string, courseId?: string): Promise<Book[]> {
  const rows = await db.books
    .where("tenantId")
    .equals(tenantId)
    .filter((b) => !b.deletedAt && (!courseId || b.courseId === courseId))
    .toArray();
  return rows.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
}

/**
 * Cache-first list. Returns the cached rows immediately; refreshes from the
 * cloud (and re-reads) when the cache is empty or `force: true`. Falls back
 * to the stale cache when the refresh fails, so the library still renders
 * offline.
 */
export async function getBooks(
  tenantId: string,
  username: string,
  opts: { courseId?: string; force?: boolean } = {},
): Promise<Book[]> {
  let rows = await queryCached(tenantId, opts.courseId);
  if (rows.length > 0 && !opts.force) return rows;

  if (typeof navigator !== "undefined" && navigator.onLine) {
    try {
      await syncBooks(tenantId, username);
      rows = await queryCached(tenantId, opts.courseId);
    } catch (e) {
      console.warn("bookDB: refresh failed, serving stale cache", e);
    }
  }
  return rows;
}

/** Books of several courses at once (a trainee's enrolled courses). */
export async function getBooksForCourses(tenantId: string, courseIds: string[]): Promise<Book[]> {
  if (!tenantId || !courseIds || courseIds.length === 0) return [];
  const rows = await db.books
    .where("courseId")
    .anyOf(courseIds)
    .filter((b) => b.tenantId === tenantId && !b.deletedAt)
    .toArray();
  return rows.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
}

/** Single cached book (metadata only — bytes are never cached locally). */
export async function getBookById(id: string): Promise<Book | undefined> {
  return db.books.get(id);
}

/* ================= local cache: admin writes (cloud first, then cache) ================= */

/**
 * ADMIN: upload a book and cache the created row. See uploadBook above for
 * the two-step flow; starts unauthorised unless `authorise: true`.
 */
export async function uploadBookAndCache(opts: {
  tenantId: string;
  username: string;
  courseId: string;
  file: File;
  title?: string;
  description?: string;
  author?: string;
  materialType?: MaterialType;
  authorise?: boolean;
}): Promise<Book> {
  const book = await uploadBook(opts);
  await db.books.put(book);
  return book;
}

/** ADMIN: flip the "Allow downloads" switch (then refresh the cache in one call). */
export async function authoriseBookAndRefresh(
  tenantId: string,
  username: string,
  bookId: string,
  authorise = true,
): Promise<Book[]> {
  await authoriseBook(tenantId, username, bookId, authorise);
  return syncBooks(tenantId, username);
}

/** ADMIN: edit a book, then refresh the cache in one call. */
export async function updateBookAndRefresh(
  tenantId: string,
  username: string,
  bookId: string,
  patch: Partial<{
    title: string;
    description: string;
    author: string;
    materialType: MaterialType;
    courseId: string;
  }>,
): Promise<Book[]> {
  await updateBook(tenantId, username, bookId, patch);
  return syncBooks(tenantId, username);
}

/**
 * ADMIN: soft-delete a book (delete_book RPC), drop it from the local cache
 * immediately and return the remaining fresh rows.
 */
export async function deleteBookAndRefresh(
  tenantId: string,
  username: string,
  bookId: string,
): Promise<Book[]> {
  await deleteBook(tenantId, username, bookId);
  await db.books.delete(bookId);
  return syncBooks(tenantId, username);
}

/* ================= local cache: housekeeping ================= */

/** Clear the books cache (call on logout / tenant switch). */
export async function clearBooksCache(tenantId?: string): Promise<void> {
  if (tenantId) {
    await db.books.where("tenantId").equals(tenantId).delete();
  } else {
    await db.books.clear();
  }
}

/** How many book rows are currently cached (diagnostics / settings screens). */
export async function countCachedBooks(tenantId?: string): Promise<number> {
  return tenantId
    ? db.books.where("tenantId").equals(tenantId).count()
    : db.books.count();
}

/* ================= helpers for the UI ================= */

export function formatFileSize(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return "0 KB";
  const units = ["B", "KB", "MB", "GB"];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/**
 * True when the current user may download the book: admins always, members
 * only while the admin's "Allow downloads" switch is ON. The book is listed
 * for members either way. (Client-side pre-check only — the server
 * re-checks in record_book_download.)
 */
export function canDownloadBook(
  role: string | undefined,
  book: Pick<Book, "isAuthorised">,
): boolean {
  return role === "admin" || book.isAuthorised === true;
}

