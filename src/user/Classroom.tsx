// src/trainee/Classroom.tsx
// v2 — Material You (MD3) restyle + doc-store database fixes. The material
// reads (Download Center list, resolveMaterial, loadMaterial) now map the
// LIVE doc-store course_materials table ({ id, tenant_id, course_id, data
// jsonb, updated_at }): the old flat select (file_name, file_type,
// presentation_order) referenced columns that do not exist, so the fetch
// answered 400 and the file list / presentation stayed empty.
import { useEffect, useRef, useState } from "react";
import { useParams, useNavigate } from "react-router-dom";
import type { CourseMaterial, LivePresentation, Stroke } from "../types";
import LiveClassView from "../components/LiveClassView";
import DrawingBlackboard from "../components/DrawingBlackboard";
import ClassChat from "../components/ClassChat";
import DownloadCenter, { type DownloadFileMeta, type ResolvedMaterial } from "../components/DownloadCenter";
import MediaHelpModal, { type MediaProblem } from "../components/MediaHelpModal";
import { probeDevice } from "../utils/mediaPermissions";
import { useDaily, useDailyEvent, DailyAudio } from "@daily-co/daily-react";
import { supabase } from "../auth/supabase";
import { db } from "../database/db";
import { getMaterialById, getCourseMaterials } from "../database/materialDB";
import { getLivePresentation, updatePresentation } from "../database/livePresentationDB";
import { getLiveSession } from "../database/liveSessionDB";

/* Material Design 3 (Material You) light scheme — same tokens as
   CourseManagement / UploadMaterials. */
const C = {
  bg: "#F8FAFD", card: "#FFFFFF", separator: "#E1E6ED", medBlue: "#0B57D0", medBlueBg: "#D3E3FD",
  red: "#B3261E", redBg: "#F9DEDC", orange: "#B06000", orangeBg: "#FEF7E0",
  green: "#146C2E", greenBg: "#E6F4EA", purple: "#6750A4", purpleBg: "#EADDFF",
  onSurface: "#1F1F1F", onSurfaceVariant: "#444746", surfaceVariant: "#E9EEF6", inverseSurface: "#2D2F31",
};
const FONT = "'Google Sans', 'Roboto', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

interface MaterialFile { id: string; fileName: string; fileType: string; }

/* course_materials is doc-store shaped — { id, tenant_id, course_id, data
   jsonb, updated_at } — the material itself lives in row.data (written
   there by supabaseCourseSync v3). Legacy flat rows are still tolerated.
   The old flat mapper read title/file_name/file_type from columns that do
   not exist, so every cloud row mapped to "Untitled" with no file URL. */
function mapMaterialRow(m: Record<string, unknown>): CourseMaterial {
  const row = m as any;
  const src: any =
    row && typeof row === "object" && row.data && typeof row.data === "object" && !row.title
      ? row.data
      : row;
  return {
    id: String(src.id ?? row.id ?? ""),
    courseId: String(src.courseId ?? src.course_id ?? row.course_id ?? ""),
    tenantId: String(src.tenantId ?? src.tenant_id ?? row.tenant_id ?? ""),
    title: String(src.title ?? "Untitled"),
    description: String(src.description ?? ""),
    fileUrl: String(src.fileUrl ?? src.file_data ?? src.file_url ?? ""),
    fileName: String(src.fileName ?? src.file_name ?? src.title ?? "Untitled"),
    fileType: String(src.fileType ?? src.file_type ?? "application/octet-stream"),
    allowDownload: (src.allowDownload ?? src.allow_download) ?? true,
    uploadedBy: String(src.uploadedBy ?? src.uploaded_by ?? ""),
    uploadedAt: String(src.uploadedAt ?? src.uploaded_at ?? src.created_at ?? ""),
    isPresentation: (src.isPresentation ?? src.is_presentation) ?? false,
    presentationOrder: Number(src.presentationOrder ?? src.presentation_order ?? 0) || 0,
  };
}

async function cacheAvatarImage(userId: string, url: string) {
  try {
    if (!url) return;
    if (url.startsWith("data:")) { localStorage.setItem(`cachedAvatar_${userId}`, url); localStorage.setItem(`cachedAvatarUrl_${userId}`, url); return; }
    if (localStorage.getItem(`cachedAvatarUrl_${userId}`) === url) return;
    const res = await fetch(url, { cache: "force-cache" });
    if (!res.ok) return;
    const blob = await res.blob();
    if (blob.size > 1_000_000) return;
    const dataUrl = await new Promise<string | null>((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result as string);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
    if (dataUrl) {
      localStorage.setItem(`cachedAvatar_${userId}`, dataUrl);
      localStorage.setItem(`cachedAvatarUrl_${userId}`, url);
    }
  } catch {}
}

// Daily room URLs resolved from Supabase (see getDailyRoomUrl). Kept per
// page load so a URL updated in the DB is picked up on the next reload.
const dailyRoomCache = new Map<string, string>();
// Per-course warning set: fixing one course must NOT silence the warning for
// the next. The old `let dailyRoomWarned = false` fired once per page load
// total, so after the first broken course every other broken course failed
// silently — exactly the "audio/video just stopped, no clue why" symptom.
const dailyRoomWarned = new Set<string>();

export default function Classroom() {
  const { courseId } = useParams();
  const navigate = useNavigate();

  const [presentation, setPresentation] = useState<CourseMaterial | null>(null);
  const [liveState, setLiveState] = useState<LivePresentation | null>(null);
  const [isLive, setIsLive] = useState(false);
  const [hasRaisedHand, setHasRaisedHand] = useState(false);
  const [isBlackboardMode, setIsBlackboardMode] = useState(false);
  const [dbUser, setDbUser] = useState<any>(null);
  const [dbUserAvatar, setDbUserAvatar] = useState<string | null>(null);
  const [isChatOpen, setIsChatOpen] = useState(true);
  const [isVideoExpanded, setIsVideoExpanded] = useState(false);
  const [courseFiles, setCourseFiles] = useState<MaterialFile[]>([]);

  // Business identity for the app bar (offline-first)
  const [bizName, setBizName] = useState("");
  const [bizPhone, setBizPhone] = useState("");

  const daily = useDaily();
  const [isMicOn, setIsMicOn] = useState(false);
  const [isCamOn, setIsCamOn] = useState(false);
  const [isVoiceJoined, setIsVoiceJoined] = useState(false);
  const [hasMicPermission, setHasMicPermission] = useState(false);
  const [hasCamPermission, setHasCamPermission] = useState(false);
  const [audioError, setAudioError] = useState(false);
  const [trainerVideoTrack, setTrainerVideoTrack] = useState<MediaStreamTrack | null>(null);
  const [localVideoTrack, setLocalVideoTrack] = useState<MediaStreamTrack | null>(null);
  /* ── Screen-share receive (Teams-style) ── When the trainer shares their
     screen, Daily delivers the remote screen track here. We wrap it in a
     MediaStream and hand it to LiveClassView via screenShareStream so the
     class sees the trainer's screen in the content pane (instead of the
     file LiveClass can't render). isHost is always false on this side, so
     the trainee never sees Share/Stop controls — only the live share. */
  const [trainerScreenStream, setTrainerScreenStream] = useState<MediaStream | null>(null);
  const trainerScreenTrackRef = useRef<MediaStreamTrack | null>(null);
  // Guards against double-join races (StrictMode mounts the auto-join effect twice)
  const joiningRef = useRef(false);

  const [mediaProblem, setMediaProblem] = useState<MediaProblem | null>(null);

  const [downloadOpen, setDownloadOpen] = useState(false);
  const [autoDownloadId, setAutoDownloadId] = useState<string | null>(null);

  // Sync hardening: lastMaterialIdRef tracks which material is currently shown
  // so we never re-download the full file (file_data can be megabytes) on
  // every realtime event / poll tick while the trainer draws or turns pages.
  // offlineWarnedRef keeps the polling fallback from spamming the console
  // with the same offline warning every 5 seconds.
  const lastMaterialIdRef = useRef<string>("");
  const offlineWarnedRef = useRef(false);

  useDailyEvent("track-started", (event: any) => {
    if (event.participant?.local && event.track?.kind === "video") setLocalVideoTrack(event.track as MediaStreamTrack);
    if (!event.participant?.local && event.track?.kind === "video") setTrainerVideoTrack(event.track as MediaStreamTrack);
    // Screen share (Teams-style): the trainer broadcasts a screen track;
    // Daily delivers it with track.kind === "screen". Wrap it in a
    // MediaStream for LiveClassView so the class sees the trainer's screen
    // in the content pane — the file LiveClass can't open inline is shown
    // from its native app on the trainer's machine, mirrored to everyone.
    if (!event.participant?.local && (event.track?.kind === "screen" || event.track?.screenTrack)) {
      const track = event.track as MediaStreamTrack;
      trainerScreenTrackRef.current = track;
      setTrainerScreenStream(new MediaStream([track]));
    }
    // Audio proof lines: remote = the trainer's voice ARRIVED (DailyAudio
    // renders it — you should hear them now); local = your own mic is live.
    // Without these, "I hear nobody" was indistinguishable from "no audio
    // track ever arrived" — both were silent.
    if (event.track?.kind === "audio") {
      if (event.participant?.local) console.log("[Classroom] your mic audio track started — you are transmitting");
      else console.log("[Classroom] remote audio track started — you should hear them now");
    }
  });
  useDailyEvent("track-stopped", (event: any) => {
    if (event.participant?.local && event.track?.kind === "video") setLocalVideoTrack(null);
    if (!event.participant?.local && event.track?.kind === "video") setTrainerVideoTrack(null);
    // Trainer stopped sharing (or ended the call): drop the screen stream
    // so LiveClassView returns to its normal placeholder/file rendering.
    if (!event.participant?.local && (event.track?.kind === "screen" || event.track?.screenTrack)) {
      trainerScreenTrackRef.current = null;
      setTrainerScreenStream(null);
    }
  });

  /* Chrome/Safari block UNMUTED audio autoplay until the page has seen a
     user gesture, while MUTED video autoplay is always allowed. The trainee
     side is the exact victim: the classroom AUTO-JOINS Daily when the class
     goes live, with no click — so the trainer's video tile renders (muted
     video autoplay is allowed) while DailyAudio's <audio> elements stay
     paused (unmuted audio autoplay is blocked). On every later
     pointer/key interaction we re-play() all audio elements so remote audio
     un-silences itself; play() on an already-playing element is a no-op. */
  useEffect(() => {
    const unlockAudioPlayback = () => {
      document.querySelectorAll("audio").forEach((el) => { el.play().catch(() => {}); });
    };
    window.addEventListener("pointerdown", unlockAudioPlayback);
    window.addEventListener("keydown", unlockAudioPlayback);
    return () => { window.removeEventListener("pointerdown", unlockAudioPlayback); window.removeEventListener("keydown", unlockAudioPlayback); };
  }, []);

  useEffect(() => {
    const localUser = JSON.parse(localStorage.getItem("currentUser") || "{}");
    if (!localUser.id || localUser.role !== "trainee") { return; }
    setDbUser(localUser);

    const fetchUserAvatar = async () => {
      const cached = localStorage.getItem(`cachedAvatar_${localUser.id}`);
      let cachedProfile: any = null;
      try { cachedProfile = JSON.parse(localStorage.getItem(`cachedProfile_${localUser.id}`) || "null"); } catch {}
      if (cached || cachedProfile?.avatar_url || localUser.profilePic) {
        setDbUserAvatar(cached || cachedProfile?.avatar_url || localUser.profilePic);
      }
      try {
        const { data } = await supabase.from("profile_settings").select("avatar_url").eq("user_id", localUser.id).maybeSingle();
        if (data?.avatar_url) {
          setDbUserAvatar(data.avatar_url);
          localStorage.setItem(`cachedProfile_${localUser.id}`, JSON.stringify({ id: localUser.id, username: localUser.username, role: localUser.role, avatar_url: data.avatar_url }));
          cacheAvatarImage(localUser.id, data.avatar_url);
        } else {
          const { data: u } = await supabase.from("users").select("profile_pic").eq("id", localUser.id).maybeSingle();
          if (u?.profile_pic) { setDbUserAvatar(u.profile_pic); cacheAvatarImage(localUser.id, u.profile_pic); }
          else if (localUser.profilePic) { setDbUserAvatar(localUser.profilePic); cacheAvatarImage(localUser.id, localUser.profilePic); }
          else if (!cached) { setDbUserAvatar(null); }
        }
      } catch {}
    };
    fetchUserAvatar();

    const handleAttendance = async () => {
      if (courseId) {
        const existing = await db.activeAttendances.where({ userId: localUser.id, courseId }).first();
        if (!existing) {
          await db.activeAttendances.put({ userId: localUser.id, courseId, tenantId: localUser.tenantId, id: crypto.randomUUID() } as any);
          await supabase.from("active_attendances").insert({ id: crypto.randomUUID(), user_id: localUser.id, course_id: courseId, tenant_id: localUser.tenantId });
        }
      }
    };
    handleAttendance();

    const handleBeforeUnload = () => {
      localStorage.removeItem("activeAttendanceCourseId");
      // FIX: rows are keyed by a random UUID, so delete by the userId index —
      // delete(localUser.id) silently removed nothing.
      db.activeAttendances.where("userId").equals(localUser.id).delete();
      supabase.from("active_attendances").delete().eq("user_id", localUser.id).eq("course_id", courseId || "").then(() => {});
      supabase.from("raised_hands").delete().eq("user_id", localUser.id).eq("course_id", courseId || "").then(() => {});
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      // FIX: rows are keyed by a random UUID, so delete by the userId index —
      // delete(localUser.id) silently removed nothing.
      db.activeAttendances.where("userId").equals(localUser.id).delete();
      supabase.from("active_attendances").delete().eq("user_id", localUser.id).eq("course_id", courseId || "").then(() => {});
      supabase.from("raised_hands").delete().eq("user_id", localUser.id).eq("course_id", courseId || "").then(() => {});
    };
  }, [courseId]);

  useEffect(() => {
    if (!courseId) return;
    let cancelled = false;
    const fetchCourseFiles = async () => {
      // 1. localStorage cache — instant paint.
      try { const cached = JSON.parse(localStorage.getItem(`localClassroomFiles_${courseId}`) || "[]"); if (!cancelled && Array.isArray(cached) && cached.length > 0) setCourseFiles(cached); } catch {}
      // 2. Local Dexie (offline-first) — fills the list even with no cache
      //    and no network; getCourseMaterials sorts by presentation order.
      try {
        const local = await getCourseMaterials(courseId);
        if (!cancelled && local.length > 0) {
          setCourseFiles(local.map((m) => ({ id: m.id, fileName: m.fileName || "File", fileType: m.fileType || "" })));
        }
      } catch { /* table may not exist yet */ }
      // 3. Cloud merge — doc-store rows: select("*") and map from data
      //    jsonb. NO .order() and NO flat columns (file_name, file_type,
      //    presentation_order are not real columns of the live table — the
      //    old select made this fetch answer 400, so the Download Center
      //    never filled). Sorting happens locally after the mapping.
      try {
        const { data } = await supabase.from("course_materials").select("*").eq("course_id", courseId);
        if (!cancelled && data && data.length > 0) {
          const files: MaterialFile[] = (data as Record<string, unknown>[])
            .map((m) => mapMaterialRow(m))
            .sort((a, b) => (a.presentationOrder ?? 0) - (b.presentationOrder ?? 0))
            .map((m) => ({ id: m.id, fileName: m.fileName || "File", fileType: m.fileType || "" }));
          setCourseFiles(files);
          localStorage.setItem(`localClassroomFiles_${courseId}`, JSON.stringify(files));
        }
      } catch (e) {}
    };
    fetchCourseFiles();
    return () => { cancelled = true; };
  }, [courseId]);

  // Business name + phone for the app bar — hydrate from localStorage instantly,
  // then refresh from Supabase (same pattern as FormsHome / FormFiller / ProfileSettings).
  useEffect(() => {
    try {
      const local = JSON.parse(localStorage.getItem("localBusinessSettings") || "null");
      if (local?.businessName) setBizName(local.businessName);
      if (local?.phone) setBizPhone(local.phone);
    } catch {}
    const loadBiz = async () => {
      const savedUser = JSON.parse(localStorage.getItem("currentUser") || "{}");
      const tId = savedUser.tenantId || savedUser.tenant_id || localStorage.getItem("activeTenantId");
      if (!tId) return;
      try {
        const { data: s } = await supabase.from("business_settings").select("business_name, phone").eq("tenant_id", tId).maybeSingle();
        if (s) { if (s.business_name) setBizName(s.business_name); if (s.phone) setBizPhone(s.phone); return; }
        const { data: t } = await supabase.from("tenants").select("business_name, phone").eq("id", tId).maybeSingle();
        if (t) { if (t.business_name) setBizName(t.business_name); if (t.phone) setBizPhone(t.phone); }
      } catch { /* offline — local values already shown */ }
    };
    loadBiz();
  }, []);

  async function resolveMaterial(file: DownloadFileMeta): Promise<ResolvedMaterial | null> {
    let mat: any = null;
    try { mat = await db.materials.get(file.id); } catch {}
    if (!mat || !mat.fileUrl) {
      // Doc-store row: the material lives in data jsonb (the old flat
      // mapping produced "Untitled" + empty URL, breaking downloads).
      try {
        const { data } = await supabase.from("course_materials").select("*").eq("id", file.id).maybeSingle();
        if (data) { mat = mapMaterialRow(data as Record<string, unknown>); await db.materials.put(mat); }
      } catch {}
    }
    if (!mat) return null;
    return { fileName: mat.fileName || mat.title || "download", fileType: mat.fileType || "application/octet-stream", fileUrl: mat.fileUrl || "", allowDownload: mat.allowDownload ?? true };
  }

  // Daily room resolution without the legacy Render backend (the Render
  // service is being phased out and its domain no longer resolves).
  // Priority: per-course URL stored in Supabase (courses.daily_room_url —
  // a REAL column of the live courses table), then a global
  // VITE_DAILY_ROOM_URL fallback from .env.
  async function getDailyRoomUrl() {
    if (!courseId) return null;
    const cached = dailyRoomCache.get(courseId);
    if (cached) return cached;

    // 1. Per-course URL from Supabase. We now CAPTURE the error — the old
    //    code destructured only `data` and swallowed the error, so an RLS
    //    denial, a missing daily_room_url column, or (the usual cause right
    //    after a course_id UUID change) a row that exists but has no room
    //    URL all looked identical: silent null. That made "audio/video
    //    stopped working after I changed the course UUID" impossible to
    //    diagnose from the console.
    let data: any = null, error: any = null;
    try {
      ({ data, error } = await supabase
        .from("courses")
        .select("daily_room_url")
        .eq("id", courseId)
        .maybeSingle());
    } catch (e) {
      console.error(`[Classroom] courses lookup threw for ${courseId}:`, e);
    }
    if (error) {
      console.error(`[Classroom] courses.daily_room_url lookup failed for ${courseId}:`, error.message, error.code ?? "");
    } else if (!data) {
      // .maybeSingle() returns null when no row matches — i.e. the courseId
      // in the URL bar points at no courses row. This is THE signature of a
      // course_id UUID change that was not propagated to the courses table
      // (or to its child rows). See fix_course_uuid_migration.sql.
      console.warn(`[Classroom] No courses row for id=${courseId} — the course_id UUID matches no row. Run fix_course_uuid_migration.sql to re-link it.`);
    }
    const url = ((data as any)?.daily_room_url as string) || "";
    if (url) { dailyRoomCache.set(courseId, url); return url; }

    // 2. Global .env fallback — keeps audio/video alive while you migrate
    //    the course row. NOT cached, so a DB fix is picked up on the next
    //    mic/cam toggle without a page reload.
    const envUrl = (import.meta.env as any).VITE_DAILY_ROOM_URL || "";
    if (envUrl) {
      if (!dailyRoomWarned.has(courseId)) {
        dailyRoomWarned.add(courseId);
        console.warn(`[Classroom] courses.${courseId} has no daily_room_url — falling back to VITE_DAILY_ROOM_URL. Set the per-course URL with the migration SQL so each class lands in its own room.`);
      }
      return envUrl;
    }

    // 3. Nothing configured — print the exact SQL to run. Per-course so
    //    fixing one course doesn't silence the warning for the next.
    if (!dailyRoomWarned.has(courseId)) {
      dailyRoomWarned.add(courseId);
      console.warn(`[Classroom] No Daily room for course ${courseId}.\nFix in SQL:\n  UPDATE courses SET daily_room_url = 'https://YOURDOMAIN.daily.co/ROOM' WHERE id = '${courseId}';\nor set VITE_DAILY_ROOM_URL in .env.\nVoice/video stay off until then; slides & blackboard still work.`);
    }
    return null;
  }

  async function joinAudio() {
    if (!daily || joiningRef.current) return;
    const roomUrl = await getDailyRoomUrl();
    if (!roomUrl) return;
    joiningRef.current = true;
    try {
      if (daily.participants()?.local) { setIsVoiceJoined(true); return; }
      // startAudioOff + startVideoOff: acquire NOTHING at join time. This
      // join runs automatically (no user gesture) when the class goes live —
      // grabbing the mic there fired a permission prompt nobody clicked
      // "allow" on, and a denied prompt made every later setLocalAudio(true)
      // fail inside a silent catch (e) {}. The mic is now requested only on
      // a deliberate toggle (probeDevice handles the prompt with a real
      // gesture). If the installed daily-js ignores these join flags, the
      // setLocalAudio/Video(false) calls below still mute both — zero risk.
      await daily.join({ url: roomUrl, startAudioOff: true, startVideoOff: true });
      await daily.setLocalAudio(false); await daily.setLocalVideo(false);
      setIsVoiceJoined(true); setAudioError(false);
      console.log("[Classroom] Daily joined — room:", roomUrl);
    }
    catch (e) { console.warn("[Classroom] Daily join failed — check the room exists in your Daily dashboard:", roomUrl, e); setAudioError(true); }
    finally { joiningRef.current = false; }
  }

  useEffect(() => {
    if (isLive && daily && !isVoiceJoined && !audioError && !joiningRef.current) {
      joiningRef.current = true; // block the second StrictMode mount from double-joining
      const autoJoinRoom = async () => {
        let roomUrl: string | null = null;
        try {
          roomUrl = await getDailyRoomUrl();
          if (!roomUrl) return;
          if (daily.participants()?.local) { setIsVoiceJoined(true); return; } // already in the meeting
          await daily.join({ url: roomUrl, startAudioOff: true, startVideoOff: true });
          await daily.setLocalAudio(false); await daily.setLocalVideo(false);
          setIsVoiceJoined(true);
          console.log("[Classroom] Daily auto-joined — room:", roomUrl);
        }
        catch (e) { console.warn("[Classroom] Daily auto-join failed — check the room exists in your Daily dashboard:", roomUrl, e); setAudioError(true); }
        finally { joiningRef.current = false; }
      };
      autoJoinRoom();
    }
  }, [isLive, daily, isVoiceJoined, audioError]);

  useEffect(() => {
    if (!courseId) return;
    // disposed marks an intentional teardown (StrictMode double-mount in dev,
    // or leaving the classroom). The CLOSED status that fires right after our
    // own removeChannel() is expected — not a network failure — so we don't
    // log it as one.
    let disposed = false;
    // Cache-first material loader: show the locally cached copy instantly and
    // only hit Supabase when we don't have the file yet. Cloud rows are
    // doc-store shaped — mapMaterialRow reads the material out of data jsonb.
    const loadMaterial = async (materialId: string) => {
      try {
        const cachedMat = await db.materials.get(materialId);
        if (cachedMat && cachedMat.fileUrl) { setPresentation(cachedMat); return; }
        const { data: mat } = await supabase.from("course_materials").select("*").eq("id", materialId).maybeSingle();
        if (mat) {
          const mappedMat = mapMaterialRow(mat as Record<string, unknown>);
          setPresentation(mappedMat);
          await db.materials.put(mappedMat);
        }
      } catch {}
    };
    const fetchLiveData = async () => {
      const localSess = await getLiveSession(courseId);
      if (localSess) setIsLive(localSess.active);
      const localPres = await getLivePresentation(courseId);
      if (localPres) { setLiveState(localPres); setIsBlackboardMode(localPres.isBlackboard ?? false); if (localPres.materialId) { const localMat = await getMaterialById(localPres.materialId); if (localMat && localMat.fileUrl) { setPresentation(localMat); lastMaterialIdRef.current = localPres.materialId; } } }
      try {
        const me = dbUser || JSON.parse(localStorage.getItem("currentUser") || "{}");
        if (me?.id) {
          try { const { data: perm } = await supabase.from("allowed_speakers").select("can_audio, can_video, allowed").eq("user_id", me.id).eq("course_id", courseId).maybeSingle(); setHasMicPermission(perm ? ((perm as any).can_audio ?? (perm as any).allowed ?? false) : false); setHasCamPermission(perm ? ((perm as any).can_video ?? false) : false); } catch {}
        }
        const { data: liveSess } = await supabase.from("live_session").select("*").eq("course_id", courseId).maybeSingle();
        if (liveSess) { setIsLive(liveSess.active); await db.liveSessions.put({ id: liveSess.id, courseId, active: liveSess.active, trainerId: liveSess.trainer_id, startedAt: liveSess.startedAt, updatedAt: liveSess.updatedAt, createdAt: liveSess.created_at, tenantId: liveSess.tenant_id }); }
        const { data: livePres } = await supabase.from("live_presentations").select("*").eq("course_id", courseId).maybeSingle();
        if (livePres) {
          const mappedPres = { id: livePres.id, courseId: livePres.course_id, materialId: livePres.material_id || "", isBlackboard: livePres.is_blackboard ?? false, blackboardStrokes: (livePres.blackboard_strokes as Stroke[]) || [], blackboardLines: (livePres.blackboard_lines as string[]) || [], blackboardLabels: (livePres.blackboard_labels as any[]) || [], currentPage: livePres.current_page ?? 1, tenantId: livePres.tenant_id, startedBy: livePres.started_by, updatedAt: livePres.updated_at };
          setLiveState(mappedPres); setIsBlackboardMode(mappedPres.isBlackboard); await updatePresentation(mappedPres);
          if (mappedPres.materialId) { if (mappedPres.materialId !== lastMaterialIdRef.current) { lastMaterialIdRef.current = mappedPres.materialId; await loadMaterial(mappedPres.materialId); } }
          else { setPresentation(null); lastMaterialIdRef.current = ""; }
        } else { setLiveState(null); setIsBlackboardMode(false); setPresentation(null); lastMaterialIdRef.current = ""; }
      } catch (err) { if (!offlineWarnedRef.current) { console.warn("Offline: Using local live data"); offlineWarnedRef.current = true; } }
    };
    fetchLiveData();
    const channel = supabase.channel(`learner-classroom-${courseId}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "live_presentations", filter: `course_id=eq.${courseId}` }, async (payload: any) => {
        if (payload.eventType === "DELETE") { setLiveState(null); setPresentation(null); setIsBlackboardMode(false); lastMaterialIdRef.current = ""; await db.livePresentations.delete(payload.old.id); return; }
        const newPres = payload.new;
        const mappedPres = { id: newPres.id, courseId: newPres.course_id, materialId: newPres.material_id || "", isBlackboard: newPres.is_blackboard ?? false, blackboardStrokes: (newPres.blackboard_strokes as Stroke[]) || [], blackboardLines: (newPres.blackboard_lines as string[]) || [], blackboardLabels: (newPres.blackboard_labels as any[]) || [], currentPage: newPres.current_page ?? 1, tenantId: newPres.tenant_id, startedBy: newPres.started_by, updatedAt: newPres.updated_at };
        setLiveState(mappedPres); setIsBlackboardMode(mappedPres.isBlackboard); await updatePresentation(mappedPres);
        if (mappedPres.materialId) { if (mappedPres.materialId !== lastMaterialIdRef.current) { lastMaterialIdRef.current = mappedPres.materialId; await loadMaterial(mappedPres.materialId); } }
        else { setPresentation(null); lastMaterialIdRef.current = ""; }
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "live_session", filter: `course_id=eq.${courseId}` }, fetchLiveData)
      .on("postgres_changes", { event: "*", schema: "public", table: "raised_hands", filter: `course_id=eq.${courseId}` }, (payload: any) => { if (payload.new?.user_id === dbUser?.id) setHasRaisedHand(true); if (payload.old?.user_id === dbUser?.id) setHasRaisedHand(false); })
      .on("postgres_changes", { event: "*", schema: "public", table: "allowed_speakers", filter: `course_id=eq.${courseId}` }, (payload: any) => {
        const mine = payload.new?.user_id === dbUser?.id || payload.old?.user_id === dbUser?.id; if (!mine) return;
        const deleted = payload.eventType === "DELETE" || !payload.new;
        const canAudio = deleted ? false : (payload.new.can_audio ?? payload.new.allowed ?? false);
        const canVideo = deleted ? false : (payload.new.can_video ?? false);
        setHasMicPermission(canAudio); setHasCamPermission(canVideo);
        if (!canAudio) setHasRaisedHand(false);
        if (!canAudio && daily && isVoiceJoined) { try { daily.setLocalAudio(false); } catch (e) { console.warn("[Classroom] remote mic revoke failed:", e); } setIsMicOn(false); }
        if (!canVideo && daily && isVoiceJoined) { try { daily.setLocalVideo(false); } catch (e) { console.warn("[Classroom] remote cam revoke failed:", e); } setIsCamOn(false); }
      })
      .subscribe((status: string) => {
        if (status === "SUBSCRIBED") { offlineWarnedRef.current = false; console.log("[Classroom] Realtime connected"); fetchLiveData(); }
        else if (!disposed && (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED")) console.warn(`[Classroom] Realtime ${status} — using polling fallback`);
      });
    // Polling fallback — the safety net for classroom sync. If realtime is
    // unavailable (tables missing from the supabase_realtime publication,
    // socket drops, phone sleeping), trainees still see the live class within
    // a few seconds — and instantly when they return to the tab.
    const pollTimer = window.setInterval(() => { if (document.visibilityState === "visible") fetchLiveData(); }, 5000);
    const onVisible = () => { if (document.visibilityState === "visible") fetchLiveData(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => { disposed = true; window.clearInterval(pollTimer); document.removeEventListener("visibilitychange", onVisible); window.removeEventListener("focus", onVisible); supabase.removeChannel(channel); };
  }, [courseId, dbUser?.id]);

  async function toggleMic() {
    if (!daily) return;
    if (!isVoiceJoined) {
      await joinAudio();
      if (!hasMicPermission) { setMediaProblem({ kind: "locked", device: "mic" }); return; }
      const probe = await probeDevice("audio"); if (probe !== "ok") { setMediaProblem({ kind: probe, device: "mic" }); return; }
      try {
        await daily.setLocalAudio(true);
        // Trust the CALL OBJECT, not the optimistic boolean: the button only
        // turns green if Daily confirms the mic is on, and every failure is
        // a console line — the old silent catch (e) {} made a denied/failed
        // mic look like a working one.
        const nowOn = typeof daily.localAudio === "function" ? daily.localAudio() : true;
        if (nowOn !== true) console.warn("[Classroom] mic enable did not stick — Daily reports audio:", nowOn);
        setIsMicOn(nowOn === true);
      } catch (e) { console.warn("[Classroom] setLocalAudio failed:", e); }
      return;
    }
    if (!hasMicPermission && !isMicOn) { setMediaProblem({ kind: "locked", device: "mic" }); return; }
    if (!isMicOn) { const probe = await probeDevice("audio"); if (probe !== "ok") { setMediaProblem({ kind: probe, device: "mic" }); return; } }
    try {
      const n = !isMicOn;
      await daily.setLocalAudio(n);
      const nowOn = typeof daily.localAudio === "function" ? daily.localAudio() : n;
      if (nowOn !== n) console.warn(`[Classroom] mic toggle did not stick — setLocalAudio(${n}) but Daily reports audio=${String(nowOn)}`);
      setIsMicOn(nowOn === true);
    } catch (e) { console.warn("[Classroom] setLocalAudio failed:", e); }
  }

  async function toggleCam() {
    if (!daily) return;
    if (!isVoiceJoined) {
      await joinAudio();
      if (!hasCamPermission) { setMediaProblem({ kind: "locked", device: "cam" }); return; }
      const probe = await probeDevice("video"); if (probe !== "ok") { setMediaProblem({ kind: probe, device: "cam" }); return; }
      try {
        await daily.setLocalVideo(true);
        const nowOn = typeof daily.localVideo === "function" ? daily.localVideo() : true;
        if (nowOn !== true) console.warn("[Classroom] cam enable did not stick — Daily reports video:", nowOn);
        setIsCamOn(nowOn === true);
      } catch (e) { console.warn("[Classroom] setLocalVideo failed:", e); }
      return;
    }
    if (!hasCamPermission && !isCamOn) { setMediaProblem({ kind: "locked", device: "cam" }); return; }
    if (!isCamOn) { const probe = await probeDevice("video"); if (probe !== "ok") { setMediaProblem({ kind: probe, device: "cam" }); return; } }
    try {
      const n = !isCamOn;
      await daily.setLocalVideo(n);
      const nowOn = typeof daily.localVideo === "function" ? daily.localVideo() : n;
      if (nowOn !== n) console.warn(`[Classroom] cam toggle did not stick — setLocalVideo(${n}) but Daily reports video=${String(nowOn)}`);
      setIsCamOn(nowOn === true);
    } catch (e) { console.warn("[Classroom] setLocalVideo failed:", e); }
  }

  async function toggleRaiseHand() {
    if (!dbUser?.id || !courseId) return;
    if (hasRaisedHand) { await supabase.from("raised_hands").delete().eq("user_id", dbUser.id).eq("course_id", courseId); setHasRaisedHand(false); }
    else { await supabase.from("raised_hands").insert({ id: crypto.randomUUID(), user_id: dbUser.id, course_id: courseId, tenant_id: dbUser.tenantId, created_at: new Date().toISOString() }); setHasRaisedHand(true); }
  }

  async function exitClassroom() {
    if (daily && isVoiceJoined) {
      // Clear any screen-share state before leaving — daily.leave() fires
      // track-stopped, but dropping it explicitly guarantees no stale frame
      // is shown for a frame or two during teardown.
      const t = trainerScreenTrackRef.current; if (t) { try { t.stop(); } catch {} }
      trainerScreenTrackRef.current = null;
      setTrainerScreenStream(null);
      try { await daily.leave(); } catch (e) {}
    }
    localStorage.removeItem("activeAttendanceCourseId");
    if (dbUser?.id && courseId) { db.activeAttendances.where("userId").equals(dbUser.id).delete().catch(() => {}); supabase.from("active_attendances").delete().eq("user_id", dbUser.id).eq("course_id", courseId).then(() => {}, () => {}); supabase.from("raised_hands").delete().eq("user_id", dbUser.id).eq("course_id", courseId).then(() => {}, () => {}); } // FIX: Dexie delete by userId index, not the random row id
    navigate("/user");
  }

  const btnStyle: React.CSSProperties = { width: "48px", height: "48px", borderRadius: "50%", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", boxShadow: "0 1px 3px rgba(0,0,0,0.12), 0 1px 2px rgba(0,0,0,0.10)", transition: "all 0.2s cubic-bezier(0.2, 0, 0, 1)" };
  const lockBadgeStyle: React.CSSProperties = { position: "absolute", bottom: -3, right: -3, width: 18, height: 18, borderRadius: "50%", background: C.inverseSurface, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 9, border: "1.5px solid #fff" };
  const videoTileContainerStyle: React.CSSProperties = isVideoExpanded ? { position: "fixed", top: 0, left: 0, width: "100vw", height: "100vh", borderRadius: 0, overflow: "hidden", border: "none", zIndex: 1000, background: "#000" } : { position: "absolute", bottom: "32px", left: "32px", width: "200px", height: "130px", borderRadius: 16, overflow: "hidden", border: `3px solid ${C.card}`, boxShadow: "0 1px 3px rgba(0,0,0,0.12), 0 2px 6px rgba(0,0,0,0.08)", zIndex: 10, background: "#000" };
  const CHAT_WIDTH_OPEN = 360;
  const chatWidth = isChatOpen ? CHAT_WIDTH_OPEN : 0;

  return (
    <div style={{ height: "100vh", display: "flex", flexDirection: "column", background: C.bg, overflow: "hidden", fontFamily: FONT }}>
      {/* MD3 top app bar — surface, business identity left, learner chip right */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 16px", background: "rgba(255,255,255,0.92)", backdropFilter: "blur(12px)", WebkitBackdropFilter: "blur(12px)", borderBottom: `1px solid ${C.separator}`, flexShrink: 0, zIndex: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: "10px", flex: 1, minWidth: 0 }}>
          <button onClick={exitClassroom} title="Exit classroom" style={{ background: "transparent", border: "none", cursor: "pointer", display: "flex", alignItems: "center", color: C.onSurface, padding: 0, flexShrink: 0, width: 40, height: 40, borderRadius: 999, justifyContent: "center", transition: "all 0.2s cubic-bezier(0.2, 0, 0, 1)" }}>
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2"><polyline points="15 18 9 12 15 6"/></svg>
          </button>
          <div style={{ display: "flex", flexDirection: "column", gap: "1px", flex: 1, minWidth: 0 }}>
            <h1 style={{ margin: 0, fontSize: "15px", fontWeight: "600", color: C.onSurface, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{bizName || "Classroom"}</h1>
            {bizPhone && (
              <a href={`tel:${bizPhone.replace(/\s+/g, "")}`} style={{ fontSize: "12px", fontWeight: "500", color: C.medBlue, textDecoration: "none", display: "inline-flex", alignItems: "center", gap: "4px", whiteSpace: "nowrap", overflow: "hidden" }}>
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d="M22 16.92v2a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.79 19.79 0 0 1 2.08 3.18 2 2 0 0 1 4.06 1h2a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L7.09 8.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/></svg>
                <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{bizPhone}</span>
              </a>
            )}
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          {/* Entry point for the DownloadCenter. */}
          <button onClick={() => setDownloadOpen(true)} title="Course files / downloads" style={{ width: "36px", height: "36px", borderRadius: 999, background: C.medBlueBg, border: "none", cursor: "pointer", color: C.medBlue, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, transition: "all 0.2s cubic-bezier(0.2, 0, 0, 1)" }}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          </button>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", background: C.purpleBg, padding: "4px 12px 4px 4px", borderRadius: 999 }}>
            {dbUserAvatar ? (
              <img src={dbUserAvatar} alt="Profile" style={{ width: "28px", height: "28px", borderRadius: "50%", objectFit: "cover" }} onError={() => { const cached = dbUser?.id ? localStorage.getItem(`cachedAvatar_${dbUser.id}`) : null; if (cached && dbUserAvatar !== cached) { setDbUserAvatar(cached); } else { setDbUserAvatar(null); } }} />
            ) : (
              <div style={{ width: "28px", height: "28px", borderRadius: "50%", background: C.card, color: C.purple, display: "flex", alignItems: "center", justifyContent: "center", fontSize: "12px", fontWeight: "700" }}>{dbUser?.username?.charAt(0).toUpperCase()}</div>
            )}
            <span style={{ fontSize: "13px", fontWeight: "600", color: C.purple }}>{dbUser?.username || "Learner"}</span>
          </div>
        </div>
      </div>

      <DailyAudio />

      <div style={{ flex: 1, display: "flex", overflow: "hidden" }}>
        <div style={{ flex: 1, display: "flex", position: "relative", overflow: "hidden" }}>
          <div style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, transition: "transform 0.2s ease", transform: isBlackboardMode ? "translateX(-100%)" : "translateX(0%)", background: C.card, display: "flex" }}>
            {/* LiveClassView renders ONLY the content — no material title,
                no "Open PDF / Open PPT" links, and the PDF viewer's own
                file-name toolbar is hidden via #toolbar=0. */}
            {presentation ? (
              <LiveClassView
                material={presentation}
                page={liveState?.currentPage ?? 1}
                /* Teams-style screen share (receive side): the trainer's
                   screen track is mirrored here over Daily. LiveClassView
                   shows it in place of any file it can't render inline.
                   isHost={false} — trainees never see Share/Stop controls,
                   only the live share or the "trainer is about to share"
                   wait state. */
                screenShareStream={trainerScreenStream}
                isHost={false}
              />
            ) : (
              <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", textAlign: "center" }}>
                <div style={{ width: "80px", height: "80px", borderRadius: 999, background: C.medBlueBg, margin: "0 auto 20px", display: "flex", alignItems: "center", justifyContent: "center" }}>
                  <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke={C.medBlue} strokeWidth="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                </div>
                <p style={{ fontSize: "20px", fontWeight: "500", color: C.onSurface }}>{isLive ? "Waiting for Trainer" : "Class is not live"}</p>
                <p style={{ color: C.onSurfaceVariant }}>{isLive ? "The presentation will appear here once it starts." : "Please wait for the trainer to start the session."}</p>
              </div>
            )}
          </div>
          <div style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, transition: "transform 0.2s ease", transform: isBlackboardMode ? "translateX(0%)" : "translateX(100%)", display: "flex", background: "#1A1A1A" }}>
            {/* Canvas blackboard (read-only for learners). texts = named
                labels from blackboard_labels; courseId stays IDENTICAL to
                the trainer's so both join the same whiteboard-<courseId>
                realtime channel and ink appears instantly. */}
            <DrawingBlackboard isTrainer={false} strokes={liveState?.blackboardStrokes || []} lines={liveState?.blackboardLines || []} texts={liveState?.blackboardLabels || []} courseId={courseId!} />
          </div>
          {hasRaisedHand && !hasMicPermission && !hasCamPermission && (
            <div style={{ position: "absolute", bottom: "96px", left: "50%", transform: "translateX(-50%)", background: C.orangeBg, color: C.orange, padding: "6px 14px", borderRadius: 999, fontSize: 12, fontWeight: 600, zIndex: 11, whiteSpace: "nowrap", boxShadow: "0 1px 3px rgba(0,0,0,0.12), 0 1px 2px rgba(0,0,0,0.10)" }}>🖐️ Hand raised — waiting for trainer activation…</div>
          )}
          {/* MD3 floating control bar — inverse-surface pill */}
          <div style={{ position: "absolute", bottom: "24px", left: "50%", transform: "translateX(-50%)", display: "flex", gap: "16px", padding: "10px", background: "rgba(45, 47, 49, 0.85)", backdropFilter: "blur(20px)", WebkitBackdropFilter: "blur(20px)", borderRadius: 32, border: "1px solid rgba(255,255,255,0.1)", zIndex: 10 }}>
            <button onClick={exitClassroom} style={{ ...btnStyle, background: C.surfaceVariant, color: C.onSurface }} title="Exit"><svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M13 3a4 4 0 1 1 0 8 4 4 0 0 1 0-8z"/><path d="M19 12l-4 4-4-4-4 4V3h12v9z" fill="none" stroke="currentColor" strokeWidth="2"/></svg></button>
            <button onClick={toggleMic} style={{ ...btnStyle, position: "relative", background: isMicOn ? C.green : C.surfaceVariant, color: isMicOn ? "#fff" : C.onSurface, opacity: !hasMicPermission && !isMicOn ? 0.65 : 1 }} title={hasMicPermission ? "Mic" : "Mic locked"}>
              {isMicOn ? <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3z"/><path d="M19 11c0 3.86-3.14 7-7 7s-7-3.14-7-7" fill="none" stroke="currentColor" strokeWidth="2"/><line x1="12" y1="19" x2="12" y2="22" stroke="currentColor" strokeWidth="2"/></svg> : <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><line x1="2" y1="2" x2="22" y2="22" stroke="currentColor" strokeWidth="2"/><path d="M9 5a3 3 0 0 1 5.94-.6" fill="none" stroke="currentColor" strokeWidth="2"/><path d="M15 9v2c0 .3-.03.59-.08.87L9.41 6.36C9.76 6.13 10 5.79 10 5v4.59l2.7 2.7H15z" fill="none" stroke="currentColor" strokeWidth="2"/></svg>}
              {!hasMicPermission && !isMicOn && <span style={lockBadgeStyle}>🔒</span>}
            </button>
            <button onClick={toggleCam} style={{ ...btnStyle, position: "relative", background: isCamOn ? C.medBlue : C.surfaceVariant, color: isCamOn ? "#fff" : C.onSurface, opacity: !hasCamPermission && !isCamOn ? 0.65 : 1 }} title={hasCamPermission ? "Camera" : "Camera locked"}>
              {isCamOn ? <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M17 10.5V7a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3.5l4 4v-11l-4 4z"/></svg> : <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><line x1="2" y1="2" x2="22" y2="22" stroke="currentColor" strokeWidth="2"/><path d="M17 10.5V7a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3.5l4 4v-11l-4 4z" fill="none" stroke="currentColor" strokeWidth="2"/></svg>}
              {!hasCamPermission && !isCamOn && <span style={lockBadgeStyle}>🔒</span>}
            </button>
            <button onClick={toggleRaiseHand} style={{ ...btnStyle, background: hasRaisedHand ? C.orange : C.surfaceVariant, color: hasRaisedHand ? "#fff" : C.onSurface }} title="Raise Hand"><svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M7 11V5.5a1.5 1.5 0 0 1 3 0V11h1V3.5a1.5 1.5 0 0 1 3 0V11h1V5.5a1.5 1.5 0 0 1 3 0V15a7 7 0 0 1-14 0V8.5a1.5 1.5 0 0 1 3 0V11h1z"/></svg></button>
          </div>
          {isCamOn && localVideoTrack && (
            <div style={{ position: "absolute", bottom: "32px", right: "32px", width: "160px", height: "110px", borderRadius: 16, overflow: "hidden", border: `3px solid ${C.green}`, boxShadow: "0 1px 3px rgba(0,0,0,0.12), 0 2px 6px rgba(0,0,0,0.08)", zIndex: 10, background: "#000" }}>
              <video autoPlay muted playsInline ref={(el) => { if (el && localVideoTrack) { const stream = new MediaStream([localVideoTrack]); if (el.srcObject !== stream) el.srcObject = stream; } }} style={{ width: "100%", height: "100%", objectFit: "cover", transform: "scaleX(-1)" }} />
            </div>
          )}
          {trainerVideoTrack && (
            <div style={videoTileContainerStyle}>
              <video autoPlay muted playsInline ref={(el) => { if (el && trainerVideoTrack) { const stream = new MediaStream([trainerVideoTrack]); if (el.srcObject !== stream) el.srcObject = stream; } }} style={{ width: "100%", height: "100%", objectFit: "cover", transform: "scaleX(-1)" }} />
              <button onClick={() => setIsVideoExpanded(!isVideoExpanded)} style={{ position: "absolute", top: "8px", right: "8px", background: "rgba(0,0,0,0.5)", border: "none", color: "#fff", borderRadius: 999, padding: "6px 12px", cursor: "pointer", fontSize: "12px", fontWeight: "600" }}>{isVideoExpanded ? "Collapse" : "Expand"}</button>
            </div>
          )}
        </div>

        <div style={{ width: chatWidth, minWidth: 0, transition: "width 0.3s cubic-bezier(0.4,0,0.2,1)", flexShrink: 0, borderLeft: isChatOpen ? `1px solid ${C.separator}` : "none", background: C.inverseSurface, overflow: "hidden" }}>
          <ClassChat
            courseId={courseId || ""}
            isChatOpen={isChatOpen}
            toggleChatOpen={() => setIsChatOpen(!isChatOpen)}
            isCamOn={isCamOn}
            onToggleCam={toggleCam}
          />
        </div>
        {!isChatOpen && (
          /* MD3 FAB — primary, 16dp corner radius */
          <button onClick={() => setIsChatOpen(true)} title="Open chat" style={{ position: "absolute", right: 20, bottom: 100, width: 52, height: 52, borderRadius: 16, background: C.medBlue, border: "none", color: "#fff", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", boxShadow: "0 2px 6px rgba(11,87,208,0.35), 0 1px 3px rgba(11,87,208,0.25)", zIndex: 20, transition: "transform 0.15s ease, box-shadow 0.15s ease" }}
            onMouseEnter={(e) => { e.currentTarget.style.transform = "scale(1.08)"; e.currentTarget.style.boxShadow = "0 3px 8px rgba(11,87,208,0.45), 0 1px 3px rgba(11,87,208,0.3)"; }}
            onMouseLeave={(e) => { e.currentTarget.style.transform = "scale(1)"; e.currentTarget.style.boxShadow = "0 2px 6px rgba(11,87,208,0.35), 0 1px 3px rgba(11,87,208,0.25)"; }}>
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
          </button>
        )}
      </div>

      <DownloadCenter open={downloadOpen} files={courseFiles} resolveMaterial={resolveMaterial} autoStartId={autoDownloadId} onClose={() => { setDownloadOpen(false); setAutoDownloadId(null); }} />
      <MediaHelpModal problem={mediaProblem} onClose={() => setMediaProblem(null)} />
    </div>
  );
}
