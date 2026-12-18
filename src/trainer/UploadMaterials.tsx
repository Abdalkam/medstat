// src/trainer/UploadMaterials.tsx

import { useEffect, useState, useRef, useCallback } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { getCourseById } from "../database/courseDB";

import {
  getCourseMaterials,
  addMaterial,
  updateMaterials,
  deleteMaterial,
  reconcileCourseMaterials,
} from "../database/materialDB";
import { startLiveSession } from "../database/liveSessionDB";
import { startPresentation } from "../database/livePresentationDB";
import type { Course, CourseMaterial } from "../types";
import { supabase } from "../auth/supabase";

/* Material Design 3 (Material You) light scheme — the same tokens as
   CourseManagement, on the legacy key names so every reference works. */
const C = {
  textPrimary: "#1F1F1F", // onSurface
  textTertiary: "#444746", // onSurfaceVariant
  bg: "#F8FAFD", // background
  card: "#FFFFFF", // surface
  separator: "#E1E6ED", // outline variant
  separatorLight: "#F0F4F9", // surface container
  medBlue: "#0B57D0", // primary
  medBlueBg: "#D3E3FD", // primary container
  red: "#B3261E",
  redBg: "#F9DEDC",
  purple: "#6750A4",
  purpleBg: "#EADDFF",
  orange: "#B06000",
  orangeBg: "#FEF7E0",
  green: "#146C2E",
  greenBg: "#E6F4EA",
};

const FONT = "'Google Sans', 'Roboto', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";
const ELEV_1 = "0 1px 2px 0 rgba(0,0,0,0.10), 0 1px 3px 1px rgba(0,0,0,0.07)";
const MOTION = "all 0.2s cubic-bezier(0.2, 0, 0, 1)";

const TS = {
  h1: { fontSize: 28, fontWeight: 500, letterSpacing: "-0.01em", lineHeight: 1.2, color: C.textPrimary, fontFamily: FONT },
  h3: { fontSize: 16, fontWeight: 500, lineHeight: 1.4, color: C.textPrimary, fontFamily: FONT },
  body: { fontSize: 15, fontWeight: 400, lineHeight: 1.7, color: C.textPrimary, fontFamily: FONT },
  bodySm: { fontSize: 13.5, fontWeight: 400, lineHeight: 1.5, color: C.textTertiary, fontFamily: FONT },
  label: { fontSize: 13, fontWeight: 500, lineHeight: 1.4, fontFamily: FONT },
  caption: { fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", lineHeight: 1.2, textTransform: "uppercase" as const, fontFamily: FONT },
  input: { fontSize: 15.5, fontWeight: 400, lineHeight: 1.5, fontFamily: FONT, color: C.textPrimary },
};

// 1 GB — must match the materials bucket `file_size_limit` set by
// setup-materials-bucket.sql (1073741824 bytes). Raise both together.
const MAX_FILE_SIZE = 1024 * 1024 * 1024;
const IMAGE_MAX_DIMENSION = 1920;
const IMAGE_QUALITY = 0.85;

/* The LIVE courses table is doc-store shaped ({ id, tenant_id, data jsonb,
   updated_at, name generated, … }) — the course object lives in row.data.
   Map both that and the legacy flat shape (same logic as
   supabaseCourseSync.toCourse, kept local so this page has no new import). */
function mapCourseRow(row: Record<string, unknown>): Course {
  const d = row.data && typeof row.data === "object" ? (row.data as Record<string, unknown>) : {};
  const pick = (camelKey: string, snakeKey: string): unknown =>
    d[camelKey] ?? row[camelKey] ?? d[snakeKey] ?? row[snakeKey];
  const logo = String(pick("logo", "logo") ?? "");
  return {
    id: String(row.id ?? ""),
    name: String(pick("name", "name") ?? ""),
    description: String(pick("description", "description") ?? ""),
    logo,
    tenantId: String(row.tenant_id ?? ""),
    trainerId: String(pick("trainerId", "trainer_id") ?? ""),
    createdAt: String(pick("createdAt", "created_at") ?? row.updated_at ?? ""),
    tuitionType: String(pick("tuitionType", "tuition_type") ?? "free"),
    amount: Number(pick("amount", "amount") ?? 0) || 0,
    startDate: String(pick("startDate", "start_date") ?? ""),
    period: String(pick("period", "period") ?? ""),
    mediaUrl: logo,
    mediaType: "image",
    mediaName: "course-logo",
  };
}

function getFileMeta(fileType: string) {
  if (fileType.includes("pdf")) return { icon: "📄", color: C.red, bg: C.redBg, label: "PDF" };
  if (fileType.includes("video")) return { icon: "🎬", color: C.purple, bg: C.purpleBg, label: "Video" };
  if (fileType.includes("audio")) return { icon: "🎵", color: C.purple, bg: C.purpleBg, label: "Audio" };
  if (fileType.includes("image")) return { icon: "🖼️", color: C.green, bg: C.greenBg, label: "Image" };
  if (fileType.includes("presentation") || fileType.includes("ppt")) return { icon: "📊", color: C.orange, bg: C.orangeBg, label: "Slides" };
  if (fileType.includes("word") || fileType.includes("document")) return { icon: "📝", color: C.medBlue, bg: C.medBlueBg, label: "Document" };
  return { icon: "📁", color: C.textTertiary, bg: C.separatorLight, label: "File" };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

async function compressImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > IMAGE_MAX_DIMENSION || height > IMAGE_MAX_DIMENSION) {
          const ratio = Math.min(IMAGE_MAX_DIMENSION / width, IMAGE_MAX_DIMENSION / height);
          width = Math.round(width * ratio); height = Math.round(height * ratio);
        }
        const canvas = document.createElement("canvas");
        canvas.width = width; canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) return reject(new Error("Canvas not supported"));
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL("image/jpeg", IMAGE_QUALITY));
      };
      img.onerror = () => reject(new Error("Failed to load image"));
      img.src = reader.result as string;
    };
    reader.onerror = () => reject(new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

function readFileWithProgress(file: File, onProgress: (p: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onprogress = (e) => { if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100)); };
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Files are uploaded to Supabase Storage and only a URL is stored in the
// course_materials row. Falls back to embedded base64 for small files when
// Storage is unavailable (bucket missing / offline).
// ─────────────────────────────────────────────────────────────────────────────
const STORAGE_BUCKET = "materials";
const BASE64_FALLBACK_MAX = 10 * 1024 * 1024; // 10 MB — safe ceiling for base64-over-REST

/* Offline sign-in placeholder token (database/sync.ts): while it is in
   localStorage there is NO valid Supabase session, so direct REST calls can
   only answer 401 — skip them and work from Dexie. */
const OFFLINE_LOGIN_TOKEN = "offline-mode-pending-sync";
function isOfflineLogin(): boolean {
  try { return localStorage.getItem("authToken") === OFFLINE_LOGIN_TOKEN; } catch { return false; }
}

/* Course ids from the router may be the uuid row id of the live courses
   table or a non-uuid local id: PostgREST 400s on .eq("id", …) when the
   value is not a uuid, so test before querying by id. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* PostgREST surfaces an RLS rejection as 42501 / "row-level security".
   That means the table's policies target the wrong role — a fixable
   config problem, not a network hiccup — so the banner should say so. */
function isRlsError(errText: string): boolean {
  return /row-level security|42501/i.test(errText);
}

/* Exact Office MIME types — the old code collapsed .pptx into the legacy
   .ppt type, which broke type detection downstream (live classroom viewer,
   file icons, Office web viewer). */
const OFFICE_MIME: Record<string, string> = {
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

async function compressImageBlob(file: File): Promise<Blob> {
  const dataUrl = await compressImage(file);
  const res = await fetch(dataUrl);
  return res.blob();
}

async function uploadMaterialFile(file: File, courseId: string, onProgress: (p: number) => void): Promise<string> {
  const loggedInUser = JSON.parse(localStorage.getItem("currentUser") || "{}");
  try {
    const path = `${loggedInUser.tenantId || "shared"}/${courseId || "misc"}/${Date.now()}-${file.name.replace(/[^\w.\-]+/g, "_")}`;
    const body: Blob = file.type.startsWith("image/") ? await compressImageBlob(file) : file;
    onProgress(15);
    const { error } = await supabase.storage.from(STORAGE_BUCKET).upload(path, body, { contentType: body.type || file.type || "application/octet-stream", upsert: false });
    if (error) throw error;
    onProgress(70);
    const { data: urlData, error: urlErr } = await supabase.storage.from(STORAGE_BUCKET).createSignedUrl(path, 60 * 60 * 24 * 365);
    if (urlErr || !urlData?.signedUrl) throw (urlErr || new Error("Could not create file URL"));
    onProgress(100);
    return urlData.signedUrl;
  } catch (storageErr) {
    console.warn("Storage upload unavailable — falling back to embedded base64:", storageErr);
    if (file.size > BASE64_FALLBACK_MAX) {
      throw new Error(`File is ${formatBytes(file.size)} — too large to embed. Create the "${STORAGE_BUCKET}" bucket in Supabase Storage (run setup-materials-bucket.sql), then retry.`);
    }
    onProgress(50);
    const url = file.type.startsWith("image/") ? await compressImage(file) : await readFileWithProgress(file, onProgress);
    onProgress(100);
    return url;
  }
}

export default function UploadMaterials() {
  const { courseId } = useParams();
  const navigate = useNavigate();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const currentUser = JSON.parse(localStorage.getItem("currentUser") || "{}");

  const [course, setCourse] = useState<Course | null>(null);
  const [materials, setMaterials] = useState<CourseMaterial[]>([]);
  const [title, setTitle] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [error, setError] = useState("");
  const [syncWarning, setSyncWarning] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  // Per-material download permission chosen by the trainer. The trainee can
  // only download materials the trainer has explicitly marked "Yes".
  const [allowDownload, setAllowDownload] = useState(true);
  const [startingLive, setStartingLive] = useState(false);
  const [draggedItemId, setDraggedItemId] = useState<string | null>(null);
  const [dragOverItemId, setDragOverItemId] = useState<string | null>(null);
  const [business, setBusiness] = useState<{ business_name: string | null; phone: string | null; logo: string | null } | null>(null);

  function handleLogout() {
    localStorage.removeItem("currentUser"); localStorage.removeItem("authToken"); localStorage.removeItem("adminDeviceId"); localStorage.removeItem("activeAttendanceCourseId");
    window.dispatchEvent(new Event("authStateChanged")); navigate("/");
  }

  useEffect(() => {
    if (!currentUser?.tenantId) return;
    let cancelled = false;
    const fetchBusiness = async () => {
      try {
        const localSettings = localStorage.getItem("localBusinessSettings");
        if (localSettings) {
          const parsed = JSON.parse(localSettings);
          setBusiness({ business_name: parsed.businessName || null, phone: parsed.phone || null, logo: parsed.logo || null });
        }
        // Skip the cloud read on an offline sign-in (401 noise).
        if (!isOfflineLogin()) {
          const { data } = await supabase.from("business_settings").select("business_name, phone, logo").eq("tenant_id", currentUser.tenantId).maybeSingle();
          if (!cancelled && data) setBusiness(data as any);
        }
      } catch (err: unknown) { console.error("Business fetch failed:", err); }
    };
    fetchBusiness();
    return () => { cancelled = true; };
  }, [currentUser?.tenantId]);

  useEffect(() => { loadData(); }, [courseId]);

  async function loadData() {
    if (!courseId) return;
    const loggedInUser = JSON.parse(localStorage.getItem("currentUser") || "{}");
    const tenantId = loggedInUser.tenantId || loggedInUser.tenant_id || "";

    // 1. Instant local read (offline-first)
    try {
      const c = await getCourseById(courseId);
      if (c) setCourse(c);
      setMaterials(await getCourseMaterials(courseId));
    } catch (e) { console.error("Local load failed", e); }

    // 2. Merge the cloud in SAFELY — but only with a real session: on an
    //    offline sign-in every Supabase read can only answer 401, and the
    //    local data painted above stays authoritative until a real login.
    if (tenantId && !isOfflineLogin()) {
      try {
        const merged = await reconcileCourseMaterials(courseId, tenantId);
        setMaterials(merged);

        // The live courses table is jsonb/doc-store: the old flat mapping
        // read name/logo/… from columns that do not exist, so the course
        // header fell back to "Lesson Builder" even when the row was there.
        // v3: log `error` instead of discarding it, scope the read to this
        // tenant, query the uuid row `id` only when the param is a uuid,
        // then fall back to the course_id column. A silent empty result
        // with error null can still mean the SELECT policy is missing for
        // the authenticated role (RLS filters instead of erroring).
        let cData: Record<string, unknown> | null = null;
        if (UUID_RE.test(courseId)) {
          const { data, error } = await supabase.from("courses").select("*").eq("id", courseId).eq("tenant_id", tenantId).maybeSingle();
          if (error) console.warn("[courses] cloud read by id failed:", error.code, error.message);
          if (data) cData = data as Record<string, unknown>;
        }
        if (!cData) {
          const { data, error } = await supabase.from("courses").select("*").eq("course_id", courseId).eq("tenant_id", tenantId).limit(1);
          if (error) console.warn("[courses] cloud read by course_id failed:", error.code, error.message);
          if (data && data.length > 0) cData = data[0] as Record<string, unknown>;
        }
        if (cData) setCourse(mapCourseRow(cData));
      } catch (err) { console.warn("Offline: Using local materials", err); }
    }
  }

  function handleFileSelect(selectedFile: File | null) {
    if (!selectedFile) return; setError("");
    if (selectedFile.size > MAX_FILE_SIZE) { setError(`File is too large (${formatBytes(selectedFile.size)}). Maximum allowed is ${formatBytes(MAX_FILE_SIZE)}.`); return; }
    setFile(selectedFile);
    if (selectedFile.type.startsWith("image/")) setImagePreview(URL.createObjectURL(selectedFile)); else setImagePreview(null);
  }

  function handleFileInputChange(e: React.ChangeEvent<HTMLInputElement>) { handleFileSelect(e.target.files?.[0] ?? null); e.target.value = ""; }
  const handleDrop = useCallback((e: React.DragEvent) => { e.preventDefault(); setDragOver(false); handleFileSelect(e.dataTransfer.files?.[0] ?? null); }, []);
  const handleDragOver = useCallback((e: React.DragEvent) => { e.preventDefault(); setDragOver(true); }, []);
  const handleDragLeave = useCallback((e: React.DragEvent) => { e.preventDefault(); setDragOver(false); }, []);

  async function handleUpload() {
    if (!courseId) return;
    if (!title.trim()) return setError("Please enter a page title.");
    if (!file) return setError("Please select a file to upload.");
    const loggedInUser = JSON.parse(localStorage.getItem("currentUser") || "{}");
    const tenantId = loggedInUser.tenantId || loggedInUser.tenant_id || "";
    if (!tenantId) { setError("Critical error: Session is missing business data. Please log out and log back in."); return; }
    setUploading(true); setUploadProgress(0); setError("");
    try {
      let storedFileType = file.type || "application/octet-stream";
      // Exact Office MIME per extension (the old code collapsed .pptx into
      // the legacy .ppt type — broke icons and the Office web viewer).
      for (const [ext, mime] of Object.entries(OFFICE_MIME)) {
        if (file.name.toLowerCase().endsWith(ext)) { storedFileType = mime; break; }
      }
      if (file.type.startsWith("image/")) storedFileType = "image/jpeg";

      setSyncWarning("");
      const fileUrl = await uploadMaterialFile(file, courseId, (p) => setUploadProgress(p));

      // The trainer's explicit Yes/No choice is stored on the material; the
      // trainee-side viewer must gate the Download button on this flag.
      const material: CourseMaterial = { id: crypto.randomUUID(), courseId, title: title.trim(), description: "", fileUrl, fileName: file.name, fileType: storedFileType, allowDownload, uploadedBy: currentUser.id, uploadedAt: new Date().toISOString(), presentationOrder: materials.length };

      // ONE awaited sync path: addMaterial = local write + single cloud push
      // (supabaseCourseSync v3 writes the doc-store course_materials shape,
      // so the row actually lands in the live table now).
      const res = await addMaterial(material);
      if (!res.ok) {
        const errText = String(res.error ?? "unknown error");
        setSyncWarning(isRlsError(errText)
          ? 'Saved on this device only — Supabase RLS is blocking the write. course_materials needs an INSERT policy for the "authenticated" role (the current policies only cover "anon").'
          : `Saved on this device only — cloud sync failed: ${errText}. It will retry automatically on your next visit to this page.`);
      }

      setTitle(""); setFile(null); setImagePreview(null); setAllowDownload(true); setUploadProgress(0);
      setMaterials(prev => [...prev, material].sort((a, b) => (a.presentationOrder ?? 0) - (b.presentationOrder ?? 0)));
    } catch (err) { console.error("Upload error:", err); setError(err instanceof Error ? err.message : "Upload failed."); } finally { setUploading(false); }
  }

  function handleItemDragStart(e: React.DragEvent, id: string) { setDraggedItemId(id); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", id); }
  function handleItemDragOver(e: React.DragEvent, id: string) { e.preventDefault(); if (draggedItemId && draggedItemId !== id) setDragOverItemId(id); }

  function handleItemDrop(e: React.DragEvent, targetId: string) {
    e.preventDefault();
    if (!draggedItemId || draggedItemId === targetId) { resetDragState(); return; }
    const newMaterials = [...materials];
    const draggedIndex = newMaterials.findIndex(m => m.id === draggedItemId);
    const targetIndex = newMaterials.findIndex(m => m.id === targetId);
    if (draggedIndex === -1 || targetIndex === -1) { resetDragState(); return; }

    const [reorderedItem] = newMaterials.splice(draggedIndex, 1);
    newMaterials.splice(targetIndex, 0, reorderedItem);

    saveNewOrder(newMaterials);
    resetDragState();
  }

  function moveItem(id: string, direction: 'up' | 'down') {
    const currentIndex = materials.findIndex(m => m.id === id);
    if (currentIndex === -1) return;

    const newIndex = direction === 'up' ? currentIndex - 1 : currentIndex + 1;
    if (newIndex < 0 || newIndex >= materials.length) return;

    const newMaterials = [...materials];
    const [movedItem] = newMaterials.splice(currentIndex, 1);
    newMaterials.splice(newIndex, 0, movedItem);

    saveNewOrder(newMaterials);
  }

  async function saveNewOrder(newMaterials: CourseMaterial[]) {
    const updatedMaterials = newMaterials.map((m, idx) => ({ ...m, presentationOrder: idx }));
    setMaterials(updatedMaterials);
    // ONE batched cloud request for the whole reorder.
    const res = await updateMaterials(updatedMaterials);
    if (!res.ok) {
      const errText = String(res.error ?? "unknown error");
      setSyncWarning(isRlsError(errText)
        ? 'Order saved on this device only — Supabase RLS is blocking the update. course_materials needs an UPDATE policy for the "authenticated" role.'
        : `Order saved on this device only — cloud sync failed: ${errText}`);
    }
  }

  function resetDragState() { setDraggedItemId(null); setDragOverItemId(null); }

  // ====================================================================
  // Toggle "Allow to download" for an existing material. The trainer picks
  // Yes/No per file; trainees can only download materials marked Yes. Uses
  // the same updateMaterials() path as the reorder, so it lands in Dexie and
  // the cloud doc-store row in one batched write.
  // ====================================================================
  async function setMaterialAllowDownload(id: string, next: boolean) {
    const updated = materials.map(m => (m.id === id ? { ...m, allowDownload: next } : m));
    setMaterials(updated);
    const res = await updateMaterials(updated);
    if (!res.ok) {
      const errText = String(res.error ?? "unknown error");
      setSyncWarning(isRlsError(errText)
        ? 'Download setting saved on this device only — Supabase RLS is blocking the update. course_materials needs an UPDATE policy for the "authenticated" role.'
        : `Download setting saved on this device only — cloud sync failed: ${errText}`);
    } else {
      setSyncWarning("");
    }
  }

  async function startLesson() {
    if (materials.length === 0) return alert("Please add at least one file to start the lesson.");
    if (!courseId) return;
    const loggedInUser = JSON.parse(localStorage.getItem("currentUser") || "{}");
    const tenantId = loggedInUser.tenantId;
    if (!tenantId) { alert("Session error. Please log out and log back in."); return; }
    setStartingLive(true);
    try {
      const firstMaterial = materials[0];
      // 1. LOCAL FIRST — the classroom opens instantly from Dexie, offline
      //    included; startLiveSession/startPresentation write the local rows.
      await startLiveSession(courseId, currentUser.id);
      await startPresentation(courseId, firstMaterial.id, currentUser.id);
      // 2. CLOUD — BEST-EFFORT: an offline sign-in (401) or a network error
      //    must never block the trainer from presenting.
      try {
        await supabase.from('live_session').delete().eq('course_id', courseId);
        const { error: sessionError } = await supabase.from('live_session').insert({ id: crypto.randomUUID(), tenant_id: tenantId, course_id: courseId, trainer_id: currentUser.id, active: true, started_at: new Date().toISOString(), created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
        if (sessionError) throw sessionError;
        await supabase.from('live_presentations').delete().eq('course_id', courseId);
        const { error: presError } = await supabase.from('live_presentations').insert({ id: crypto.randomUUID(), tenant_id: tenantId, course_id: courseId, started_by: currentUser.id, material_id: firstMaterial.id, current_page: 1, is_blackboard: false, blackboard_strokes: [], blackboard_lines: [], blackboard_labels: [], updated_at: new Date().toISOString() });
        if (presError) throw presError;
        setSyncWarning("");
      } catch (cloudErr: any) {
        console.warn("[lesson] Cloud live-session write failed (offline sign-in, network or RLS) — presenting from this device only:", cloudErr);
        const errText = String(cloudErr?.message ?? cloudErr ?? "");
        setSyncWarning(isRlsError(errText)
          ? 'Live session started on this device only — Supabase RLS is blocking the write. live_session / live_presentations need INSERT policies for the "authenticated" role.'
          : "Live session started on this device only — learners on other devices will see it once you are signed in online.");
      }
      navigate(`/trainer/live/${courseId}`);
    } catch (err: any) { console.error("Failed to start lesson:", err); alert("Something went wrong while trying to start the live session: " + (err.message || "Unknown")); } finally { setStartingLive(false); }
  }

  // ====================================================================
  // Delete: optimistic UI, then deleteMaterial() which records a tombstone,
  // removes the local row and deletes in the cloud — with automatic retry
  // of the cloud delete on the next load if it fails (offline / RLS).
  // ====================================================================
  async function removeMaterial(id: string) {
    // 1. INSTANTLY remove from the screen (Optimistic UI)
    setMaterials(prevMaterials => prevMaterials.filter(m => m.id !== id));

    try {
      // 2. Tombstone + local delete + cloud delete
      const res = await deleteMaterial(id);
      if (!res.ok) {
        const errText = String(res.error ?? "unknown error");
        setSyncWarning(isRlsError(errText)
          ? 'Deleted on this device, but Supabase RLS is blocking the cloud delete. course_materials needs a DELETE policy for the "authenticated" role.'
          : `Deleted on this device, but the cloud delete failed (${errText}). It will retry automatically — the item may briefly reappear on other devices.`);
      } else {
        setSyncWarning("");
      }
    } catch (err) {
      console.error("Local DB Delete Error:", err);
      await loadData(); // Restore UI if local delete failed
    }
  }

  useEffect(() => { return () => { if (imagePreview) URL.revokeObjectURL(imagePreview); }; }, [imagePreview]);

  const canUpload = !uploading && file !== null && title.trim() !== "";

  /* Yes/No segmented control for "Allow to download". Reused in the upload
     form (for the file being added) and on every row of the existing
     materials list (so the trainer can change it after upload too).
     drag-safe so it never starts a row reorder. */
  const renderDownloadToggle = (
    value: boolean,
    onPick: (v: boolean) => void,
    label?: string,
    disabled?: boolean,
  ) => (
    <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0, marginLeft: 10 }}>
      {label ? <span style={{ ...TS.label, fontSize: 12, color: C.textTertiary }}>{label}</span> : null}
      <div style={{ display: "inline-flex", borderRadius: 999, padding: 3, background: C.separatorLight, border: `1px solid ${C.separator}` }}>
        {([
          { val: true, label: "Yes" },
          { val: false, label: "No" },
        ] as const).map((opt) => {
          const active = value === opt.val;
          return (
            <button
              key={opt.label}
              type="button"
              disabled={disabled}
              onDragStart={(e) => e.preventDefault()}
              draggable={false}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => { e.stopPropagation(); if (!disabled) onPick(opt.val); }}
              title={opt.val ? "Trainees may download this file" : "Trainees can only view this file in the live session"}
              style={{
                padding: "5px 14px", borderRadius: 999, border: "none",
                background: active ? (opt.val ? C.green : C.red) : "transparent",
                color: active ? "#FFFFFF" : C.textTertiary,
                fontFamily: FONT, fontSize: 12.5, fontWeight: 600,
                cursor: disabled ? "not-allowed" : "pointer",
                opacity: disabled ? 0.5 : 1,
                transition: MOTION,
              }}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );

  return (
    <div style={{ minHeight: "100vh", background: C.bg, fontFamily: FONT, WebkitFontSmoothing: "antialiased", MozOsxFontSmoothing: "grayscale" }}>
      {/* MD3 top app bar — surface, business identity, tonal actions */}
      <div style={{ borderBottom: `1px solid ${C.separator}`, padding: "10px 20px", position: "sticky", top: 0, zIndex: 10, width: "100%", boxSizing: "border-box", background: "rgba(255,255,255,0.92)", backdropFilter: "blur(12px)", WebkitBackdropFilter: "blur(12px)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12, width: "100%" }}>
          <button onClick={() => navigate("/trainer")} style={{ background: "transparent", border: "none", color: C.textPrimary, cursor: "pointer", width: 40, height: 40, borderRadius: 999, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, transition: MOTION }} title="Back"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg></button>
          <div style={{ display: "flex", alignItems: "center", gap: 12, flex: 1, minWidth: 0 }}>
            {business?.logo ? (<img src={business.logo} alt={business.business_name || "Business"} style={{ width: 36, height: 36, borderRadius: 12, objectFit: "cover", flexShrink: 0 }} />) : (<div style={{ ...TS.h3, width: 36, height: 36, borderRadius: 12, background: C.medBlueBg, color: "#041E49", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 16, flexShrink: 0 }}>{(business?.business_name || "B").charAt(0).toUpperCase()}</div>)}
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ ...TS.h3, fontSize: 15, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{business?.business_name || "Business"}</div>
              {business?.phone && (<a href={`tel:${business.phone}`} style={{ ...TS.label, color: C.medBlue, textDecoration: "none", display: "inline-flex", alignItems: "center", gap: 4, marginTop: 2 }}><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" /></svg>{business.phone}</a>)}
            </div>
          </div>
          <button onClick={handleLogout} title="Logout" style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 40, height: 40, borderRadius: 999, background: C.redBg, border: "none", cursor: "pointer", color: C.red, flexShrink: 0, transition: MOTION }}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><polyline points="16 17 21 12 16 7" /><line x1="21" y1="12" x2="9" y2="12" /></svg></button>
        </div>
      </div>

      {/* BODY */}
      <div style={{ padding: "32px 24px 96px", width: "100%", maxWidth: 900, margin: "0 auto", boxSizing: "border-box" }}>
        <h1 style={{ ...TS.h1, margin: "0 0 28px" }}>{course?.name || "Lesson Builder"}</h1>

        <div style={{ ...TS.caption, margin: "0 0 10px 0", color: C.textTertiary }}>Add new page</div>
        <div style={{ background: C.card, borderRadius: 16, overflow: "hidden", border: `1px solid ${C.separator}`, width: "100%", boxSizing: "border-box", marginBottom: 24, boxShadow: ELEV_1 }}>
          <div style={{ display: "flex", alignItems: "center", padding: "16px 20px", borderBottom: `1px solid ${C.separatorLight}`, gap: 14 }}>
            <input style={{ ...TS.input, flex: 1, border: "none", outline: "none", background: "transparent" }} placeholder="Page title (e.g. Introduction Video)" value={title} onChange={e => setTitle(e.target.value)} disabled={uploading} />
          </div>
          <div onDrop={handleDrop} onDragOver={handleDragOver} onDragLeave={handleDragLeave} onClick={() => !uploading && fileInputRef.current?.click()} style={{ display: "flex", padding: 24, gap: 14, cursor: uploading ? "not-allowed" : "pointer", background: dragOver ? C.medBlueBg : "transparent", transition: "background 0.2s", flexDirection: "column", alignItems: "stretch" }}>
            <input ref={fileInputRef} type="file" style={{ display: "none" }} onChange={handleFileInputChange} accept=".pdf,.mp4,.mov,.webm,.mp3,.wav,.png,.jpg,.jpeg,.gif,.webp,.ppt,.pptx,.doc,.docx,.xls,.xlsx" disabled={uploading} />
            {file ? (
              <div style={{ display: "flex", alignItems: "center", gap: 14, width: "100%" }}>
                {imagePreview ? (<img src={imagePreview} alt="Preview" style={{ width: 48, height: 48, borderRadius: 12, objectFit: "cover" }} />) : (<div style={{ width: 48, height: 48, borderRadius: 12, background: getFileMeta(file.type).bg, color: getFileMeta(file.type).color, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 24 }}>{getFileMeta(file.type).icon}</div>)}
                <div style={{ flex: 1, minWidth: 0 }}><div style={{ ...TS.input, fontWeight: 500, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{file.name}</div><div style={{ ...TS.label, fontSize: 12, marginTop: 2, color: C.textTertiary }}>{formatBytes(file.size)} • {getFileMeta(file.type).label}</div></div>
                {!uploading && (<button onClick={(e) => { e.stopPropagation(); setFile(null); setImagePreview(null); }} style={{ width: 36, height: 36, borderRadius: 999, background: "transparent", border: "none", color: C.red, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", transition: MOTION }}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>)}
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: 16, textAlign: "center" }}>
                <div style={{ width: 52, height: 52, borderRadius: 999, background: dragOver ? C.medBlue : C.medBlueBg, color: dragOver ? "#FFFFFF" : C.medBlue, display: "flex", alignItems: "center", justifyContent: "center", marginBottom: 12, transition: "background 0.2s" }}><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg></div>
                <div style={{ ...TS.body, fontWeight: 500, color: dragOver ? C.medBlue : C.textPrimary }}>{dragOver ? "Drop file here" : "Tap to browse or drag a file"}</div>
                <div style={{ ...TS.label, fontSize: 12, marginTop: 4, color: C.textTertiary }}>PDF, Video, Audio, Image, PPT or Word • Max {formatBytes(MAX_FILE_SIZE)}</div>
              </div>
            )}
          </div>
          {/* Allow-to-download selector — trainer picks Yes/No per file.
              "No" means trainees may only view the file in the live session. */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 20px", borderTop: `1px solid ${C.separatorLight}`, gap: 14 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ ...TS.label, fontSize: 13, fontWeight: 600, color: C.textPrimary }}>Allow trainees to download</div>
              <div style={{ ...TS.label, fontSize: 11.5, marginTop: 3, color: C.textTertiary }}>If "No", trainees can only view this file during the live session.</div>
            </div>
            {renderDownloadToggle(allowDownload, setAllowDownload, undefined, uploading)}
          </div>
          {uploading && (<div style={{ padding: "0 20px 16px 20px" }}><div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6, ...TS.label, fontSize: 12, color: C.textTertiary }}><span>{file?.type.startsWith("image/") ? "Compressing image..." : "Uploading..."}</span><span>{uploadProgress}%</span></div><div style={{ height: 8, background: C.separatorLight, borderRadius: 999, overflow: "hidden" }}><div style={{ height: "100%", background: C.medBlue, borderRadius: 999, width: `${uploadProgress}%`, transition: "width 0.2s" }} /></div></div>)}
        </div>

        {error && (<div style={{ margin: "0 0 20px 0", padding: "14px 18px", background: C.redBg, borderRadius: 14, ...TS.body, fontSize: 14, color: C.red, display: "flex", alignItems: "center", gap: 10, border: `1px solid ${C.red}22` }}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>{error}</div>)}

        {syncWarning && (<div style={{ margin: "0 0 20px 0", padding: "14px 18px", background: C.orangeBg, borderRadius: 14, ...TS.body, fontSize: 14, color: C.orange, display: "flex", alignItems: "center", gap: 10, border: `1px solid ${C.orange}22` }}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>{syncWarning}</div>)}

        <div style={{ padding: "0 0 32px 0" }}>
          <button onClick={handleUpload} disabled={!canUpload} style={{ ...TS.input, width: "100%", padding: "16px 24px", background: canUpload ? C.medBlue : "#E9EEF6", color: canUpload ? "#FFFFFF" : C.textTertiary, border: "none", borderRadius: 999, fontSize: 15.5, fontWeight: 600, cursor: canUpload ? "pointer" : "not-allowed", transition: MOTION, boxShadow: canUpload ? "0 1px 3px rgba(11,87,208,0.3), 0 1px 2px rgba(11,87,208,0.2)" : "none" }}>{uploading ? "Processing..." : "+ Add to Lesson"}</button>
        </div>

        <div style={{ ...TS.caption, margin: "0 0 10px 0", color: C.textTertiary }}>Lesson pages ({materials.length}) — reorder</div>
        {materials.length === 0 ? (
          <div style={{ background: C.card, borderRadius: 16, padding: 48, textAlign: "center", ...TS.bodySm, fontSize: 15, color: C.textTertiary, border: `1px solid ${C.separatorLight}`, boxShadow: ELEV_1 }}>No files added yet. Add your first page above.</div>
        ) : (
          <div style={{ background: C.card, borderRadius: 16, overflow: "hidden", border: `1px solid ${C.separator}`, boxShadow: ELEV_1 }}>
            {materials.map((mat, index) => {
              const meta = getFileMeta(mat.fileType ?? "");
              const isDragging = draggedItemId === mat.id;
              const isDragOver = dragOverItemId === mat.id;
              // Legacy rows without an explicit flag default to downloadable
              // (the previous behaviour), so old materials don't flip to "No".
              const isDownloadable = mat.allowDownload !== false;
              return (
                <div key={mat.id} draggable onDragStart={(e) => handleItemDragStart(e, mat.id)} onDragOver={(e) => handleItemDragOver(e, mat.id)} onDrop={(e) => handleItemDrop(e, mat.id)} onDragEnd={resetDragState} style={{ display: "flex", alignItems: "center", padding: "16px 20px", borderBottom: index === materials.length - 1 ? "none" : `1px solid ${C.separatorLight}`, opacity: isDragging ? 0.4 : 1, background: isDragOver ? C.medBlueBg : "transparent", transition: "background 0.15s, opacity 0.15s" }}>

                  {/* Up/Down arrows (drag-free reorder) */}
                  <div style={{ display: "flex", flexDirection: "column", marginRight: 12, flexShrink: 0 }}>
                    <button
                      onClick={() => moveItem(mat.id, 'up')}
                      disabled={index === 0}
                      style={{ background: "transparent", border: "none", padding: 0, cursor: index === 0 ? "not-allowed" : "pointer", color: index === 0 ? C.separator : C.textTertiary, height: 14, display: "flex", alignItems: "center", justifyContent: "center", transition: MOTION }}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="18 15 12 9 6 15"/></svg>
                    </button>
                    <button
                      onClick={() => moveItem(mat.id, 'down')}
                      disabled={index === materials.length - 1}
                      style={{ background: "transparent", border: "none", padding: 0, cursor: index === materials.length - 1 ? "not-allowed" : "pointer", color: index === materials.length - 1 ? C.separator : C.textTertiary, height: 14, display: "flex", alignItems: "center", justifyContent: "center", marginTop: 2, transition: MOTION }}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
                    </button>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 14, flex: 1, minWidth: 0 }}>
                    <span style={{ ...TS.label, fontSize: 12, fontWeight: 600, width: 20, textAlign: "center", color: C.textTertiary }}>{index + 1}</span>
                    <div style={{ width: 40, height: 40, borderRadius: 12, background: meta.bg, color: meta.color, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20, flexShrink: 0 }}>{meta.icon}</div>
                    <div style={{ flex: 1, minWidth: 0 }}><div style={{ ...TS.input, fontWeight: 500, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{mat.title}</div><div style={{ ...TS.label, fontSize: 12, marginTop: 2, color: C.textTertiary }}>{meta.label} • {mat.fileName}</div></div>
                  </div>

                  {/* Allow-to-download Yes/No — trainer can change it any time.
                      Trainees see a Download button only when this is "Yes". */}
                  {renderDownloadToggle(
                    isDownloadable,
                    (v) => { if (v !== isDownloadable) setMaterialAllowDownload(mat.id, v); },
                    "Download",
                  )}

                  {/* Delete button: drag-safe, no blocking dialogs */}
                  <button
                    onDragStart={(e) => e.preventDefault()}
                    draggable={false}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      removeMaterial(mat.id);
                    }}
                    style={{ width: 36, height: 36, borderRadius: 999, background: "transparent", border: "none", color: C.red, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", opacity: 0.7, transition: MOTION, flexShrink: 0 }}
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {materials.length > 0 && (
          <div style={{ padding: "32px 0 0 0" }}>
            <button onClick={startLesson} disabled={startingLive} style={{ ...TS.input, width: "100%", padding: "16px 24px", background: startingLive ? "#E9EEF6" : C.green, color: startingLive ? C.textTertiary : "#FFFFFF", border: "none", borderRadius: 999, fontSize: 16, fontWeight: 600, cursor: startingLive ? "wait" : "pointer", display: "flex", alignItems: "center", justifyContent: "center", gap: 8, opacity: startingLive ? 0.7 : 1, transition: MOTION, boxShadow: startingLive ? "none" : "0 1px 3px rgba(20,108,46,0.3), 0 1px 2px rgba(20,108,46,0.2)" }}>
              {startingLive ? (
                <><span style={{ display: "inline-block", width: 20, height: 20, border: "2px solid rgba(255,255,255,0.3)", borderTopColor: "#fff", borderRadius: "50%", animation: "um-spin 0.8s linear infinite" }} />Starting Live Session...</>
              ) : (
                <><svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>Start Live Session</>
              )}
            </button>
            <style>{`@keyframes um-spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }`}</style>
          </div>
        )}
      </div>
    </div>
  );
}

