import { supabase } from "../auth/supabase";

/* ------------------------------------------------------------------ */
/*  caseDB — Case Gallery data layer                                    */
/*                                                                     */
/*  Trainees upload clinical cases: every case is ONE video plus the   */
/*  trainee's clinical notes for it. Videos live in the Supabase        */
/*  Storage bucket "case-videos" (public read, path                     */
/*  {tenantId}/{userId}/{uuid}.{ext}); the row lives in the             */
/*  clinical_cases table.                                              */
/*                                                                     */
/*  SECURITY MODEL (same shape as the books / courses layers):         */
/*  the browser client runs as the ANON role, so direct table reads    */
/*  would return nothing under RLS. All access goes through SECURITY   */
/*  DEFINER RPCs with explicit tenant params:                          */
/*    record_clinical_case   — insert (uploader = caller)              */
/*    fetch_cases_for_trainee— the caller's own cases                  */
/*    fetch_cases_for_trainer— every case uploaded by a trainee        */
/*                             enrolled in one of the trainer's        */
/*                             courses (and nobody else's)             */
/*    delete_clinical_case   — delete, uploader only                   */
/*  Run clinical_cases.sql once in the Supabase SQL editor to create   */
/*  the table, the RPCs and the bucket.                                */
/*                                                                     */
/*  No new Dexie table is needed: the CaseGallery component keeps a    */
/*  localStorage cache for the instant first paint and re-fetches      */
/*  from the cloud in the background (stale-while-revalidate).         */
/* ------------------------------------------------------------------ */

const CASE_BUCKET = "case-videos";

/* Supabase's default per-file limit is 50 MB; raise it in the bucket
   settings (see clinical_cases.sql) if longer cases are needed. */
export const MAX_CASE_VIDEO_BYTES = 50 * 1024 * 1024;

export interface ClinicalCase {
  id: string;
  tenantId: string;
  courseId: string | null;
  uploaderId: string;
  uploaderName: string;
  title: string;
  notes: string;
  videoPath: string;
  videoName: string;
  videoSize: number;
  videoType: string;
  createdAt: string;
}

/* Raw RPC row (snake_case, as stored). Mapped to ClinicalCase once, here. */
interface CaseRow {
  id: string;
  tenant_id: string;
  course_id: string | null;
  uploader_id: string;
  uploader_name: string | null;
  title: string | null;
  notes: string | null;
  video_path: string | null;
  video_name: string | null;
  video_size: number | null;
  video_type: string | null;
  created_at: string | null;
}

function mapRow(r: CaseRow): ClinicalCase {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    courseId: r.course_id ?? null,
    uploaderId: r.uploader_id,
    uploaderName: r.uploader_name || "Trainee",
    title: r.title || "Untitled case",
    notes: r.notes || "",
    videoPath: r.video_path || "",
    videoName: r.video_name || "video.mp4",
    videoSize: r.video_size ?? 0,
    videoType: r.video_type || "video/mp4",
    createdAt: r.created_at || new Date(0).toISOString(),
  };
}

export function caseVideoUrl(videoPath: string): string {
  const { data } = supabase.storage.from(CASE_BUCKET).getPublicUrl(videoPath);
  return data?.publicUrl || "";
}

export function formatCaseFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/* Detect "the server side was never set up" so the UI can say what to
   do instead of showing a generic network error. */
export function looksLikeMissingSetup(message: string): boolean {
  return /could not find|does not exist|not found|pgrst202|bucket|404/i.test(message);
}

export interface UploadCaseParams {
  tenantId: string;
  userId: string;
  username: string;
  courseId: string;
  title: string;
  notes: string;
  video: File;
}

export async function uploadCase(params: UploadCaseParams): Promise<ClinicalCase> {
  const { tenantId, userId, username, courseId, title, notes, video } = params;

  // 1) Store the video bytes. Path is namespaced per tenant + uploader so
  //    one business's media can never collide with another's.
  const ext = (video.name.match(/\.[a-z0-9]+$/i) || [""])[0].toLowerCase() || ".mp4";
  const path = `${tenantId}/${userId}/${crypto.randomUUID()}${ext}`;
  const { error: upErr } = await supabase.storage
    .from(CASE_BUCKET)
    .upload(path, video, { contentType: video.type || "video/mp4", upsert: false });
  if (upErr) throw new Error(upErr.message);

  // 2) Record the row via SECURITY DEFINER RPC (returns the created row).
  const { data, error } = await supabase.rpc("record_clinical_case", {
    p_tenant_id: tenantId,
    p_uploader_id: userId,
    p_uploader_name: username,
    p_course_id: courseId,
    p_title: title,
    p_notes: notes,
    p_video_path: path,
    p_video_name: video.name,
    p_video_size: video.size,
    p_video_type: video.type || "video/mp4",
  });
  if (error) {
    // Best-effort cleanup of the orphaned video object.
    try { await supabase.storage.from(CASE_BUCKET).remove([path]); } catch {}
    throw new Error(error.message);
  }
  return mapRow(data as CaseRow);
}

/* Trainee view: only the caller's own cases, newest first. */
export async function fetchMyCases(tenantId: string, userId: string): Promise<ClinicalCase[]> {
  const { data, error } = await supabase.rpc("fetch_cases_for_trainee", {
    p_tenant_id: tenantId,
    p_user_id: userId,
  });
  if (error) throw new Error(error.message);
  return ((data || []) as CaseRow[]).map(mapRow);
}

/* Trainer view: every case uploaded by a trainee enrolled in one of the
   trainer's courses. The scoping happens server-side (SECURITY DEFINER),
   so a tampered client cannot widen it. */
export async function fetchCasesForTrainer(tenantId: string, trainerId: string): Promise<ClinicalCase[]> {
  const { data, error } = await supabase.rpc("fetch_cases_for_trainer", {
    p_tenant_id: tenantId,
    p_trainer_id: trainerId,
  });
  if (error) throw new Error(error.message);
  return ((data || []) as CaseRow[]).map(mapRow);
}

/* Delete — the RPC only removes rows where uploader_id = caller. */
export async function deleteCase(tenantId: string, userId: string, caseId: string): Promise<void> {
  const { error } = await supabase.rpc("delete_clinical_case", {
    p_tenant_id: tenantId,
    p_user_id: userId,
    p_case_id: caseId,
  });
  if (error) throw new Error(error.message);
}
