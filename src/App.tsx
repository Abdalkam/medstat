// src/App.tsx — root router.
//
// CHANGES vs your original (to wire the Library button):
//   1. Added import:  import AdminBookUpload from "./admin/AdminBookUpload";
//   2. Added route (inside the /admin parent, next to `wallet`):
//        <Route path="library" element={<AdminBookUpload />} />
// Nothing else was touched. Replace your src/App.tsx with this file, then
// ensure src/admin/AdminBookUpload.tsx exists (the component file).

import { BrowserRouter, Routes, Route, Navigate, useNavigate } from "react-router-dom";
import { useEffect, useState, useCallback } from "react";
import { DailyProvider } from "@daily-co/daily-react";

// AUTH & LOADING
import Startup from "./auth/startup";
import PhoneEntry from "./auth/PhoneEntry";
import VerifyCode from "./auth/VerifyCode";
import RegisterAdmin from "./auth/RegisterAdmin";

// LAYOUTS
import AdminLayout from "./admin/AdminLayout";

// ADMIN
import AdminDashboard from "./admin/AdminDashboard";
import WalletDashboard from "./admin/WalletDashboard";
import AdminBookUpload from "./admin/AdminBookUpload";
import UserManagement from "./admin/UserManagement";
import CourseManagement from "./admin/CourseManagement";
import SMSManagement from "./admin/SMSManagement";
import Settings from "./admin/Settings";

// FORMS — ADMIN
import AdminForms from "./admin/AdminForms";
import AdminFormBuilder from "./admin/AdminFormBuilder";
import AdminFormSubmissions from "./admin/AdminFormSubmissions";

// TRAINER
import TrainerDashboard from "./trainer/TrainerDashboard";
import UploadMaterials from "./trainer/UploadMaterials";
import TrainerLiveClassroom from "./trainer/TrainerLiveClassroom";
import TrainerAssignments from "./trainer/TrainerAssignments";
import AssignmentBuilder from "./trainer/AssignmentBuilder";
import TrainerSubmissions from "./trainer/TrainerSubmissions";

// USER
import UserDashboard from "./user/UserDashboard";
import Classroom from "./user/Classroom";
import UserAssignments from "./user/UserAssignments";
import UserAssignmentTaker from "./user/UserAssignmentTaker";

// SHARED FORMS — visible to trainers AND trainees
import FormFiller, { FormsHome } from "./components/FormFiller";

// COMPONENTS
import ProfileSettings from "./components/ProfileSettings";

// 🛑 BLOCK NATIVE BROWSER DIALOGS
if (typeof window !== "undefined") {
    window.alert = (message) => { console.warn("🚨 ALERT SUPPRESSED:", message); };
    window.confirm = (message) => { console.warn("🚨 CONFIRM SUPPRESSED (auto-false):", message); return false; };
    window.prompt = (message, _default) => { console.warn("🚨 PROMPT SUPPRESSED (auto-null):", message); return null; };
}

// Safe JSON parse — never throws, even on corrupted/legacy localStorage
// entries (same helper AppBar.tsx and Login.tsx use).
function safeParse<T>(json: string | null, fallback: T): T {
    try {
        return json ? (JSON.parse(json) as T) : fallback;
    } catch {
        return fallback;
    }
}

/* ============================================================================
   RegisterFlow — 3-step registration wizard coordinator:
   PhoneEntry (phone + OTP) -> VerifyCode (OTP code) -> RegisterAdmin
   (institution + admin account). Route: /register.
   ============================================================================ */
function RegisterFlow() {
    const navigate = useNavigate();
    const [step, setStep] = useState<"phone" | "verify" | "details">("phone");
    const [phone, setPhone] = useState("");
    const [tempToken, setTempToken] = useState("");

    function handleComplete(user: any) {
        if (!user) {
            // RegisterAdmin bounced us (phone already registered) -> login.
            navigate("/login", { replace: true });
            return;
        }
        // Success: RegisterAdmin already stored currentUser + authToken and
        // fired authStateChanged; "/" redirects logged-in users to dashboard.
        navigate("/", { replace: true });
    }

    return (
        <>
            {step === "phone" && (
                <PhoneEntry
                    onSent={(p) => { setPhone(p); setStep("verify"); }}
                    onBack={() => navigate("/login", { replace: true })}
                />
            )}
            {step === "verify" && (
                <VerifyCode
                    phone={phone}
                    onVerified={(t) => { setTempToken(t); setStep("details"); }}
                    onBack={() => setStep("phone")}
                />
            )}
            {step === "details" && (
                <RegisterAdmin
                    phone={phone}
                    tempToken={tempToken}
                    onComplete={handleComplete}
                    onBack={() => setStep("verify")}
                />
            )}
        </>
    );
}

export default function App() {
    const [currentUser, setCurrentUser] = useState<any>(() =>
        safeParse<Record<string, any> | null>(localStorage.getItem("currentUser"), null)
    );

    // ✅ SILENT TAURI AUTO-UPDATE (No UI)
    useEffect(() => {
        const checkTauriUpdate = async () => {
            if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;

            try {
                const { check } = await import('@tauri-apps/plugin-updater');
                const { relaunch } = await import('@tauri-apps/plugin-process');

                const update = await check();
                if (update) {
                    // Download and install completely silently
                    await update.downloadAndInstall();
                    await relaunch();
                }
            } catch (err) {
                console.error('Tauri update check failed:', err);
            }
        };

        const timer = setTimeout(checkTauriUpdate, 5000);
        return () => clearTimeout(timer);
    }, []);

    useEffect(() => {
        const loadUser = () => {
            const parsedUser = safeParse<Record<string, any> | null>(localStorage.getItem("currentUser"), null);
            setCurrentUser((prev: any) => {
                if (prev?.id === parsedUser?.id) return prev;
                return parsedUser;
            });
        };
        loadUser();
        // Login.tsx and AppBar.tsx dispatch "userChanged"; other flows dispatch
        // "authStateChanged". Listen to BOTH so the route guards see the session
        // the instant it changes — otherwise navigating right after login still
        // sees a stale (null) user and bounces back to /login. "storage" keeps
        // login/logout in sync across browser tabs.
        window.addEventListener("userChanged", loadUser);
        window.addEventListener("authStateChanged", loadUser);
        window.addEventListener("storage", loadUser);
        return () => {
            window.removeEventListener("userChanged", loadUser);
            window.removeEventListener("authStateChanged", loadUser);
            window.removeEventListener("storage", loadUser);
        };
    }, []);

    const normalizeRole = (role: unknown): "admin" | "trainer" | "trainee" | "unknown" => {
        const value = String(role ?? "").trim().toLowerCase();
        if (["admin", "owner", "super_admin", "superadmin"].includes(value)) return "admin";
        if (["trainer", "teacher"].includes(value)) return "trainer";
        if (["trainee", "user", "learner", "member"].includes(value)) return "trainee";
        return "unknown";
    };

    const getDashboardPath = (role: string) => {
        const normalized = normalizeRole(role);
        if (normalized === "admin") return "/admin";
        if (normalized === "trainer") return "/trainer";
        return "/user";
    };

    const ProtectedAdmin = useCallback(({ children }: { children: React.ReactNode }) => {
        if (!currentUser) return <Navigate to="/login" replace />;
        if (normalizeRole(currentUser.role) !== "admin") return <Navigate to={getDashboardPath(currentUser.role)} replace />;
        return <>{children}</>;
    }, [currentUser]);

    const ProtectedTrainer = useCallback(({ children }: { children: React.ReactNode }) => {
        if (!currentUser) return <Navigate to="/login" replace />;
        const role = normalizeRole(currentUser.role);
        if (role !== "trainer" && role !== "admin") return <Navigate to={getDashboardPath(currentUser.role)} replace />;
        return <>{children}</>;
    }, [currentUser]);

    const ProtectedUser = useCallback(({ children }: { children: React.ReactNode }) => {
        if (!currentUser) return <Navigate to="/login" replace />;
        if (normalizeRole(currentUser.role) !== "trainee") return <Navigate to={getDashboardPath(currentUser.role)} replace />;
        return <>{children}</>;
    }, [currentUser]);

    // Any logged-in role may use shared forms (trainer, trainee, admin)
    const ProtectedAll = useCallback(({ children }: { children: React.ReactNode }) => {
        if (!currentUser) return <Navigate to="/login" replace />;
        return <>{children}</>;
    }, [currentUser]);

    // Unknown URL — log it so routing bugs are visible, then send the user
    // to their dashboard (or login) instead of bouncing through /login.
    const Fallback = useCallback(() => {
        console.warn("⚠ Unmatched route:", window.location.pathname);
        return <Navigate to={currentUser ? getDashboardPath(currentUser.role) : "/login"} replace />;
    }, [currentUser]);

    return (
        <DailyProvider>
            <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, "") || "/"}>
                {/* Authentication and registration must never wait for background sync. */}
                <Routes>
                        {/* Startup bootstraps auth and renders the updated Login page
                            (AppBar in login mode — no logo, no avatar). A signed-in
                            user is bounced straight to their dashboard. */}
                        <Route path="/login" element={currentUser ? <Navigate to={getDashboardPath(currentUser.role)} replace /> : <Startup />} />
                        <Route path="/" element={currentUser ? <Navigate to={getDashboardPath(currentUser.role)} replace /> : <Startup />} />

                        {/* REGISTRATION — 3-step wizard, reached from the Startup
                            institution gate (no institution yet) or from the
                            "Create new institution" button on Login. */}
                        <Route path="/register" element={<RegisterFlow />} />

                        {/* ADMIN — main suite: ALL admin pages inside the layout, incl. Forms */}
                        <Route path="/admin" element={<ProtectedAdmin><AdminLayout user={currentUser} /></ProtectedAdmin>}>
                            <Route index element={<AdminDashboard />} />
                            <Route path="users" element={<UserManagement />} />
                            <Route path="courses" element={<CourseManagement />} />
                            <Route path="sms" element={<SMSManagement />} />
                            <Route path="settings" element={<Settings />} />

                            {/* MTN PREPAID WALLET — MoMo top-ups, balance & transactions */}
                            <Route path="wallet" element={<WalletDashboard />} />

                            {/* LIBRARY — upload / authorise / delete books & reading materials.
                                Self-contained component (loads its own tenantId / username /
                                courses), so it needs no props here. */}
                            <Route path="library" element={<AdminBookUpload />} />

                            {/* FORMS — inside the layout, like every other admin page.
                                The ONLY forms routes in this file. */}
                            <Route path="forms" element={<AdminForms />} />
                            <Route path="forms/new" element={<AdminFormBuilder />} />
                            <Route path="forms/:formId/edit" element={<AdminFormBuilder />} />
                            <Route path="forms/:formId/responses" element={<AdminFormSubmissions />} />
                            <Route path="forms/:formId/submissions" element={<AdminFormSubmissions />} />
                        </Route>

                        {/* TRAINER */}
                        <Route path="/trainer" element={<ProtectedTrainer><TrainerDashboard /></ProtectedTrainer>} />
                        <Route path="/trainer/settings" element={<ProtectedTrainer><ProfileSettings role="trainer" /></ProtectedTrainer>} />
                        <Route path="/trainer/upload/:courseId" element={<ProtectedTrainer><UploadMaterials /></ProtectedTrainer>} />
                        <Route path="/trainer/live/:courseId" element={<ProtectedTrainer><TrainerLiveClassroom /></ProtectedTrainer>} />
                        <Route path="/trainer/assignments/:courseId" element={<ProtectedTrainer><TrainerAssignments /></ProtectedTrainer>} />
                        <Route path="/trainer/assignment-builder/:courseId/:assignmentId?" element={<ProtectedTrainer><AssignmentBuilder /></ProtectedTrainer>} />
                        <Route path="/trainer/submissions/:assignmentId" element={<ProtectedTrainer><TrainerSubmissions /></ProtectedTrainer>} />

                        {/* USER */}
                        <Route path="/user" element={<ProtectedUser><UserDashboard /></ProtectedUser>} />
                        <Route path="/user/settings" element={<ProtectedUser><ProfileSettings role="trainee" /></ProtectedUser>} />
                        <Route path="/user/assignments/:courseId" element={<ProtectedUser><UserAssignments /></ProtectedUser>} />
                        <Route path="/user/assignment-taker/:assignmentId" element={<ProtectedUser><UserAssignmentTaker /></ProtectedUser>} />
                        <Route path="/user/classroom/:courseId" element={<ProtectedUser><Classroom /></ProtectedUser>} />

                        {/* SHARED FORMS — trainers AND trainees (admins too) */}
                        <Route path="/forms" element={<ProtectedAll><FormsHome /></ProtectedAll>} />
                        <Route path="/forms/:formId" element={<ProtectedAll><FormFiller /></ProtectedAll>} />

                        <Route path="*" element={<Fallback />} />
                </Routes>
            </BrowserRouter>
        </DailyProvider>
    );
}
