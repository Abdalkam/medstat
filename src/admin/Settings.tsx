
/* ============================================================================
   src/admin/Settings.tsx — Medstat Initiative institution settings

   Features:
   - MD3 interface
   - Institution identity and contact information
   - Logo, login background and startup image
   - Supabase Storage uploads with compressed base64 fallback
   - Authenticated MedStat backend for settings load/save
   - Tenant ID is verified and enforced by the backend JWT middleware
   - Local cache synchronization and settingsChanged event
   ============================================================================ */

import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { supabase } from "../auth/supabase";

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

const API_BASE_URL = import.meta.env.PROD
  ? "https://medstat-3rxl.onrender.com"
  : "";

const STORAGE_BUCKET = "branding";
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_DATAURL_CHARS = 2 * 1024 * 1024;
const FALLBACK_MAX_EDGE = 1600;

/* -------------------------------------------------------------------------- */
/* MD3 design tokens                                                           */
/* -------------------------------------------------------------------------- */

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
  level1:
    "0 1px 2px 0 rgba(0,0,0,0.10), 0 1px 3px 1px rgba(0,0,0,0.07)",
  level2:
    "0 1px 2px 0 rgba(0,0,0,0.12), 0 2px 6px 2px rgba(0,0,0,0.08)",
};

const MOTION = "all 0.2s cubic-bezier(0.2, 0, 0, 1)";

const CSS = `
.set-root {
  min-height:100vh;
  min-height:100dvh;
  box-sizing:border-box;
  background:${C.background};
  font-family:${FONT};
  color:${C.onSurface};
  padding:clamp(14px,3vh,28px) clamp(14px,4vw,24px)
    calc(20px + env(safe-area-inset-bottom));
  -webkit-tap-highlight-color:transparent;
}
.set-wrap {
  width:100%;
  max-width:720px;
  margin:0 auto;
  display:flex;
  flex-direction:column;
  gap:16px;
}
.set-header {
  display:flex;
  flex-direction:column;
  gap:4px;
  padding:4px 2px 6px;
}
.set-title {
  font-size:clamp(22px,5vw,28px);
  font-weight:600;
  margin:0;
  letter-spacing:.1px;
}
.set-subtitle {
  font-size:14px;
  color:${C.onSurfaceVariant};
  margin:0;
  line-height:1.5;
}
.set-card {
  background:${C.surface};
  border-radius:20px;
  box-shadow:${SHADOW.level1};
  padding:clamp(16px,3vw,22px);
  display:flex;
  flex-direction:column;
  gap:14px;
}
.set-card-title {
  font-size:15px;
  font-weight:600;
  color:${C.onSurface};
  margin:0;
  letter-spacing:.2px;
}
.set-card-desc {
  font-size:12.5px;
  color:${C.onSurfaceVariant};
  margin:-8px 0 0;
  line-height:1.5;
}
.set-banner {
  display:flex;
  align-items:flex-start;
  gap:10px;
  border-radius:12px;
  padding:11px 13px;
  font-size:13.5px;
  line-height:1.5;
}
.set-banner svg { flex-shrink:0; margin-top:1px; }
.set-field {
  position:relative;
  display:flex;
  align-items:center;
  height:56px;
  border-radius:12px;
  background:${C.surface};
  border:1px solid ${C.outlineVariant};
  transition:${MOTION};
}
.set-field:focus-within {
  border-color:${C.primary};
  box-shadow:inset 0 0 0 1px ${C.primary};
}
.set-input {
  flex:1;
  min-width:0;
  height:100%;
  border:none;
  outline:none;
  background:transparent;
  padding:0 16px;
  font-family:inherit;
  font-size:16px;
  color:${C.onSurface};
}
.set-float {
  position:absolute;
  left:14px;
  top:50%;
  transform:translateY(-50%);
  color:${C.onSurfaceVariant};
  font-size:15px;
  pointer-events:none;
  transition:${MOTION};
  white-space:nowrap;
  background:${C.surface};
  padding:0 4px;
}
.set-field:focus-within .set-float,
.set-field.set-filled .set-float {
  top:0;
  transform:translateY(-50%) scale(.76);
  transform-origin:left center;
}
.set-field:focus-within .set-float { color:${C.primary}; }
.set-area {
  position:relative;
  border-radius:12px;
  background:${C.surface};
  border:1px solid ${C.outlineVariant};
  transition:${MOTION};
}
.set-area:focus-within {
  border-color:${C.primary};
  box-shadow:inset 0 0 0 1px ${C.primary};
}
.set-area textarea {
  width:100%;
  min-height:84px;
  resize:vertical;
  border:none;
  outline:none;
  background:transparent;
  padding:16px;
  font-family:inherit;
  font-size:16px;
  color:${C.onSurface};
  line-height:1.5;
  box-sizing:border-box;
}
.set-area-label {
  position:absolute;
  left:12px;
  top:0;
  transform:translateY(-50%) scale(.76);
  transform-origin:left center;
  background:${C.surface};
  padding:0 4px;
  color:${C.onSurfaceVariant};
  font-size:15px;
  pointer-events:none;
}
.set-area:focus-within .set-area-label { color:${C.primary}; }
.set-imgfield {
  display:flex;
  flex-direction:column;
  gap:10px;
}
.set-imgfield-head {
  display:flex;
  align-items:flex-start;
  justify-content:space-between;
  gap:12px;
}
.set-imgfield-label {
  font-size:14px;
  font-weight:600;
  color:${C.onSurface};
}
.set-imgfield-desc {
  font-size:12.5px;
  color:${C.onSurfaceVariant};
  margin-top:2px;
  line-height:1.45;
}
.set-imgfield-body {
  display:flex;
  align-items:center;
  gap:14px;
  flex-wrap:wrap;
}
.set-img-preview {
  width:clamp(120px,30vw,160px);
  height:clamp(80px,20vw,100px);
  border-radius:12px;
  border:1px dashed ${C.outlineVariant};
  background:${C.surfaceVariant};
  overflow:hidden;
  cursor:pointer;
  position:relative;
  display:flex;
  align-items:center;
  justify-content:center;
  transition:${MOTION};
}
.set-img-preview:hover { border-color:${C.primary}; }
.set-img-preview img {
  width:100%;
  height:100%;
  object-fit:cover;
  display:block;
}
.set-img-placeholder {
  font-size:12.5px;
  color:${C.onSurfaceVariant};
}
.set-img-actions {
  display:flex;
  flex-direction:column;
  gap:8px;
}
.set-file-input { display:none; }
.set-btn {
  min-height:44px;
  border:none;
  border-radius:999px;
  font-family:inherit;
  font-size:14px;
  font-weight:600;
  letter-spacing:.2px;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  gap:8px;
  cursor:pointer;
  padding:0 18px;
  transition:${MOTION};
  -webkit-tap-highlight-color:transparent;
}
.set-btn:active:not(:disabled) { transform:scale(.985); }
.set-btn:disabled { opacity:.5; cursor:default; }
.set-btn-tonal {
  background:${C.primaryContainer};
  color:${C.onPrimaryContainer};
}
.set-btn-tonal:hover:not(:disabled) { box-shadow:${SHADOW.level1}; }
.set-btn-text {
  background:transparent;
  color:${C.red};
}
.set-btn-text:hover:not(:disabled) { background:${C.redBg}; }
.set-btn-filled {
  background:${C.primary};
  color:${C.onPrimary};
  box-shadow:${SHADOW.level1};
  height:48px;
  width:100%;
}
.set-btn-filled:hover:not(:disabled) {
  box-shadow:${SHADOW.level2};
  background:${C.primaryDeep};
}
.set-spinner {
  width:18px;
  height:18px;
  flex-shrink:0;
  border-radius:50%;
  border:2.5px solid currentColor;
  border-top-color:transparent;
  animation:setSpin .8s linear infinite;
}
@keyframes setSpin { to { transform:rotate(360deg); } }
.set-actions {
  display:flex;
  flex-direction:column;
  gap:8px;
  padding-top:4px;
}
@media(max-width:480px) {
  .set-imgfield-body {
    flex-direction:column;
    align-items:stretch;
  }
  .set-img-preview {
    width:100%;
    height:110px;
  }
  .set-img-actions { flex-direction:row; }
  .set-btn { flex:1; }
}
@media(prefers-reduced-motion:reduce) {
  .set-root *, .set-root *::before, .set-root *::after {
    transition:none !important;
    animation-duration:.01ms !important;
  }
}
`;

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();

    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () =>
      reject(new Error("Could not read the selected file."));

    reader.readAsDataURL(file);
  });
}

function imageToCompressedDataUrl(file: File): Promise<string> {
  return fileToDataUrl(file).then(
    (src) =>
      new Promise<string>((resolve) => {
        const img = new Image();

        img.onload = () => {
          try {
            const scale = Math.min(
              1,
              FALLBACK_MAX_EDGE / Math.max(img.width, img.height)
            );

            const width = Math.max(1, Math.round(img.width * scale));
            const height = Math.max(1, Math.round(img.height * scale));

            const canvas = document.createElement("canvas");
            canvas.width = width;
            canvas.height = height;

            const context = canvas.getContext("2d");

            if (!context) {
              resolve(src);
              return;
            }

            context.drawImage(img, 0, 0, width, height);

            const output =
              file.type === "image/png"
                ? canvas.toDataURL("image/png")
                : canvas.toDataURL("image/jpeg", 0.85);

            resolve(
              output && output.length < src.length ? output : src
            );
          } catch {
            resolve(src);
          }
        };

        img.onerror = () => resolve(src);
        img.src = src;
      })
  );
}

function tenantIdFromSession(): string | null {
  try {
    const user = JSON.parse(
      localStorage.getItem("currentUser") || "null"
    );

    return user?.tenantId || user?.tenant_id || null;
  } catch {
    return null;
  }
}

function getAuthToken(): string | null {
  try {
    const token = localStorage.getItem("authToken");

    if (!token || token === "offline-mode-pending-sync") {
      return null;
    }

    // A live MedStat JWT must have three segments.
    if (token.split(".").length !== 3) {
      return null;
    }

    return token;
  } catch {
    return null;
  }
}

async function settingsRequest(
  path: string,
  options: RequestInit = {}
): Promise<any> {
  const token = getAuthToken();

  if (!token) {
    throw new Error(
      "A valid online MedStat login is required to access institution settings."
    );
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...options.headers,
    },
  });

  const result = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      result?.error || `Settings request failed (${response.status}).`
    );
  }

  return result;
}

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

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

/* -------------------------------------------------------------------------- */
/* Icons                                                                      */
/* -------------------------------------------------------------------------- */

function IconAlert({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="12" cy="12" r="9" />
      <line x1="12" y1="7.5" x2="12" y2="13" />
      <line x1="12" y1="16.2" x2="12" y2="16.3" />
    </svg>
  );
}

function IconCheck({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}

function IconImage({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <circle cx="9" cy="10" r="1.6" />
      <path d="M4 17l5-5 4 4 3-3 4 4" />
    </svg>
  );
}

/* -------------------------------------------------------------------------- */
/* Form components                                                            */
/* -------------------------------------------------------------------------- */

function TextField(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  autoComplete?: string;
  inputMode?: "email" | "tel" | "text" | "url";
}) {
  const filled = props.value.length > 0;

  return (
    <div className={`set-field${filled ? " set-filled" : ""}`}>
      <input
        className="set-input"
        type={props.type ?? "text"}
        value={props.value}
        placeholder=" "
        autoComplete={props.autoComplete}
        inputMode={props.inputMode}
        spellCheck={false}
        onChange={(event) => props.onChange(event.target.value)}
      />
      <label className="set-float">{props.label}</label>
    </div>
  );
}

function TextArea(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="set-area">
      <textarea
        value={props.value}
        placeholder=" "
        spellCheck={false}
        onChange={(event) => props.onChange(event.target.value)}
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
          <div className="set-imgfield-desc">
            {props.description}
          </div>
        </div>
      </div>

      <div className="set-imgfield-body">
        <div
          className="set-img-preview"
          onClick={() => inputRef.current?.click()}
          role="button"
          tabIndex={0}
          aria-label={`Choose ${props.label}`}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              inputRef.current?.click();
            }
          }}
        >
          {props.value ? (
            <img src={props.value} alt={props.label} />
          ) : (
            <span className="set-img-placeholder">
              <IconImage size={22} />
            </span>
          )}
        </div>

        <div className="set-img-actions">
          <button
            type="button"
            className="set-btn set-btn-tonal"
            disabled={props.uploading}
            onClick={() => inputRef.current?.click()}
          >
            {props.uploading ? (
              <span className="set-spinner" />
            ) : null}
            {props.uploading
              ? "Uploading…"
              : props.value
                ? "Replace"
                : "Upload image"}
          </button>

          {props.value ? (
            <button
              type="button"
              className="set-btn set-btn-text"
              disabled={props.uploading}
              onClick={props.onRemove}
            >
              Remove
            </button>
          ) : null}
        </div>

        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          className="set-file-input"
          onChange={(event) => {
            const file = event.target.files?.[0];

            if (file) props.onUpload(file);

            event.target.value = "";
          }}
        />
      </div>
    </div>
  );
}

function Banner(props: {
  kind: "error" | "success" | "info";
  children: ReactNode;
}) {
  const config = {
    error: { bg: C.redBg, color: C.red, Icon: IconAlert },
    success: { bg: C.greenBg, color: C.green, Icon: IconCheck },
    info: {
      bg: C.blueBg,
      color: C.onPrimaryContainer,
      Icon: IconAlert,
    },
  }[props.kind];

  return (
    <div
      className="set-banner"
      style={{
        background: config.bg,
        color: config.color,
      }}
      role={props.kind === "error" ? "alert" : "status"}
    >
      <config.Icon size={18} />
      <span>{props.children}</span>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Settings page                                                              */
/* -------------------------------------------------------------------------- */

export default function Settings() {
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] =
    useState<ImageFieldKey | null>(null);

  const [msg, setMsg] = useState<{
    kind: "error" | "success" | "info";
    text: string;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      const tenantId = tenantIdFromSession();

      if (!tenantId) {
        if (!cancelled) {
          setLoading(false);
          setMsg({
            kind: "error",
            text: "No tenant found. Sign in as an institution administrator first.",
          });
        }
        return;
      }

      try {
        const result = await settingsRequest("/api/settings/get");

        if (cancelled) return;

        const data = result?.settings;

        if (data) {
          setForm({
            id: String(data.id ?? ""),
            businessName: String(data.business_name ?? ""),
            address: String(data.address ?? ""),
            phone: String(data.phone ?? ""),
            email: String(data.email ?? ""),
            website: String(data.website ?? ""),
            logo: String(data.logo ?? ""),
            loginBackground: String(
              data.login_background ?? ""
            ),
            startupImage: String(data.startup_image ?? ""),
          });

          cacheSettings(data);
        }
      } catch (error: any) {
        if (cancelled) return;

        // A tenant with no settings row is allowed to create one.
        if (
          String(error?.message || "").toLowerCase().includes(
            "no settings found"
          )
        ) {
          return;
        }

        setMsg({
          kind: "error",
          text: `Could not load settings: ${
            error?.message || error
          }`,
        });
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void load();

    return () => {
      cancelled = true;
    };
  }, []);

  /* ------------------------------------------------------------------------ */
  /* Image upload                                                             */
  /* ------------------------------------------------------------------------ */

  async function handleUpload(
    field: ImageFieldKey,
    file: File
  ) {
    if (!file.type.startsWith("image/")) {
      setMsg({
        kind: "error",
        text: "Please choose an image file.",
      });
      return;
    }

    if (file.size > MAX_IMAGE_BYTES) {
      setMsg({
        kind: "error",
        text: "That image is too large. Maximum size is 5 MB.",
      });
      return;
    }

    const tenantId = tenantIdFromSession();

    if (!tenantId) {
      setMsg({
        kind: "error",
        text: "No institution tenant found. Please sign in again.",
      });
      return;
    }

    setUploading(field);
    setMsg(null);

    try {
      let value = "";

      // First choice: upload image to Supabase Storage.
      if (STORAGE_BUCKET) {
        try {
          const extension = (
            file.name.split(".").pop() || "img"
          ).toLowerCase();

          const path = `${tenantId}/${field}.${extension}`;

          const uploadResult = await supabase.storage
            .from(STORAGE_BUCKET)
            .upload(path, file, {
              upsert: true,
              contentType: file.type,
            });

          if (!uploadResult.error) {
            const publicResult = supabase.storage
              .from(STORAGE_BUCKET)
              .getPublicUrl(path);

            if (publicResult.data?.publicUrl) {
              value = `${
                publicResult.data.publicUrl
              }?v=${Date.now()}`;
            }
          }
        } catch {
          // Continue to compressed fallback.
        }
      }

      // Fallback: compressed base64 data URL.
      if (!value) {
        const dataUrl = await imageToCompressedDataUrl(file);

        if (!dataUrl) {
          throw new Error(
            "Could not read the selected image."
          );
        }

        if (dataUrl.length > MAX_DATAURL_CHARS) {
          throw new Error(
            `The image is still ${(
              dataUrl.length /
              (1024 * 1024)
            ).toFixed(
              1
            )} MB after compression. It is too large to store inline. Configure the branding Storage bucket or choose a smaller image.`
          );
        }

        value = dataUrl;
      }

      setForm((previous) => ({
        ...previous,
        [field]: value,
      }));

      setMsg({
        kind: "success",
        text: "Image added. Press Save settings to keep it.",
      });
    } catch (error: any) {
      setMsg({
        kind: "error",
        text: `Image upload failed: ${
          error?.message || error
        }`,
      });
    } finally {
      setUploading(null);
    }
  }

  function handleRemove(field: ImageFieldKey) {
    setForm((previous) => ({
      ...previous,
      [field]: "",
    }));

    setMsg({
      kind: "info",
      text: "Image removed from the form. Save settings to apply the change.",
    });
  }

  /* ------------------------------------------------------------------------ */
  /* Cache synchronization                                                    */
  /* ------------------------------------------------------------------------ */

  function cacheSettings(payload: any) {
    try {
      let previous: any = {};

      try {
        previous = JSON.parse(
          localStorage.getItem("localBusinessSettings") || "{}"
        );
      } catch {
        previous = {};
      }

      const next = {
        ...previous,

        businessName: payload.business_name ?? "",
        business_name: payload.business_name ?? "",

        address: payload.address ?? "",
        phone: payload.phone ?? "",
        email: payload.email ?? "",
        website: payload.website ?? "",

        logo: payload.logo ?? "",

        login_background: payload.login_background ?? "",
        loginBackground: payload.login_background ?? "",

        startup_image: payload.startup_image ?? "",
        startupImage: payload.startup_image ?? "",
      };

      localStorage.setItem(
        "localBusinessSettings",
        JSON.stringify(next)
      );
    } catch {
      // Cache failure must not invalidate a successful database save.
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Save settings                                                            */
  /* ------------------------------------------------------------------------ */

  async function save() {
    if (!tenantIdFromSession()) {
      setMsg({
        kind: "error",
        text: "No tenant found. Please sign in again.",
      });
      return;
    }

    if (!getAuthToken()) {
      setMsg({
        kind: "error",
        text: "A valid online MedStat login is required to save settings.",
      });
      return;
    }

    if (uploading) {
      setMsg({
        kind: "info",
        text: "Please wait for the image upload to finish.",
      });
      return;
    }

    setBusy(true);
    setMsg(null);

    try {
      // The backend obtains tenant_id from the verified JWT.
      // Do not send a tenant ID or record ID from the browser.
      const result = await settingsRequest(
        "/api/settings/upsert",
        {
          method: "POST",
          body: JSON.stringify({
            business_name:
              form.businessName.trim() || null,

            address: form.address.trim() || null,
            phone: form.phone.trim() || null,
            email: form.email.trim() || null,
            website: form.website.trim() || null,

            logo: form.logo || null,
            login_background:
              form.loginBackground || null,
            startup_image: form.startupImage || null,
          }),
        }
      );

      const saved = result?.settings;

      if (!saved) {
        throw new Error(
          "The server did not return the saved settings."
        );
      }

      // Update form with authoritative server response.
      setForm({
        id: String(saved.id ?? ""),
        businessName: String(saved.business_name ?? ""),
        address: String(saved.address ?? ""),
        phone: String(saved.phone ?? ""),
        email: String(saved.email ?? ""),
        website: String(saved.website ?? ""),
        logo: String(saved.logo ?? ""),
        loginBackground: String(
          saved.login_background ?? ""
        ),
        startupImage: String(saved.startup_image ?? ""),
      });

      cacheSettings(saved);

      window.dispatchEvent(new Event("settingsChanged"));

      setMsg({
        kind: "success",
        text: "Institution settings saved successfully.",
      });
    } catch (error: any) {
      setMsg({
        kind: "error",
        text: `Save failed: ${
          error?.message || error
        }`,
      });
    } finally {
      setBusy(false);
    }
  }

  function update(patch: Partial<FormState>) {
    setForm((previous) => ({
      ...previous,
      ...patch,
    }));
  }

  /* ------------------------------------------------------------------------ */
  /* Render                                                                   */
  /* ------------------------------------------------------------------------ */

  return (
    <div className="set-root">
      <style>{CSS}</style>

      <div className="set-wrap">
        <header className="set-header">
          <h1 className="set-title">
            Institution settings
          </h1>

          <p className="set-subtitle">
            Branding, sign-in and startup backgrounds,
            and contact details for your institution.
          </p>
        </header>

        {msg && (
          <Banner kind={msg.kind}>
            {msg.text}
          </Banner>
        )}

        {loading && (
          <Banner kind="info">
            Loading institution settings…
          </Banner>
        )}

        {/* Institution identity */}
        <section className="set-card">
          <h2 className="set-card-title">
            Identity
          </h2>

          <TextField
            label="Institution name"
            value={form.businessName}
            onChange={(value) =>
              update({ businessName: value })
            }
            autoComplete="organization"
          />

          <ImageField
            label="Logo"
            description="Shown in the app bar and on printed materials."
            value={form.logo}
            uploading={uploading === "logo"}
            onUpload={(file) =>
              void handleUpload("logo", file)
            }
            onRemove={() => handleRemove("logo")}
          />
        </section>

        {/* Login and startup backgrounds */}
        <section className="set-card">
          <h2 className="set-card-title">
            Sign-in &amp; startup backgrounds
          </h2>

          <p className="set-card-desc">
            Both are optional. Use a wide image
            (roughly 16:9) for the best fit.
          </p>

          <ImageField
            label="Login background"
            description="Shown behind the sign-in card on the login screen."
            value={form.loginBackground}
            uploading={uploading === "loginBackground"}
            onUpload={(file) =>
              void handleUpload("loginBackground", file)
            }
            onRemove={() =>
              handleRemove("loginBackground")
            }
          />

          <ImageField
            label="Startup image"
            description="Shown as the full-screen background while the app boots."
            value={form.startupImage}
            uploading={uploading === "startupImage"}
            onUpload={(file) =>
              void handleUpload("startupImage", file)
            }
            onRemove={() =>
              handleRemove("startupImage")
            }
          />
        </section>

        {/* Contact information */}
        <section className="set-card">
          <h2 className="set-card-title">
            Contact
          </h2>

          <TextArea
            label="Address"
            value={form.address}
            onChange={(value) =>
              update({ address: value })
            }
          />

          <TextField
            label="Phone"
            value={form.phone}
            onChange={(value) =>
              update({ phone: value })
            }
            type="tel"
            autoComplete="tel"
            inputMode="tel"
          />

          <TextField
            label="Email"
            value={form.email}
            onChange={(value) =>
              update({ email: value })
            }
            type="email"
            autoComplete="email"
            inputMode="email"
          />

          <TextField
            label="Website"
            value={form.website}
            onChange={(value) =>
              update({ website: value })
            }
            type="url"
            autoComplete="url"
            inputMode="url"
          />
        </section>

        {/* Save */}
        <div className="set-actions">
          <button
            type="button"
            className="set-btn set-btn-filled"
            onClick={() => void save()}
            disabled={busy || loading || !!uploading}
          >
            {busy ? (
              <>
                <span className="set-spinner" />
                Saving…
              </>
            ) : (
              "Save settings"
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

export { Settings };
