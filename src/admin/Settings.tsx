/* ============================================================================
   src/screens/Settings.tsx — institution settings (MD3)

     Manages the public.settings row for the signed-in admin's tenant:
       • Identity   — business_name, logo
       • Backgrounds — login_background (behind the sign-in card),
                       startup_image   (the boot/splash background)
       • Contact    — address, phone, email, website

     On Save the row is upserted (on conflict tenant_id) and the values are
     mirrored into localStorage "localBusinessSettings" in BOTH snake_case
     (the DB column names) and camelCase (legacy mirror), so Login.tsx and
     startup.tsx pick up the new background images without a reload.

     Image uploads try Supabase Storage first (bucket STORAGE_BUCKET); if the
     bucket is missing or the upload fails, they fall back to a base64 data
     URL stored directly in the TEXT column — so the screen works even before
     you have created a storage bucket.

     IMPORT PATH: assumes the supabase client lives at src/auth/supabase
     (the same client startup.tsx imports as "./supabase"). If yours lives
     elsewhere, adjust the one import line below.
   ============================================================================ */

import { useEffect, useRef, useState } from "react";
import { supabase } from "../auth/supabase";

/* ------------------------------------------------------------------ */
/* Config                                                               */
/* ------------------------------------------------------------------ */

const SETTINGS_TABLE = "settings";
/** Public Supabase Storage bucket for branding images. Create it in the
 *  Supabase dashboard (Storage → New bucket → Public). If you leave the
 *  default and the bucket doesn't exist yet, uploads silently fall back to
 *  base64 data URLs stored in the TEXT columns. */
const STORAGE_BUCKET = "branding";
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB

/* ------------------------------------------------------------------ */
/* MD3 design tokens (same family as Login.tsx / startup.tsx)           */
/* ------------------------------------------------------------------ */

const C = {
  primary: "#0B57D0",
  primaryDeep: "#0842A0",
  onPrimary: "#FFFFFF",
  primaryContainer: "#D3E3FD",
  onPrimaryContainer: "#041E49",
  surface: "#FFFFFF",
  background: "#F8FAFD",
  onSurface: "#1F1F1F",
  onSurfaceVariant: "#444746",
  surfaceVariant: "#E9EEF6",
  outline: "#747775",
  outlineVariant: "#C4C7C5",
  green: "#146C2E",
  greenBg: "#E6F4EA",
  red: "#B3261E",
  redBg: "#F9DEDC",
  blueBg: "#D3E3FD",
};

const FONT =
  "'Google Sans', 'Roboto', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

const SHADOW = {
  level1: "0 1px 2px 0 rgba(0,0,0,0.10), 0 1px 3px 1px rgba(0,0,0,0.07)",
  level2: "0 1px 2px 0 rgba(0,0,0,0.12), 0 2px 6px 2px rgba(0,0,0,0.08)",
};

const MOTION = "all 0.2s cubic-bezier(0.2, 0, 0, 1)";

const CSS = `
.set-root {
  min-height: 100vh; min-height: 100dvh;
  box-sizing: border-box;
  background: ${C.background};
  font-family: ${FONT};
  color: ${C.onSurface};
  padding: clamp(14px, 3vh, 28px) clamp(14px, 4vw, 24px)
           calc(20px + env(safe-area-inset-bottom));
  -webkit-tap-highlight-color: transparent;
}
.set-wrap { width: 100%; max-width: 720px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
.set-header { display: flex; flex-direction: column; gap: 4px; padding: 4px 2px 6px; }
.set-title { font-size: clamp(22px, 5vw, 28px); font-weight: 600; margin: 0; letter-spacing: 0.1px; }
.set-subtitle { font-size: 14px; color: ${C.onSurfaceVariant}; margin: 0; line-height: 1.5; }
.set-card {
  background: ${C.surface};
  border-radius: 20px;
  box-shadow: ${SHADOW.level1};
  padding: clamp(16px, 3vw, 22px);
  display: flex; flex-direction: column; gap: 14px;
}
.set-card-title { font-size: 15px; font-weight: 600; color: ${C.onSurface}; margin: 0; letter-spacing: 0.2px; }
.set-card-desc { font-size: 12.5px; color: ${C.onSurfaceVariant}; margin: -8px 0 0; line-height: 1.5; }
.set-banner {
  display: flex; align-items: flex-start; gap: 10px;
  border-radius: 12px; padding: 11px 13px;
  font-size: 13.5px; line-height: 1.5;
}
.set-banner svg { flex-shrink: 0; margin-top: 1px; }
/* ---------- outlined text field (mirrors Login.tsx) ---------- */
.set-field {
  position: relative; display: flex; align-items: center;
  height: 56px; border-radius: 12px;
  background: ${C.surface};
  border: 1px solid ${C.outlineVariant};
  transition: ${MOTION};
}
.set-field:focus-within { border-color: ${C.primary}; box-shadow: inset 0 0 0 1px ${C.primary}; }
.set-input {
  flex: 1; min-width: 0; height: 100%;
  border: none; outline: none; background: transparent;
  padding: 0 16px;
  font-family: inherit; font-size: 16px; color: ${C.onSurface};
}
.set-float {
  position: absolute; left: 14px; top: 50%;
  transform: translateY(-50%);
  color: ${C.onSurfaceVariant};
  font-size: 15px;
  pointer-events: none;
  transition: ${MOTION};
  white-space: nowrap;
  background: ${C.surface};
  padding: 0 4px;
}
.set-field:focus-within .set-float,
.set-field.set-filled .set-float {
  top: 0; transform: translateY(-50%) scale(0.76);
  transform-origin: left center;
}
.set-field:focus-within .set-float { color: ${C.primary}; }
/* ---------- textarea ---------- */
.set-area {
  position: relative; border-radius: 12px;
  background: ${C.surface}; border: 1px solid ${C.outlineVariant};
  transition: ${MOTION};
}
.set-area:focus-within { border-color: ${C.primary}; box-shadow: inset 0 0 0 1px ${C.primary}; }
.set-area textarea {
  width: 100%; min-height: 84px; resize: vertical;
  border: none; outline: none; background: transparent;
  padding: 16px; font-family: inherit; font-size: 16px; color: ${C.onSurface};
  line-height: 1.5; box-sizing: border-box;
}
.set-area-label {
  position: absolute; left: 12px; top: 0; transform: translateY(-50%) scale(0.76);
  transform-origin: left center; background: ${C.surface}; padding: 0 4px;
  color: ${C.onSurfaceVariant}; font-size: 15px; pointer-events: none;
}
.set-area:focus-within .set-area-label { color: ${C.primary}; }
/* ---------- image field ---------- */
.set-imgfield { display: flex; flex-direction: column; gap: 10px; }
.set-imgfield-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.set-imgfield-label { font-size: 14px; font-weight: 600; color: ${C.onSurface}; }
.set-imgfield-desc { font-size: 12.5px; color: ${C.onSurfaceVariant}; margin-top: 2px; line-height: 1.45; }
.set-imgfield-body { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
.set-img-preview {
  width: clamp(120px, 30vw, 160px); height: clamp(80px, 20vw, 100px);
  border-radius: 12px; border: 1px dashed ${C.outlineVariant};
  background: ${C.surfaceVariant};
  overflow: hidden; cursor: pointer; position: relative;
  display: flex; align-items: center; justify-content: center;
  transition: ${MOTION};
}
.set-img-preview:hover { border-color: ${C.primary}; }
.set-img-preview img { width: 100%; height: 100%; object-fit: cover; display: block; }
.set-img-placeholder { font-size: 12.5px; color: ${C.onSurfaceVariant}; }
.set-img-actions { display: flex; flex-direction: column; gap: 8px; }
.set-file-input { display: none; }
.set-btn {
  height: 44px; border: none; border-radius: 999px;
  font-family: inherit; font-size: 14px; font-weight: 600; letter-spacing: 0.2px;
  display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  cursor: pointer; padding: 0 18px; transition: ${MOTION};
  -webkit-tap-highlight-color: transparent;
}
.set-btn:active:not(:disabled) { transform: scale(0.985); }
.set-btn:disabled { opacity: 0.5; cursor: default; }
.set-btn-tonal { background: ${C.primaryContainer}; color: ${C.onPrimaryContainer}; }
.set-btn-tonal:hover:not(:disabled) { box-shadow: ${SHADOW.level1}; }
.set-btn-text { background: transparent; color: ${C.red}; }
.set-btn-text:hover:not(:disabled) { background: ${C.redBg}; }
.set-btn-filled { background: ${C.primary}; color: ${C.onPrimary}; box-shadow: ${SHADOW.level1}; height: 48px; width: 100%; }
.set-btn-filled:hover:not(:disabled) { box-shadow: ${SHADOW.level2}; background: ${C.primaryDeep}; }
.set-spinner {
  width: 18px; height: 18px; flex-shrink: 0;
  border-radius: 50%;
  border: 2.5px solid currentColor; border-top-color: transparent;
  animation: setSpin 0.8s linear infinite;
}
@keyframes setSpin { to { transform: rotate(360deg); } }
.set-actions { display: flex; flex-direction: column; gap: 8px; padding-top: 4px; }
@media (max-width: 480px) {
  .set-imgfield-body { flex-direction: column; align-items: stretch; }
  .set-img-preview { width: 100%; height: 110px; }
  .set-img-actions { flex-direction: row; }
  .set-btn { flex: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .set-root *, .set-root *::before, .set-root *::after { transition: none !important; animation-duration: 0.01ms !important; }
}
`;

/* ------------------------------------------------------------------ */
/* Helpers                                                              */
/* ------------------------------------------------------------------ */

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error("Could not read the selected file."));
    r.readAsDataURL(file);
  });
}

/** tenant_id of the signed-in admin, from the session cache. */
function tenantIdFromSession(): string | null {
  try {
    const cu = JSON.parse(localStorage.getItem("currentUser") || "null");
    return cu?.tenantId || cu?.tenant_id || null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Form state                                                           */
/* ------------------------------------------------------------------ */

type ImageFieldKey = "logo" | "loginBackground" | "startupImage";

interface FormState {
  id: string;
  businessName: string;
  address: string;
  phone: string;
  email: string;
  website: string;
  logo: string;
  loginBackground: string;
  startupImage: string;
}

const EMPTY_FORM: FormState = {
  id: "",
  businessName: "",
  address: "",
  phone: "",
  email: "",
  website: "",
  logo: "",
  loginBackground: "",
  startupImage: "",
};

/* ------------------------------------------------------------------ */
/* Small presentational pieces                                          */
/* ------------------------------------------------------------------ */

function IconAlert({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="9" />
      <line x1="12" y1="7.5" x2="12" y2="13" />
      <line x1="12" y1="16.2" x2="12" y2="16.3" />
    </svg>
  );
}

function IconCheck({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}

function IconImage({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <circle cx="9" cy="10" r="1.6" />
      <path d="M4 17l5-5 4 4 3-3 4 4" />
    </svg>
  );
}

function TextField(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  autoComplete?: string;
  inputMode?: "email" | "tel" | "text" | "url";
  disabled?: boolean;
}) {
  const filled = props.value.length > 0;
  return (
    <div className={`set-field${filled ? " set-filled" : ""}`}>
      <input
        className="set-input"
        type={props.type ?? "text"}
        value={props.value}
        placeholder=" "
        disabled={props.disabled}
        autoComplete={props.autoComplete}
        inputMode={props.inputMode}
        spellCheck={false}
        onChange={(e) => props.onChange(e.target.value)}
      />
      <label className="set-float">{props.label}</label>
    </div>
  );
}

function TextArea(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div className="set-area">
      <textarea
        value={props.value}
        placeholder=" "
        spellCheck={false}
        onChange={(e) => props.onChange(e.target.value)}
      />
      <label className="set-area-label">{props.label}</label>
    </div>
  );
}

function ImageField(props: {
  label: string;
  description: string;
  value: string;
  uploading: boolean;
  onUpload: (file: File) => void;
  onRemove: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <div className="set-imgfield">
      <div className="set-imgfield-head">
        <div>
          <div className="set-imgfield-label">{props.label}</div>
          <div className="set-imgfield-desc">{props.description}</div>
        </div>
      </div>
      <div className="set-imgfield-body">
        <div className="set-img-preview" onClick={() => inputRef.current?.click()} role="button" tabIndex={0}
          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); inputRef.current?.click(); } }}>
          {props.value ? (
            <img src={props.value} alt={props.label} />
          ) : (
            <span className="set-img-placeholder"><IconImage size={22} /></span>
          )}
        </div>
        <div className="set-img-actions">
          <button type="button" className="set-btn set-btn-tonal" disabled={props.uploading} onClick={() => inputRef.current?.click()}>
            {props.uploading ? <span className="set-spinner" /> : null}
            {props.uploading ? "Uploading…" : props.value ? "Replace" : "Upload image"}
          </button>
          {props.value ? (
            <button type="button" className="set-btn set-btn-text" onClick={props.onRemove}>Remove</button>
          ) : null}
        </div>
        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          className="set-file-input"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) props.onUpload(f);
            e.target.value = "";
          }}
        />
      </div>
    </div>
  );
}

function Banner(props: { kind: "error" | "success" | "info"; children: React.ReactNode }) {
  const conf = {
    error: { bg: C.redBg, color: C.red, Icon: IconAlert },
    success: { bg: C.greenBg, color: C.green, Icon: IconCheck },
    info: { bg: C.blueBg, color: C.onPrimaryContainer, Icon: IconAlert },
  }[props.kind];
  return (
    <div className="set-banner" style={{ background: conf.bg, color: conf.color }} role={props.kind === "error" ? "alert" : "status"}>
      <conf.Icon size={18} />
      <span>{props.children}</span>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* <Settings /> — default export                                        */
/* ------------------------------------------------------------------ */

export default function Settings() {
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState<ImageFieldKey | null>(null);
  const [msg, setMsg] = useState<{ kind: "error" | "success" | "info"; text: string } | null>(null);

  useEffect(() => { void load(); }, []);

  async function load() {
    const tenantId = tenantIdFromSession();
    if (!tenantId) {
      setLoading(false);
      setMsg({ kind: "error", text: "No tenant found — sign in as an admin first." });
      return;
    }
    try {
      const { data, error } = await supabase
        .from(SETTINGS_TABLE)
        .select("*")
        .eq("tenant_id", tenantId)
        .maybeSingle();
      if (error) throw error;
      if (data) {
        setForm({
          id: String(data.id ?? ""),
          businessName: String(data.business_name ?? ""),
          address: String(data.address ?? ""),
          phone: String(data.phone ?? ""),
          email: String(data.email ?? ""),
          website: String(data.website ?? ""),
          logo: String(data.logo ?? ""),
          loginBackground: String(data.login_background ?? ""),
          startupImage: String(data.startup_image ?? ""),
        });
      } else {
        // No row yet — generate an id for the eventual insert.
        setForm((f) => ({ ...f, id: newId() }));
      }
    } catch (e: any) {
      setMsg({ kind: "error", text: `Could not load settings: ${e?.message || e}` });
    } finally {
      setLoading(false);
    }
  }

  async function handleUpload(field: ImageFieldKey, file: File) {
    if (!file.type.startsWith("image/")) {
      setMsg({ kind: "error", text: "Please choose an image file." });
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      setMsg({ kind: "error", text: "That image is too large (max 5 MB)." });
      return;
    }
    setUploading(field);
    setMsg(null);
    try {
      const tenantId = tenantIdFromSession();
      let value = "";
      // 1. Try Supabase Storage (works if the bucket exists + is public).
      if (tenantId && STORAGE_BUCKET) {
        try {
          const ext = (file.name.split(".").pop() || "img").toLowerCase();
          const path = `${tenantId}/${field}.${ext}`;
          const up = await supabase
            .storage
            .from(STORAGE_BUCKET)
            .upload(path, file, { upsert: true, contentType: file.type });
          if (!up.error) {
            const pub = supabase.storage.from(STORAGE_BUCKET).getPublicUrl(path);
            value = pub.data?.publicUrl || "";
          }
        } catch {
          /* fall through to base64 */
        }
      }
      // 2. Fallback: base64 data URL stored directly in the TEXT column.
      if (!value) value = await fileToDataUrl(file);
      setForm((f) => ({ ...f, [field]: value }));
      setMsg({ kind: "success", text: "Image added — press Save to keep it." });
    } catch (e: any) {
      setMsg({ kind: "error", text: `Upload failed: ${e?.message || e}` });
    } finally {
      setUploading(null);
    }
  }

  function handleRemove(field: ImageFieldKey) {
    setForm((f) => ({ ...f, [field]: "" }));
  }

  async function save() {
    const tenantId = tenantIdFromSession();
    if (!tenantId) {
      setMsg({ kind: "error", text: "No tenant found — sign in as an admin first." });
      return;
    }
    const id = form.id || newId();
    setBusy(true);
    setMsg(null);
    try {
      const payload = {
        id,
        tenant_id: tenantId,
        business_name: form.businessName.trim() || null,
        address: form.address.trim() || null,
        phone: form.phone.trim() || null,
        email: form.email.trim() || null,
        website: form.website.trim() || null,
        logo: form.logo || null,
        login_background: form.loginBackground || null,
        startup_image: form.startupImage || null,
        updated_at: new Date().toISOString(),
      };
      const { error } = await supabase
        .from(SETTINGS_TABLE)
        .upsert(payload, { onConflict: "tenant_id" });
      if (error) throw error;
      // Mirror to localStorage so Login.tsx / startup.tsx pick up the new
      // background images immediately (no reload needed). Write BOTH casings
      // — snake_case (DB column) and camelCase (legacy) — so every reader
      // resolves regardless of which it checks first.
      cacheSettings(payload);
      setForm((f) => ({ ...f, id }));
      setMsg({ kind: "success", text: "Settings saved." });
    } catch (e: any) {
      setMsg({ kind: "error", text: `Save failed: ${e?.message || e}` });
    } finally {
      setBusy(false);
    }
  }

  function cacheSettings(payload: any): void {
    try {
      let prev: any = {};
      try {
        prev = JSON.parse(localStorage.getItem("localBusinessSettings") || "{}");
      } catch { /* corrupt cache — start fresh */ }
      const next = {
        ...prev,
        businessName: payload.business_name ?? prev.businessName,
        business_name: payload.business_name ?? prev.business_name,
        address: payload.address ?? prev.address,
        phone: payload.phone ?? prev.phone,
        email: payload.email ?? prev.email,
        website: payload.website ?? prev.website,
        logo: payload.logo ?? prev.logo,
        login_background: payload.login_background ?? prev.login_background,
        loginBackground: payload.login_background ?? prev.loginBackground,
        startup_image: payload.startup_image ?? prev.startup_image,
        startupImage: payload.startup_image ?? prev.startupImage,
      };
      localStorage.setItem("localBusinessSettings", JSON.stringify(next));
    } catch {
      /* storage full / blocked — the DB row is still saved; non-fatal */
    }
  }

  const set = (patch: Partial<FormState>) => setForm((f) => ({ ...f, ...patch }));

  return (
    <div className="set-root">
      <style>{CSS}</style>
      <div className="set-wrap">
        <div className="set-header">
          <h1 className="set-title">Institution settings</h1>
          <p className="set-subtitle">
            Branding, sign-in and boot backgrounds, and contact details for your institution.
          </p>
        </div>

        {msg && <Banner kind={msg.kind}>{msg.text}</Banner>}

        {/* Identity */}
        <section className="set-card">
          <h2 className="set-card-title">Identity</h2>
          <TextField
            label="Institution name"
            value={form.businessName}
            onChange={(v) => set({ businessName: v })}
            autoComplete="organization"
          />
          <ImageField
            label="Logo"
            description="Shown in the app bar and on printed materials."
            value={form.logo}
            uploading={uploading === "logo"}
            onUpload={(f) => void handleUpload("logo", f)}
            onRemove={() => handleRemove("logo")}
          />
        </section>

        {/* Backgrounds */}
        <section className="set-card">
          <h2 className="set-card-title">Sign-in &amp; startup backgrounds</h2>
          <p className="set-card-desc">
            Both are optional. Use a wide image (roughly 16:9) for the best fit.
          </p>
          <ImageField
            label="Login background"
            description="Shown behind the sign-in card on the login screen."
            value={form.loginBackground}
            uploading={uploading === "loginBackground"}
            onUpload={(f) => void handleUpload("loginBackground", f)}
            onRemove={() => handleRemove("loginBackground")}
          />
          <ImageField
            label="Startup image"
            description="Shown as the full-screen background while the app boots (the splash screen)."
            value={form.startupImage}
            uploading={uploading === "startupImage"}
            onUpload={(f) => void handleUpload("startupImage", f)}
            onRemove={() => handleRemove("startupImage")}
          />
        </section>

        {/* Contact */}
        <section className="set-card">
          <h2 className="set-card-title">Contact</h2>
          <TextArea
            label="Address"
            value={form.address}
            onChange={(v) => set({ address: v })}
          />
          <TextField
            label="Phone"
            value={form.phone}
            onChange={(v) => set({ phone: v })}
            type="tel"
            autoComplete="tel"
            inputMode="tel"
          />
          <TextField
            label="Email"
            value={form.email}
            onChange={(v) => set({ email: v })}
            type="email"
            autoComplete="email"
            inputMode="email"
          />
          <TextField
            label="Website"
            value={form.website}
            onChange={(v) => set({ website: v })}
            type="url"
            inputMode="url"
            autoComplete="url"
          />
        </section>

        <div className="set-actions">
          <button
            type="button"
            className="set-btn set-btn-filled"
            onClick={() => void save()}
            disabled={busy || loading}
          >
            {busy ? <><span className="set-spinner" /> Saving…</> : "Save settings"}
          </button>
        </div>
      </div>
    </div>
  );
}

function newId(): string {
  try {
    if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
      return crypto.randomUUID();
    }
  } catch { /* ignore */ }
  return `set_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export { Settings };
 