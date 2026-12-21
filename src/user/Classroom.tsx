
// src/trainee/Classroom.tsx
// v4 — Material You (MD3) restyle + doc-store database fixes.
// App bar: business logo, readable business identity, responsive phone
// number, downloads and compact learner profile.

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

const C = {
  bg: "#F8FAFD",
  card: "#FFFFFF",
  separator: "#E1E6ED",
  medBlue: "#0B57D0",
  medBlueBg: "#D3E3FD",
  red: "#B3261E",
  redBg: "#F9DEDC",
  orange: "#B06000",
  orangeBg: "#FEF7E0",
  green: "#146C2E",
  greenBg: "#E6F4EA",
  purple: "#6750A4",
  purpleBg: "#EADDFF",
  onSurface: "#1F1F1F",
  onSurfaceVariant: "#444746",
  surfaceVariant: "#E9EEF6",
  inverseSurface: "#2D2F31",
};

const FONT = "'Google Sans', 'Roboto', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

interface MaterialFile {
  id: string;
  fileName: string;
  fileType: string;
}

/* course_materials is doc-store shaped — { id, tenant_id, course_id, data
   jsonb, updated_at }. The material itself lives in row.data. */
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

    if (url.startsWith("data:")) {
      localStorage.setItem(`cachedAvatar_${userId}`, url);
      localStorage.setItem(`cachedAvatarUrl_${userId}`, url);
      return;
    }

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

const dailyRoomCache = new Map<string, string>();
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

  // Business identity for the app bar.
  const [bizName, setBizName] = useState("");
  const [bizPhone, setBizPhone] = useState("");
  const [bizLogo, setBizLogo] = useState<string | null>(null);

  const daily = useDaily();

  const [isMicOn, setIsMicOn] = useState(false);
  const [isCamOn, setIsCamOn] = useState(false);
  const [isVoiceJoined, setIsVoiceJoined] = useState(false);
  const [hasMicPermission, setHasMicPermission] = useState(false);
  const [hasCamPermission, setHasCamPermission] = useState(false);
  const [audioError, setAudioError] = useState(false);
  const [trainerVideoTrack, setTrainerVideoTrack] = useState<MediaStreamTrack | null>(null);
  const [localVideoTrack, setLocalVideoTrack] = useState<MediaStreamTrack | null>(null);

  const [trainerScreenStream, setTrainerScreenStream] = useState<MediaStream | null>(null);
  const trainerScreenTrackRef = useRef<MediaStreamTrack | null>(null);
  const joiningRef = useRef(false);

  const [mediaProblem, setMediaProblem] = useState<MediaProblem | null>(null);

  const [downloadOpen, setDownloadOpen] = useState(false);
  const [autoDownloadId, setAutoDownloadId] = useState<string | null>(null);

  const lastMaterialIdRef = useRef<string>("");
  const offlineWarnedRef = useRef(false);

  useDailyEvent("track-started", (event: any) => {
    if (event.participant?.local && event.track?.kind === "video") {
      setLocalVideoTrack(event.track as MediaStreamTrack);
    }

    if (!event.participant?.local && event.track?.kind === "video") {
      setTrainerVideoTrack(event.track as MediaStreamTrack);
    }

    if (
      !event.participant?.local &&
      (event.track?.kind === "screen" || event.track?.screenTrack)
    ) {
      const track = event.track as MediaStreamTrack;
      trainerScreenTrackRef.current = track;
      setTrainerScreenStream(new MediaStream([track]));
    }

    if (event.track?.kind === "audio") {
      if (event.participant?.local) {
        console.log("[Classroom] your mic audio track started — you are transmitting");
      } else {
        console.log("[Classroom] remote audio track started — you should hear them now");
      }
    }
  });

  useDailyEvent("track-stopped", (event: any) => {
    if (event.participant?.local && event.track?.kind === "video") {
      setLocalVideoTrack(null);
    }

    if (!event.participant?.local && event.track?.kind === "video") {
      setTrainerVideoTrack(null);
    }

    if (
      !event.participant?.local &&
      (event.track?.kind === "screen" || event.track?.screenTrack)
    ) {
      trainerScreenTrackRef.current = null;
      setTrainerScreenStream(null);
    }
  });

  // Unlock remote audio playback after a user gesture.
  useEffect(() => {
    const unlockAudioPlayback = () => {
      document.querySelectorAll("audio").forEach((el) => {
        el.play().catch(() => {});
      });
    };

    window.addEventListener("pointerdown", unlockAudioPlayback);
    window.addEventListener("keydown", unlockAudioPlayback);

    return () => {
      window.removeEventListener("pointerdown", unlockAudioPlayback);
      window.removeEventListener("keydown", unlockAudioPlayback);
    };
  }, []);

  // Load learner identity, avatar and attendance.
  useEffect(() => {
    const localUser = JSON.parse(localStorage.getItem("currentUser") || "{}");

    if (!localUser.id || localUser.role !== "trainee") return;

    setDbUser(localUser);

    const fetchUserAvatar = async () => {
      const cached = localStorage.getItem(`cachedAvatar_${localUser.id}`);
      let cachedProfile: any = null;

      try {
        cachedProfile = JSON.parse(
          localStorage.getItem(`cachedProfile_${localUser.id}`) || "null"
        );
      } catch {}

      if (cached || cachedProfile?.avatar_url || localUser.profilePic) {
        setDbUserAvatar(cached || cachedProfile?.avatar_url || localUser.profilePic);
      }

      try {
        const { data } = await supabase
          .from("profile_settings")
          .select("avatar_url")
          .eq("user_id", localUser.id)
          .maybeSingle();

        if (data?.avatar_url) {
          setDbUserAvatar(data.avatar_url);

          localStorage.setItem(
            `cachedProfile_${localUser.id}`,
            JSON.stringify({
              id: localUser.id,
              username: localUser.username,
              role: localUser.role,
              avatar_url: data.avatar_url,
            })
          );

          cacheAvatarImage(localUser.id, data.avatar_url);
        } else {
          const { data: u } = await supabase
            .from("users")
            .select("profile_pic")
            .eq("id", localUser.id)
            .maybeSingle();

          if (u?.profile_pic) {
            setDbUserAvatar(u.profile_pic);
            cacheAvatarImage(localUser.id, u.profile_pic);
          } else if (localUser.profilePic) {
            setDbUserAvatar(localUser.profilePic);
            cacheAvatarImage(localUser.id, localUser.profilePic);
          } else if (!cached) {
            setDbUserAvatar(null);
          }
        }
      } catch {}
    };

    fetchUserAvatar();

    const handleAttendance = async () => {
      if (!courseId) return;

      const existing = await db.activeAttendances
        .where({ userId: localUser.id, courseId })
        .first();

      if (!existing) {
        await db.activeAttendances.put({
          userId: localUser.id,
          courseId,
          tenantId: localUser.tenantId,
          id: crypto.randomUUID(),
        } as any);

        await supabase.from("active_attendances").insert({
          id: crypto.randomUUID(),
          user_id: localUser.id,
          course_id: courseId,
          tenant_id: localUser.tenantId,
        });
      }
    };

    handleAttendance();

    const handleBeforeUnload = () => {
      localStorage.removeItem("activeAttendanceCourseId");

      db.activeAttendances.where("userId").equals(localUser.id).delete();

      supabase
        .from("active_attendances")
        .delete()
        .eq("user_id", localUser.id)
        .eq("course_id", courseId || "")
        .then(() => {});

      supabase
        .from("raised_hands")
        .delete()
        .eq("user_id", localUser.id)
        .eq("course_id", courseId || "")
        .then(() => {});
    };

    window.addEventListener("beforeunload", handleBeforeUnload);

    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);

      db.activeAttendances.where("userId").equals(localUser.id).delete();

      supabase
        .from("active_attendances")
        .delete()
        .eq("user_id", localUser.id)
        .eq("course_id", courseId || "")
        .then(() => {});

      supabase
        .from("raised_hands")
        .delete()
        .eq("user_id", localUser.id)
        .eq("course_id", courseId || "")
        .then(() => {});
    };
  }, [courseId]);

  // Load course files: local cache, Dexie, then Supabase.
  useEffect(() => {
    if (!courseId) return;

    let cancelled = false;

    const fetchCourseFiles = async () => {
      try {
        const cached = JSON.parse(
          localStorage.getItem(`localClassroomFiles_${courseId}`) || "[]"
        );

        if (!cancelled && Array.isArray(cached) && cached.length > 0) {
          setCourseFiles(cached);
        }
      } catch {}

      try {
        const local = await getCourseMaterials(courseId);

        if (!cancelled && local.length > 0) {
          setCourseFiles(
            local.map((m) => ({
              id: m.id,
              fileName: m.fileName || "File",
              fileType: m.fileType || "",
            }))
          );
        }
      } catch {}

      try {
        const { data } = await supabase
          .from("course_materials")
          .select("*")
          .eq("course_id", courseId);

        if (!cancelled && data && data.length > 0) {
          const files: MaterialFile[] = (data as Record<string, unknown>[])
            .map((m) => mapMaterialRow(m))
            .sort((a, b) => (a.presentationOrder ?? 0) - (b.presentationOrder ?? 0))
            .map((m) => ({
              id: m.id,
              fileName: m.fileName || "File",
              fileType: m.fileType || "",
            }));

          setCourseFiles(files);
          localStorage.setItem(
            `localClassroomFiles_${courseId}`,
            JSON.stringify(files)
          );
        }
      } catch {}
    };

    fetchCourseFiles();

    return () => {
      cancelled = true;
    };
  }, [courseId]);

  // Business identity: local cache first, then Supabase.
  useEffect(() => {
    try {
      const local = JSON.parse(
        localStorage.getItem("localBusinessSettings") || "null"
      );

      if (local?.businessName) setBizName(local.businessName);
      if (local?.phone) setBizPhone(local.phone);
      if (local?.logo) setBizLogo(local.logo);
    } catch {}

    const loadBiz = async () => {
      const savedUser = JSON.parse(localStorage.getItem("currentUser") || "{}");

      const tId =
        savedUser.tenantId ||
        savedUser.tenant_id ||
        localStorage.getItem("activeTenantId");

      if (!tId) return;

      try {
        const { data: s } = await supabase
          .from("business_settings")
          .select("business_name, phone, logo")
          .eq("tenant_id", tId)
          .maybeSingle();

        if (s) {
          if (s.business_name) setBizName(s.business_name);
          if (s.phone) setBizPhone(s.phone);
          if (s.logo) setBizLogo(s.logo);
          return;
        }

        const { data: t } = await supabase
          .from("tenants")
          .select("business_name, phone")
          .eq("id", tId)
          .maybeSingle();

        if (t) {
          if (t.business_name) setBizName(t.business_name);
          if (t.phone) setBizPhone(t.phone);
        }
      } catch {
        // Offline — local values are already displayed.
      }
    };

    loadBiz();
  }, []);

  async function resolveMaterial(
    file: DownloadFileMeta
  ): Promise<ResolvedMaterial | null> {
    let mat: any = null;

    try {
      mat = await db.materials.get(file.id);
    } catch {}

    if (!mat || !mat.fileUrl) {
      try {
        const { data } = await supabase
          .from("course_materials")
          .select("*")
          .eq("id", file.id)
          .maybeSingle();

        if (data) {
          mat = mapMaterialRow(data as Record<string, unknown>);
          await db.materials.put(mat);
        }
      } catch {}
    }

    if (!mat) return null;

    return {
      fileName: mat.fileName || mat.title || "download",
      fileType: mat.fileType || "application/octet-stream",
      fileUrl: mat.fileUrl || "",
      allowDownload: mat.allowDownload ?? true,
    };
  }

  // Resolve the Daily room URL.
  async function getDailyRoomUrl() {
    if (!courseId) return null;

    const cached = dailyRoomCache.get(courseId);
    if (cached) return cached;

    let data: any = null;
    let error: any = null;

    try {
      ({ data, error } = await supabase
        .from("courses")
        .select("daily_room_url")
        .eq("id", courseId)
        .maybeSingle());
    } catch (e) {
      console.error(
        `[Classroom] courses lookup threw for ${courseId}:`,
        e
      );
    }

    if (error) {
      console.error(
        `[Classroom] courses.daily_room_url lookup failed for ${courseId}:`,
        error.message,
        error.code ?? ""
      );
    } else if (!data) {
      console.warn(
        `[Classroom] No courses row for id=${courseId} — the course_id UUID matches no row. Run fix_course_uuid_migration.sql to re-link it.`
      );
    }

    const url = ((data as any)?.daily_room_url as string) || "";

    if (url) {
      dailyRoomCache.set(courseId, url);
      return url;
    }

    const envUrl = (import.meta.env as any).VITE_DAILY_ROOM_URL || "";

    if (envUrl) {
      if (!dailyRoomWarned.has(courseId)) {
        dailyRoomWarned.add(courseId);

        console.warn(
          `[Classroom] courses.${courseId} has no daily_room_url — falling back to VITE_DAILY_ROOM_URL.`
        );
      }

      return envUrl;
    }

    if (!dailyRoomWarned.has(courseId)) {
      dailyRoomWarned.add(courseId);

      console.warn(
        `[Classroom] No Daily room for course ${courseId}.\nFix in SQL:\n  UPDATE courses SET daily_room_url = 'https://YOURDOMAIN.daily.co/ROOM' WHERE id = '${courseId}';\nor set VITE_DAILY_ROOM_URL in .env.\nVoice/video stay off until then; slides & blackboard still work.`
      );
    }

    return null;
  }

  async function joinAudio() {
    if (!daily || joiningRef.current) return;

    const roomUrl = await getDailyRoomUrl();
    if (!roomUrl) return;

    joiningRef.current = true;

    try {
      if (daily.participants()?.local) {
        setIsVoiceJoined(true);
        return;
      }

      await daily.join({
        url: roomUrl,
        startAudioOff: true,
        startVideoOff: true,
      });

      await daily.setLocalAudio(false);
      await daily.setLocalVideo(false);

      setIsVoiceJoined(true);
      setAudioError(false);

      console.log("[Classroom] Daily joined — room:", roomUrl);
    } catch (e) {
      console.warn(
        "[Classroom] Daily join failed — check the room exists in your Daily dashboard:",
        roomUrl,
        e
      );

      setAudioError(true);
    } finally {
      joiningRef.current = false;
    }
  }

  // Auto-join Daily when the trainer starts the class.
  useEffect(() => {
    if (
      isLive &&
      daily &&
      !isVoiceJoined &&
      !audioError &&
      !joiningRef.current
    ) {
      joiningRef.current = true;

      const autoJoinRoom = async () => {
        let roomUrl: string | null = null;

        try {
          roomUrl = await getDailyRoomUrl();

          if (!roomUrl) return;

          if (daily.participants()?.local) {
            setIsVoiceJoined(true);
            return;
          }

          await daily.join({
            url: roomUrl,
            startAudioOff: true,
            startVideoOff: true,
          });

          await daily.setLocalAudio(false);
          await daily.setLocalVideo(false);

          setIsVoiceJoined(true);

          console.log("[Classroom] Daily auto-joined — room:", roomUrl);
        } catch (e) {
          console.warn(
            "[Classroom] Daily auto-join failed — check the room exists in your Daily dashboard:",
            roomUrl,
            e
          );

          setAudioError(true);
        } finally {
          joiningRef.current = false;
        }
      };

      autoJoinRoom();
    }
  }, [isLive, daily, isVoiceJoined, audioError]);

  // Live presentation, session, permissions and realtime synchronization.
  useEffect(() => {
    if (!courseId) return;

    let disposed = false;

    const loadMaterial = async (materialId: string) => {
      try {
        const cachedMat = await db.materials.get(materialId);

        if (cachedMat && cachedMat.fileUrl) {
          setPresentation(cachedMat);
          return;
        }

        const { data: mat } = await supabase
          .from("course_materials")
          .select("*")
          .eq("id", materialId)
          .maybeSingle();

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

      if (localPres) {
        setLiveState(localPres);
        setIsBlackboardMode(localPres.isBlackboard ?? false);

        if (localPres.materialId) {
          const localMat = await getMaterialById(localPres.materialId);

          if (localMat && localMat.fileUrl) {
            setPresentation(localMat);
            lastMaterialIdRef.current = localPres.materialId;
          }
        }
      }

      try {
        const me =
          dbUser || JSON.parse(localStorage.getItem("currentUser") || "{}");

        if (me?.id) {
          try {
            const { data: perm } = await supabase
              .from("allowed_speakers")
              .select("can_audio, can_video, allowed")
              .eq("user_id", me.id)
              .eq("course_id", courseId)
              .maybeSingle();

            setHasMicPermission(
              perm
                ? ((perm as any).can_audio ?? (perm as any).allowed ?? false)
                : false
            );

            setHasCamPermission(
              perm ? ((perm as any).can_video ?? false) : false
            );
          } catch {}
        }

        const { data: liveSess } = await supabase
          .from("live_session")
          .select("*")
          .eq("course_id", courseId)
          .maybeSingle();

        if (liveSess) {
          setIsLive(liveSess.active);

          await db.liveSessions.put({
            id: liveSess.id,
            courseId,
            active: liveSess.active,
            trainerId: liveSess.trainer_id,
            startedAt: liveSess.startedAt,
            updatedAt: liveSess.updatedAt,
            createdAt: liveSess.created_at,
            tenantId: liveSess.tenant_id,
          });
        }

        const { data: livePres } = await supabase
          .from("live_presentations")
          .select("*")
          .eq("course_id", courseId)
          .maybeSingle();

        if (livePres) {
          const mappedPres = {
            id: livePres.id,
            courseId: livePres.course_id,
            materialId: livePres.material_id || "",
            isBlackboard: livePres.is_blackboard ?? false,
            blackboardStrokes: (livePres.blackboard_strokes as Stroke[]) || [],
            blackboardLines: (livePres.blackboard_lines as string[]) || [],
            blackboardLabels: (livePres.blackboard_labels as any[]) || [],
            currentPage: livePres.current_page ?? 1,
            tenantId: livePres.tenant_id,
            startedBy: livePres.started_by,
            updatedAt: livePres.updated_at,
          };

          setLiveState(mappedPres);
          setIsBlackboardMode(mappedPres.isBlackboard);

          await updatePresentation(mappedPres);

          if (mappedPres.materialId) {
            if (mappedPres.materialId !== lastMaterialIdRef.current) {
              lastMaterialIdRef.current = mappedPres.materialId;
              await loadMaterial(mappedPres.materialId);
            }
          } else {
            setPresentation(null);
            lastMaterialIdRef.current = "";
          }
        } else {
          setLiveState(null);
          setIsBlackboardMode(false);
          setPresentation(null);
          lastMaterialIdRef.current = "";
        }
      } catch (err) {
        if (!offlineWarnedRef.current) {
          console.warn("Offline: Using local live data");
          offlineWarnedRef.current = true;
        }
      }
    };

    fetchLiveData();

    const channel = supabase
      .channel(`learner-classroom-${courseId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "live_presentations",
          filter: `course_id=eq.${courseId}`,
        },
        async (payload: any) => {
          if (payload.eventType === "DELETE") {
            setLiveState(null);
            setPresentation(null);
            setIsBlackboardMode(false);
            lastMaterialIdRef.current = "";

            await db.livePresentations.delete(payload.old.id);
            return;
          }

          const newPres = payload.new;

          const mappedPres = {
            id: newPres.id,
            courseId: newPres.course_id,
            materialId: newPres.material_id || "",
            isBlackboard: newPres.is_blackboard ?? false,
            blackboardStrokes: (newPres.blackboard_strokes as Stroke[]) || [],
            blackboardLines: (newPres.blackboard_lines as string[]) || [],
            blackboardLabels: (newPres.blackboard_labels as any[]) || [],
            currentPage: newPres.current_page ?? 1,
            tenantId: newPres.tenant_id,
            startedBy: newPres.started_by,
            updatedAt: newPres.updated_at,
          };

          setLiveState(mappedPres);
          setIsBlackboardMode(mappedPres.isBlackboard);

          await updatePresentation(mappedPres);

          if (mappedPres.materialId) {
            if (mappedPres.materialId !== lastMaterialIdRef.current) {
              lastMaterialIdRef.current = mappedPres.materialId;
              await loadMaterial(mappedPres.materialId);
            }
          } else {
            setPresentation(null);
            lastMaterialIdRef.current = "";
          }
        }
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "live_session",
          filter: `course_id=eq.${courseId}`,
        },
        fetchLiveData
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "raised_hands",
          filter: `course_id=eq.${courseId}`,
        },
        (payload: any) => {
          if (payload.new?.user_id === dbUser?.id) setHasRaisedHand(true);
          if (payload.old?.user_id === dbUser?.id) setHasRaisedHand(false);
        }
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "allowed_speakers",
          filter: `course_id=eq.${courseId}`,
        },
        (payload: any) => {
          const mine =
            payload.new?.user_id === dbUser?.id ||
            payload.old?.user_id === dbUser?.id;

          if (!mine) return;

          const deleted =
            payload.eventType === "DELETE" || !payload.new;

          const canAudio = deleted
            ? false
            : (payload.new.can_audio ?? payload.new.allowed ?? false);

          const canVideo = deleted
            ? false
            : (payload.new.can_video ?? false);

          setHasMicPermission(canAudio);
          setHasCamPermission(canVideo);

          if (!canAudio) setHasRaisedHand(false);

          if (!canAudio && daily && isVoiceJoined) {
            try {
              daily.setLocalAudio(false);
            } catch (e) {
              console.warn("[Classroom] remote mic revoke failed:", e);
            }

            setIsMicOn(false);
          }

          if (!canVideo && daily && isVoiceJoined) {
            try {
              daily.setLocalVideo(false);
            } catch (e) {
              console.warn("[Classroom] remote cam revoke failed:", e);
            }

            setIsCamOn(false);
          }
        }
      )
      .subscribe((status: string) => {
        if (status === "SUBSCRIBED") {
          offlineWarnedRef.current = false;
          console.log("[Classroom] Realtime connected");
          fetchLiveData();
        } else if (
          !disposed &&
          (status === "CHANNEL_ERROR" ||
            status === "TIMED_OUT" ||
            status === "CLOSED")
        ) {
          console.warn(
            `[Classroom] Realtime ${status} — using polling fallback`
          );
        }
      });

    const pollTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") fetchLiveData();
    }, 5000);

    const onVisible = () => {
      if (document.visibilityState === "visible") fetchLiveData();
    };

    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);

    return () => {
      disposed = true;

      window.clearInterval(pollTimer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);

      supabase.removeChannel(channel);
    };
  }, [courseId, dbUser?.id]);

  async function toggleMic() {
    if (!daily) return;

    if (!isVoiceJoined) {
      await joinAudio();

      if (!hasMicPermission) {
        setMediaProblem({ kind: "locked", device: "mic" });
        return;
      }

      const probe = await probeDevice("audio");

      if (probe !== "ok") {
        setMediaProblem({ kind: probe, device: "mic" });
        return;
      }

      try {
        await daily.setLocalAudio(true);

        const nowOn =
          typeof daily.localAudio === "function"
            ? daily.localAudio()
            : true;

        if (nowOn !== true) {
          console.warn(
            "[Classroom] mic enable did not stick — Daily reports audio:",
            nowOn
          );
        }

        setIsMicOn(nowOn === true);
      } catch (e) {
        console.warn("[Classroom] setLocalAudio failed:", e);
      }

      return;
    }

    if (!hasMicPermission && !isMicOn) {
      setMediaProblem({ kind: "locked", device: "mic" });
      return;
    }

    if (!isMicOn) {
      const probe = await probeDevice("audio");

      if (probe !== "ok") {
        setMediaProblem({ kind: probe, device: "mic" });
        return;
      }
    }

    try {
      const n = !isMicOn;

      await daily.setLocalAudio(n);

      const nowOn =
        typeof daily.localAudio === "function"
          ? daily.localAudio()
          : n;

      if (nowOn !== n) {
        console.warn(
          `[Classroom] mic toggle did not stick — setLocalAudio(${n}) but Daily reports audio=${String(nowOn)}`
        );
      }

      setIsMicOn(nowOn === true);
    } catch (e) {
      console.warn("[Classroom] setLocalAudio failed:", e);
    }
  }

  async function toggleCam() {
    if (!daily) return;

    if (!isVoiceJoined) {
      await joinAudio();

      if (!hasCamPermission) {
        setMediaProblem({ kind: "locked", device: "cam" });
        return;
      }

      const probe = await probeDevice("video");

      if (probe !== "ok") {
        setMediaProblem({ kind: probe, device: "cam" });
        return;
      }

      try {
        await daily.setLocalVideo(true);

        const nowOn =
          typeof daily.localVideo === "function"
            ? daily.localVideo()
            : true;

        if (nowOn !== true) {
          console.warn(
            "[Classroom] cam enable did not stick — Daily reports video:",
            nowOn
          );
        }

        setIsCamOn(nowOn === true);
      } catch (e) {
        console.warn("[Classroom] setLocalVideo failed:", e);
      }

      return;
    }

    if (!hasCamPermission && !isCamOn) {
      setMediaProblem({ kind: "locked", device: "cam" });
      return;
    }

    if (!isCamOn) {
      const probe = await probeDevice("video");

      if (probe !== "ok") {
        setMediaProblem({ kind: probe, device: "cam" });
        return;
      }
    }

    try {
      const n = !isCamOn;

      await daily.setLocalVideo(n);

      const nowOn =
        typeof daily.localVideo === "function"
          ? daily.localVideo()
          : n;

      if (nowOn !== n) {
        console.warn(
          `[Classroom] cam toggle did not stick — setLocalVideo(${n}) but Daily reports video=${String(nowOn)}`
        );
      }

      setIsCamOn(nowOn === true);
    } catch (e) {
      console.warn("[Classroom] setLocalVideo failed:", e);
    }
  }

  async function toggleRaiseHand() {
    if (!dbUser?.id || !courseId) return;

    if (hasRaisedHand) {
      await supabase
        .from("raised_hands")
        .delete()
        .eq("user_id", dbUser.id)
        .eq("course_id", courseId);

      setHasRaisedHand(false);
    } else {
      await supabase.from("raised_hands").insert({
        id: crypto.randomUUID(),
        user_id: dbUser.id,
        course_id: courseId,
        tenant_id: dbUser.tenantId,
        created_at: new Date().toISOString(),
      });

      setHasRaisedHand(true);
    }
  }

  async function exitClassroom() {
    if (daily && isVoiceJoined) {
      const t = trainerScreenTrackRef.current;

      if (t) {
        try {
          t.stop();
        } catch {}
      }

      trainerScreenTrackRef.current = null;
      setTrainerScreenStream(null);

      try {
        await daily.leave();
      } catch (e) {}
    }

    localStorage.removeItem("activeAttendanceCourseId");

    if (dbUser?.id && courseId) {
      db.activeAttendances
        .where("userId")
        .equals(dbUser.id)
        .delete()
        .catch(() => {});

      supabase
        .from("active_attendances")
        .delete()
        .eq("user_id", dbUser.id)
        .eq("course_id", courseId)
        .then(() => {}, () => {});

      supabase
        .from("raised_hands")
        .delete()
        .eq("user_id", dbUser.id)
        .eq("course_id", courseId)
        .then(() => {}, () => {});
    }

    navigate("/user");
  }

  const btnStyle: React.CSSProperties = {
    width: "48px",
    height: "48px",
    borderRadius: "50%",
    border: "none",
    cursor: "pointer",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    boxShadow: "0 1px 3px rgba(0,0,0,0.12), 0 1px 2px rgba(0,0,0,0.10)",
    transition: "all 0.2s cubic-bezier(0.2, 0, 0, 1)",
  };

  const lockBadgeStyle: React.CSSProperties = {
    position: "absolute",
    bottom: -3,
    right: -3,
    width: 18,
    height: 18,
    borderRadius: "50%",
    background: C.inverseSurface,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontSize: 9,
    border: "1.5px solid #fff",
  };

  const videoTileContainerStyle: React.CSSProperties = isVideoExpanded
    ? {
        position: "fixed",
        top: 0,
        left: 0,
        width: "100vw",
        height: "100vh",
        borderRadius: 0,
        overflow: "hidden",
        border: "none",
        zIndex: 1000,
        background: "#000",
      }
    : {
        position: "absolute",
        bottom: "32px",
        left: "32px",
        width: "200px",
        height: "130px",
        borderRadius: 16,
        overflow: "hidden",
        border: `3px solid ${C.card}`,
        boxShadow:
          "0 1px 3px rgba(0,0,0,0.12), 0 2px 6px rgba(0,0,0,0.08)",
        zIndex: 10,
        background: "#000",
      };

  const CHAT_WIDTH_OPEN = 360;
  const chatWidth = isChatOpen ? CHAT_WIDTH_OPEN : 0;

  return (
    <div
      style={{
        height: "100vh",
        display: "flex",
        flexDirection: "column",
        background: C.bg,
        overflow: "hidden",
        fontFamily: FONT,
      }}
    >
      {/* Responsive classroom app bar */}
      <style>{`
        .classroom-appbar {
          position: relative;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 14px;
          width: 100%;
          min-height: 66px;
          padding: 8px clamp(12px, 2.5vw, 20px);
          box-sizing: border-box;
          background: #FFFFFF;
          border-bottom: 1px solid #DCEAF2;
          flex-shrink: 0;
          z-index: 10;
        }

        .classroom-business-name {
          font-size: 15px;
          line-height: 1.4;
          font-weight: 700;
          color: #1A1C1E;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }

        .classroom-business-phone {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          margin-top: 2px;
          max-width: 100%;
          color: #0878B9;
          font-size: 13px;
          line-height: 1.3;
          font-weight: 500;
          text-decoration: none;
          overflow: hidden;
        }

        .classroom-business-phone span {
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        .classroom-profile {
          display: flex;
          align-items: center;
          gap: 8px;
          background: #EAF4FA;
          padding: 4px 12px 4px 4px;
          border-radius: 999px;
          flex-shrink: 0;
          max-width: 155px;
        }

        @media (max-width: 520px) {
          .classroom-business-phone,
          .classroom-profile-name {
            display: none;
          }

          .classroom-appbar {
            gap: 8px;
            padding-left: 8px;
            padding-right: 10px;
          }
        }
      `}</style>

      <div className="classroom-appbar">
        {/* Left: exit button and business identity */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            flex: 1,
            minWidth: 0,
          }}
        >
          <button
            onClick={exitClassroom}
            title="Exit classroom"
            aria-label="Exit classroom"
            style={{
              background: "transparent",
              border: "none",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "#1A1C1E",
              padding: 0,
              flexShrink: 0,
              width: 36,
              height: 36,
              borderRadius: 999,
            }}
          >
            <svg
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
            >
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>

          {/* Business logo or fallback initial */}
          {bizLogo ? (
            <img
              src={bizLogo}
              alt="Business logo"
              onError={() => setBizLogo(null)}
              style={{
                width: 34,
                height: 34,
                borderRadius: 12,
                objectFit: "contain",
                background: "#FFFFFF",
                flexShrink: 0,
              }}
            />
          ) : (
            <div
              aria-label="Business logo placeholder"
              style={{
                width: 34,
                height: 34,
                borderRadius: 12,
                background: "#0878B9",
                color: "#FFFFFF",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: 15,
                fontWeight: 700,
                flexShrink: 0,
              }}
            >
              {(bizName || "M").charAt(0).toUpperCase()}
            </div>
          )}

          <div style={{ flex: 1, minWidth: 0 }}>
            <div
              className="classroom-business-name"
              title={bizName || "Classroom"}
            >
              {bizName || "Classroom"}
            </div>

            {bizPhone && (
              <a
                href={`tel:${bizPhone.replace(/\s+/g, "")}`}
                className="classroom-business-phone"
                title={bizPhone}
              >
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ flexShrink: 0 }}
                >
                  <path d="M22 16.92v2a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.79 19.79 0 0 1 2.08 3.18 2 2 0 0 1 4.06 1h2a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L7.09 8.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z" />
                </svg>
                <span>{bizPhone}</span>
              </a>
            )}
          </div>
        </div>

        {/* Right: downloads and learner identity */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "flex-end",
            gap: 10,
            flexShrink: 0,
          }}
        >
          <button
            onClick={() => setDownloadOpen(true)}
            title="Course files / downloads"
            aria-label="Course files and downloads"
            style={{
              width: 38,
              height: 38,
              borderRadius: 999,
              background: "#E8F4FB",
              border: "none",
              cursor: "pointer",
              color: "#0878B9",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
          </button>

          <div
            className="classroom-profile"
            title={dbUser?.username || "Learner"}
          >
            {dbUserAvatar ? (
              <img
                src={dbUserAvatar}
                alt="Profile"
                onError={() => {
                  const cached = dbUser?.id
                    ? localStorage.getItem(`cachedAvatar_${dbUser.id}`)
                    : null;

                  if (cached && dbUserAvatar !== cached) {
                    setDbUserAvatar(cached);
                  } else {
                    setDbUserAvatar(null);
                  }
                }}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: "50%",
                  objectFit: "cover",
                  flexShrink: 0,
                }}
              />
            ) : (
              <div
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: "50%",
                  background: "#FFFFFF",
                  color: "#075985",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontSize: 12,
                  fontWeight: 700,
                  flexShrink: 0,
                }}
              >
                {dbUser?.username?.charAt(0).toUpperCase() || "L"}
              </div>
            )}

            <span
              className="classroom-profile-name"
              style={{
                fontSize: 13,
                fontWeight: 600,
                color: "#075985",
                whiteSpace: "nowrap",
              }}
            >
              {dbUser?.username || "Learner"}
            </span>
          </div>
        </div>
      </div>

      <DailyAudio />

      <div style={{ flex: 1, display: "flex", overflow: "hidden" }}>
        <div
          style={{
            flex: 1,
            display: "flex",
            position: "relative",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              left: 0,
              right: 0,
              transition: "transform 0.2s ease",
              transform: isBlackboardMode
                ? "translateX(-100%)"
                : "translateX(0%)",
              background: C.card,
              display: "flex",
            }}
          >
            {presentation ? (
              <LiveClassView
                material={presentation}
                page={liveState?.currentPage ?? 1}
                screenShareStream={trainerScreenStream}
                isHost={false}
              />
            ) : (
              <div
                style={{
                  flex: 1,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "center",
                  textAlign: "center",
                }}
              >
                <div
                  style={{
                    width: 80,
                    height: 80,
                    borderRadius: 999,
                    background: C.medBlueBg,
                    margin: "0 auto 20px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <svg
                    width="36"
                    height="36"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke={C.medBlue}
                    strokeWidth="2"
                  >
                    <circle cx="12" cy="12" r="10" />
                    <polyline points="12 6 12 12 16 14" />
                  </svg>
                </div>

                <p
                  style={{
                    fontSize: 20,
                    fontWeight: 500,
                    color: C.onSurface,
                  }}
                >
                  {isLive ? "Waiting for Trainer" : "Class is not live"}
                </p>

                <p style={{ color: C.onSurfaceVariant }}>
                  {isLive
                    ? "The presentation will appear here once it starts."
                    : "Please wait for the trainer to start the session."}
                </p>
              </div>
            )}
          </div>

          <div
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              left: 0,
              right: 0,
              transition: "transform 0.2s ease",
              transform: isBlackboardMode
                ? "translateX(0%)"
                : "translateX(100%)",
              display: "flex",
              background: "#1A1A1A",
            }}
          >
            <DrawingBlackboard
              isTrainer={false}
              strokes={liveState?.blackboardStrokes || []}
              lines={liveState?.blackboardLines || []}
              texts={liveState?.blackboardLabels || []}
              courseId={courseId!}
            />
          </div>

          {hasRaisedHand && !hasMicPermission && !hasCamPermission && (
            <div
              style={{
                position: "absolute",
                bottom: 96,
                left: "50%",
                transform: "translateX(-50%)",
                background: C.orangeBg,
                color: C.orange,
                padding: "6px 14px",
                borderRadius: 999,
                fontSize: 12,
                fontWeight: 600,
                zIndex: 11,
                whiteSpace: "nowrap",
                boxShadow:
                  "0 1px 3px rgba(0,0,0,0.12), 0 1px 2px rgba(0,0,0,0.10)",
              }}
            >
              🖐️ Hand raised — waiting for trainer activation…
            </div>
          )}

          {/* Floating classroom controls */}
          <div
            style={{
              position: "absolute",
              bottom: 24,
              left: "50%",
              transform: "translateX(-50%)",
              display: "flex",
              gap: 16,
              padding: 10,
              background: "rgba(45, 47, 49, 0.85)",
              backdropFilter: "blur(20px)",
              WebkitBackdropFilter: "blur(20px)",
              borderRadius: 32,
              border: "1px solid rgba(255,255,255,0.1)",
              zIndex: 10,
            }}
          >
            <button
              onClick={exitClassroom}
              style={{
                ...btnStyle,
                background: C.surfaceVariant,
                color: C.onSurface,
              }}
              title="Exit"
            >
              <svg
                width="22"
                height="22"
                viewBox="0 0 24 24"
                fill="currentColor"
              >
                <path d="M13 3a4 4 0 1 1 0 8 4 4 0 0 1 0-8z" />
                <path
                  d="M19 12l-4 4-4-4-4 4V3h12v9z"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                />
              </svg>
            </button>

            <button
              onClick={toggleMic}
              style={{
                ...btnStyle,
                position: "relative",
                background: isMicOn ? C.green : C.surfaceVariant,
                color: isMicOn ? "#fff" : C.onSurface,
                opacity: !hasMicPermission && !isMicOn ? 0.65 : 1,
              }}
              title={hasMicPermission ? "Mic" : "Mic locked"}
            >
              {isMicOn ? (
                <svg
                  width="22"
                  height="22"
                  viewBox="0 0 24 24"
                  fill="currentColor"
                >
                  <path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3z" />
                  <path
                    d="M19 11c0 3.86-3.14 7-7 7s-7-3.14-7-7"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  />
                  <line
                    x1="12"
                    y1="19"
                    x2="12"
                    y2="22"
                    stroke="currentColor"
                    strokeWidth="2"
                  />
                </svg>
              ) : (
                <svg
                  width="22"
                  height="22"
                  viewBox="0 0 24 24"
                  fill="currentColor"
                >
                  <line
                    x1="2"
                    y1="2"
                    x2="22"
                    y2="22"
                    stroke="currentColor"
                    strokeWidth="2"
                  />
                  <path
                    d="M9 5a3 3 0 0 1 5.94-.6"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  />
                  <path
                    d="M15 9v2c0 .3-.03.59-.08.87L9.41 6.36C9.76 6.13 10 5.79 10 5v4.59l2.7 2.7H15z"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  />
                </svg>
              )}

              {!hasMicPermission && !isMicOn && (
                <span style={lockBadgeStyle}>🔒</span>
              )}
            </button>

            <button
              onClick={toggleCam}
              style={{
                ...btnStyle,
                position: "relative",
                background: isCamOn ? C.medBlue : C.surfaceVariant,
                color: isCamOn ? "#fff" : C.onSurface,
                opacity: !hasCamPermission && !isCamOn ? 0.65 : 1,
              }}
              title={hasCamPermission ? "Camera" : "Camera locked"}
            >
              {isCamOn ? (
                <svg
                  width="22"
                  height="22"
                  viewBox="0 0 24 24"
                  fill="currentColor"
                >
                  <path d="M17 10.5V7a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3.5l4 4v-11l-4 4z" />
                </svg>
              ) : (
                <svg
                  width="22"
                  height="22"
                  viewBox="0 0 24 24"
                  fill="currentColor"
                >
                  <line
                    x1="2"
                    y1="2"
                    x2="22"
                    y2="22"
                    stroke="currentColor"
                    strokeWidth="2"
                  />
                  <path
                    d="M17 10.5V7a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3.5l4 4v-11l-4 4z"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  />
                </svg>
              )}

              {!hasCamPermission && !isCamOn && (
                <span style={lockBadgeStyle}>🔒</span>
              )}
            </button>

            <button
              onClick={toggleRaiseHand}
              style={{
                ...btnStyle,
                background: hasRaisedHand ? C.orange : C.surfaceVariant,
                color: hasRaisedHand ? "#fff" : C.onSurface,
              }}
              title="Raise Hand"
            >
              <svg
                width="22"
                height="22"
                viewBox="0 0 24 24"
                fill="currentColor"
              >
                <path d="M7 11V5.5a1.5 1.5 0 0 1 3 0V11h1V3.5a1.5 1.5 0 0 1 3 0V11h1V5.5a1.5 1.5 0 0 1 3 0V15a7 7 0 0 1-14 0V8.5a1.5 1.5 0 0 1 3 0V11h1z" />
              </svg>
            </button>
          </div>

          {isCamOn && localVideoTrack && (
            <div
              style={{
                position: "absolute",
                bottom: 32,
                right: 32,
                width: 160,
                height: 110,
                borderRadius: 16,
                overflow: "hidden",
                border: `3px solid ${C.green}`,
                boxShadow:
                  "0 1px 3px rgba(0,0,0,0.12), 0 2px 6px rgba(0,0,0,0.08)",
                zIndex: 10,
                background: "#000",
              }}
            >
              <video
                autoPlay
                muted
                playsInline
                ref={(el) => {
                  if (el && localVideoTrack) {
                    const stream = new MediaStream([localVideoTrack]);

                    if (el.srcObject !== stream) {
                      el.srcObject = stream;
                    }
                  }
                }}
                style={{
                  width: "100%",
                  height: "100%",
                  objectFit: "cover",
                  transform: "scaleX(-1)",
                }}
              />
            </div>
          )}

          {trainerVideoTrack && (
            <div style={videoTileContainerStyle}>
              <video
                autoPlay
                muted
                playsInline
                ref={(el) => {
                  if (el && trainerVideoTrack) {
                    const stream = new MediaStream([trainerVideoTrack]);

                    if (el.srcObject !== stream) {
                      el.srcObject = stream;
                    }
                  }
                }}
                style={{
                  width: "100%",
                  height: "100%",
                  objectFit: "cover",
                  transform: "scaleX(-1)",
                }}
              />

              <button
                onClick={() => setIsVideoExpanded(!isVideoExpanded)}
                style={{
                  position: "absolute",
                  top: 8,
                  right: 8,
                  background: "rgba(0,0,0,0.5)",
                  border: "none",
                  color: "#fff",
                  borderRadius: 999,
                  padding: "6px 12px",
                  cursor: "pointer",
                  fontSize: 12,
                  fontWeight: 600,
                }}
              >
                {isVideoExpanded ? "Collapse" : "Expand"}
              </button>
            </div>
          )}
        </div>

        <div
          style={{
            width: chatWidth,
            minWidth: 0,
            transition: "width 0.3s cubic-bezier(0.4,0,0.2,1)",
            flexShrink: 0,
            borderLeft: isChatOpen ? `1px solid ${C.separator}` : "none",
            background: C.inverseSurface,
            overflow: "hidden",
          }}
        >
          <ClassChat
            courseId={courseId || ""}
            isChatOpen={isChatOpen}
            toggleChatOpen={() => setIsChatOpen(!isChatOpen)}
            isCamOn={isCamOn}
            onToggleCam={toggleCam}
          />
        </div>

        {!isChatOpen && (
          <button
            onClick={() => setIsChatOpen(true)}
            title="Open chat"
            style={{
              position: "absolute",
              right: 20,
              bottom: 100,
              width: 52,
              height: 52,
              borderRadius: 16,
              background: C.medBlue,
              border: "none",
              color: "#fff",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              boxShadow:
                "0 2px 6px rgba(11,87,208,0.35), 0 1px 3px rgba(11,87,208,0.25)",
              zIndex: 20,
              transition: "transform 0.15s ease, box-shadow 0.15s ease",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.transform = "scale(1.08)";
              e.currentTarget.style.boxShadow =
                "0 3px 8px rgba(11,87,208,0.45), 0 1px 3px rgba(11,87,208,0.3)";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.transform = "scale(1)";
              e.currentTarget.style.boxShadow =
                "0 2px 6px rgba(11,87,208,0.35), 0 1px 3px rgba(11,87,208,0.25)";
            }}
          >
            <svg
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
          </button>
        )}
      </div>

      <DownloadCenter
        open={downloadOpen}
        files={courseFiles}
        resolveMaterial={resolveMaterial}
        autoStartId={autoDownloadId}
        onClose={() => {
          setDownloadOpen(false);
          setAutoDownloadId(null);
        }}
      />

      <MediaHelpModal
        problem={mediaProblem}
        onClose={() => setMediaProblem(null)}
      />
    </div>
  );
}
