// src/admin/AdminDashboard.tsx -- Material 3 (Android) responsive dashboard
// ----------------------------------------------------------------------------
// UNIFIED DESIGN SYSTEM: this screen now uses exactly the same Material 3
// look as AdminBookUpload.tsx (the Library screen) -- same palette (#0b57d0
// primary + tonal containers), same borderless elevated cards, same pill
// buttons with ripple state layers, same tonal pills, same typography. All
// styling lives in the scoped <style> block below, every class prefixed
// "abu-", zero new dependencies, nothing leaks into the host app.
//
// DATA LAYER IS UNCHANGED: same local-first Dexie paint (STEP 1), same
// SECURITY DEFINER RPC background refresh (STEP 2), same MTN prepaid wallet
// read, same enrollment-backed course chips. Only the styles changed.
// ----------------------------------------------------------------------------

import { useEffect, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { supabase } from "../auth/supabase";
import { db } from "../database/db";
import { getUsersDetailed } from "../database/userDB";
import { getCourses, pullEnrollmentsFromCloud } from "../database/courseDB";
import { pullRemoteSmsLogs, syncUnsyncedSmsLogs } from "../database/smsLogDB";
// Shape-aware courses pull (doc-store { data jsonb } vs relational) -- the
// dashboard must NOT filter courses on columns that do not exist in the cloud.
import { fetchCoursesFromSupabase } from "../database/supabaseCourseSync";
// MTN PREPAID WALLET: prepaid balance data layer (same JWT as the rest of the app)
import { fetchWallet } from "../api/walletApi";
import type { Wallet } from "../api/walletApi";

/* ================= MD3 COLOR TOKENS (values unified with AdminBookUpload) = */
const C = {
  // Primary
  primary: "#0b57d0",
  onPrimary: "#FFFFFF",
  primaryContainer: "#d3e3fd",
  onPrimaryContainer: "#041e49",
  // Secondary
  secondary: "#5f6368",
  secondaryContainer: "#e9eef6",
  // Tertiary / Success
  tertiary: "#188038",
  tertiaryContainer: "#e6f4ea",
  // Error
  error: "#b3261e",
  errorContainer: "#fce8e6",
  // Warning
  warning: "#e8710a",
  warningContainer: "#fef7e0",
  // Surface
  surface: "#FFFFFF",
  onSurface: "#1f1f1f",
  onSurfaceVariant: "#5f6368",
  surfaceVariant: "#e9eef6",
  // Background
  background: "#f6f8fc",
  // Outline
  outline: "#c4c7c5",
  outlineVariant: "#c4c7c5",
  // Skeleton
  skeletonBase: "#e9eef6",
  // Semantic aliases (backwards compat)
  textPrimary: "#1f1f1f",
  textSecondary: "#444746",
  textTertiary: "#5f6368",
  textQuaternary: "#80868b",
  bg: "#f6f8fc",
  card: "#FFFFFF",
  inset: "#f0f4f9",
  separator: "#c4c7c5",
  separatorLight: "#e9eef6",
  blue: "#0b57d0",
  blueBg: "#d3e3fd",
  green: "#0d652d",
  greenBg: "#e6f4ea",
  orange: "#96601f",
  orangeBg: "#fef7e0",
  red: "#b3261e",
  redBg: "#fce8e6",
  purple: "#7627bb",
  purpleBg: "#f3e8fd",
  medBlue: "#0b57d0",
  medBlueBg: "#d3e3fd",
  freeText: "#0d652d",
  freeBg: "#e6f4ea",
  paidText: "#96601f",
  paidBg: "#fef7e0",
};

/* ================= MD3 ELEVATION SHADOWS (chart dots) ================= */
const S = {
  level1: "0 1px 2px 0 rgba(60,64,67,0.3), 0 1px 6px 2px rgba(60,64,67,0.15)",
  level2: "0 1px 2px 0 rgba(60,64,67,0.3), 0 2px 6px 2px rgba(60,64,67,0.15)",
  level3: "0 1px 3px 0 rgba(60,64,67,0.3), 0 4px 8px 3px rgba(60,64,67,0.15)",
};

/* ============================================================================
   SCOPED RESPONSIVE STYLESHEET -- injected once per dashboard mount.
   Same atom values as AdminBookUpload (buttons / cards / pills / empty
   states), plus dashboard-only layout classes. Plain CSS (no interpolation).

   Breakpoint ladder (Android device classes):
     base    <=479px  phones portrait            stats 2-col, everything 1-col
     480px           large phones / landscape   stats 3-col
     600px           phablets                   hero switches to one row
     768px           tablets                    stats 4-col, charts 2-col
     1024px          desktop / tablet-landscape stats auto-fit (min 150px)
     <=379px          tiny phones                .abu-hide-xs trims secondary info
   ============================================================================ */
const DASH_CSS = `
.abu-dash{
  --abu-primary:#0b57d0; --abu-primary-dark:#0842a0;
  --abu-primary-cont:#d3e3fd; --abu-on-primary-cont:#041e49;
  --abu-surf-cont:#f0f4f9; --abu-surf-high:#e9eef6;
  --abu-ink:#1f1f1f; --abu-ink-2:#444746; --abu-ink-3:#5f6368;
  --abu-outline:#c4c7c5;
  --abu-green:#0d652d; --abu-green-cont:#e6f4ea;
  --abu-amber:#96601f; --abu-amber-cont:#fef7e0;
  --abu-purple:#7627bb; --abu-purple-cont:#f3e8fd;
  width:100%; min-height:100%; background:#f6f8fc; overflow-x:hidden;
  font-family:Roboto,'Segoe UI',system-ui,-apple-system,Arial,sans-serif;
  color:var(--abu-ink); line-height:1.45;
  -webkit-tap-highlight-color:transparent; -webkit-text-size-adjust:100%;
}
.abu-dash, .abu-dash *, .abu-dash *::before, .abu-dash *::after{box-sizing:border-box}

/* ---------- page shell ---------- */
.abu-page{
  width:100%; max-width:1400px; margin:0 auto;
  padding:12px clamp(12px, 3.5vw, 24px) clamp(24px, 4vh, 40px);
}

/* ---------- cards (identical surface atom as Library) ---------- */
.abu-card{
  background:#fff; border-radius:20px; min-width:0;
  box-shadow:0 1px 2px rgba(60,64,67,.10), 0 2px 10px rgba(60,64,67,.08);
}
.abu-anim{animation:abu-fade-up .35s cubic-bezier(.2,0,0,1) both}
.abu-lift{cursor:default; transition:box-shadow .2s, transform .15s}
.abu-tappable{cursor:pointer}
.abu-tappable:focus-visible{outline:2px solid var(--abu-primary); outline-offset:2px}
@media (hover: hover) {
  .abu-tappable.abu-lift:hover{box-shadow:0 1px 2px rgba(60,64,67,.10), 0 6px 20px rgba(60,64,67,.14)}
}
.abu-tappable.abu-lift:active{transform:scale(.995)}

/* ---------- buttons (identical atom as Library) ---------- */
.abu-btn{
  position:relative; overflow:hidden; display:inline-flex; align-items:center;
  justify-content:center; gap:8px; border:none; cursor:pointer; font:inherit;
  font-weight:600; border-radius:999px; user-select:none; text-transform:none;
  touch-action:manipulation; white-space:nowrap;
  transition:background .18s, color .18s, box-shadow .18s, transform .1s;
}
.abu-btn::after{
  content:""; position:absolute; inset:0; background:currentColor;
  opacity:0; transition:opacity .25s; border-radius:inherit; pointer-events:none;
}
.abu-btn:hover::after{opacity:.08}
.abu-btn:active::after{opacity:.16}
.abu-btn:active{transform:scale(.97)}
.abu-btn:focus-visible{outline:2px solid var(--abu-primary); outline-offset:2px}
.abu-btn-filled{
  height:44px; padding:0 26px; font-size:14px; letter-spacing:.2px;
  background:var(--abu-primary); color:#fff;
  box-shadow:0 1px 2px rgba(11,87,208,.35), 0 2px 6px rgba(11,87,208,.22);
}
.abu-btn-filled:hover{background:var(--abu-primary-dark)}
.abu-btn-tonal{
  height:44px; padding:0 22px; font-size:14px;
  background:var(--abu-primary-cont); color:var(--abu-on-primary-cont);
}
.abu-btn-tonal:hover{background:#c2d7fb}
.abu-btn-text{height:44px; padding:0 16px; font-size:14px; background:transparent; color:var(--abu-primary)}
.abu-btn-text:hover{background:rgba(11,87,208,.08)}
.abu-btn-sm{height:32px; padding:0 14px; font-size:12.5px}

/* ---------- hero ---------- */
.abu-hero{display:flex; flex-direction:column; gap:14px; padding:18px}
.abu-hero-top{display:flex; align-items:center; gap:13px; min-width:0}
.abu-hero-avatar{
  flex:none; width:44px; height:44px; border-radius:14px;
  background:var(--abu-primary-cont); color:var(--abu-primary);
  display:flex; align-items:center; justify-content:center;
}
.abu-hero-date{font-size:12px; font-weight:600; letter-spacing:.25px; color:var(--abu-ink-3); margin:0 0 2px}
.abu-hero-greet{
  font-size:clamp(19px, 4.5vw, 26px); font-weight:600; margin:0;
  letter-spacing:-.2px; line-height:1.25; color:var(--abu-ink);
  min-width:0; overflow-wrap:anywhere;
}
.abu-hero-name{color:var(--abu-primary)}
.abu-hero-actions{display:flex; gap:10px; width:100%}
.abu-hero-action{flex:1 1 0; min-width:0}
@media (min-width: 600px) {
  .abu-hero{flex-direction:row; align-items:center; gap:16px; padding:20px clamp(18px, 3vw, 24px)}
  .abu-hero-top{flex:1; gap:14px}
  .abu-hero-avatar{width:46px; height:46px}
  .abu-hero-actions{width:auto}
  .abu-hero-action{flex:0 0 auto}
}

/* ---------- stat grid: 2 -> 3 -> 4 -> auto-fit columns ---------- */
.abu-stats{display:grid; grid-template-columns:repeat(2, minmax(0, 1fr)); gap:10px; padding-top:16px}
@media (min-width: 480px) { .abu-stats{grid-template-columns:repeat(3, minmax(0, 1fr)); gap:12px} }
@media (min-width: 768px) { .abu-stats{grid-template-columns:repeat(4, minmax(0, 1fr))} }
@media (min-width: 1024px) { .abu-stats{grid-template-columns:repeat(auto-fit, minmax(150px, 1fr))} }
/* 7 stats in a 2-col phone grid leave a lone card -- stretch it full-width */
@media (max-width: 479px) { .abu-stats > :last-child:nth-child(odd){grid-column:1/-1} }
.abu-stat{display:flex; align-items:center; gap:12px; padding:14px; border-radius:18px}
@media (min-width: 768px) { .abu-stat{padding:14px 16px; gap:14px} }
.abu-stat-icon{width:40px; height:40px; border-radius:12px; display:flex; align-items:center; justify-content:center; flex-shrink:0}
.abu-stat-text{min-width:0; flex:1}
.abu-stat-label{
  font-size:11.5px; font-weight:600; letter-spacing:.25px; color:var(--abu-ink-2);
  line-height:1.35; overflow-wrap:anywhere;
}
.abu-stat-value{
  font-size:17px; font-weight:600; letter-spacing:-.01em; color:var(--abu-ink);
  font-variant-numeric:tabular-nums; line-height:1.3; overflow-wrap:anywhere;
}

/* ---------- charts ---------- */
.abu-charts{display:grid; grid-template-columns:1fr; gap:12px; padding-top:18px}
@media (min-width: 768px) { .abu-charts{grid-template-columns:repeat(2, minmax(0, 1fr)); gap:16px} }
.abu-chartcard{padding:16px 18px}
@media (min-width: 768px) { .abu-chartcard{padding:18px 20px} }
.abu-chart-head{display:flex; justify-content:space-between; align-items:center; gap:10px; margin-bottom:14px; min-width:0}
.abu-chart-title{font-size:11px; color:var(--abu-ink-3); text-transform:uppercase; font-weight:700; letter-spacing:.08em}
.abu-chart-chip{font-size:16px; font-weight:600; color:var(--abu-ink); font-variant-numeric:tabular-nums; flex-shrink:0}

/* ---------- section headers ---------- */
.abu-section-h{display:flex; align-items:center; justify-content:space-between; gap:12px; padding:20px 4px 8px}
.abu-section-title{font-size:16px; font-weight:600; color:var(--abu-ink); min-width:0}

/* ---------- row cards (separated tonal cards, same as Library list) ------ */
.abu-rows{display:flex; flex-direction:column; gap:10px}
.abu-row{
  display:flex; align-items:center; gap:12px; padding:12px 14px; min-height:56px; min-width:0;
  background:var(--abu-surf-cont); border-radius:18px; cursor:default;
  transition:background .15s;
}
.abu-row.abu-tappable{cursor:pointer}
@media (hover: hover) { .abu-row.abu-tappable:hover{background:var(--abu-surf-high)} }
.abu-row.abu-tappable:active{background:var(--abu-surf-high)}
.abu-row.abu-tappable:focus-visible{outline:2px solid var(--abu-primary); outline-offset:2px}
@media (min-width: 768px) { .abu-row{padding:12px 16px} }
.abu-row-avatar{width:40px; height:40px; border-radius:50%; flex-shrink:0; overflow:hidden}
.abu-row-ico{width:40px; height:40px; border-radius:12px; display:flex; align-items:center; justify-content:center; flex-shrink:0}
.abu-row-main{flex:1; min-width:0}
.abu-row-title{font-size:14px; font-weight:600; color:var(--abu-ink); line-height:1.35; min-width:0; overflow-wrap:anywhere}
.abu-row-sub{font-size:12.5px; color:var(--abu-ink-2); margin-top:2px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis}
.abu-row-meta{text-align:right; flex-shrink:0}
.abu-row-meta-label{font-size:10.5px; font-weight:700; text-transform:uppercase; letter-spacing:.06em; color:var(--abu-ink-3)}
.abu-row-meta-value{font-size:14px; font-weight:600; color:var(--abu-ink); white-space:nowrap; font-variant-numeric:tabular-nums; margin-top:1px}

/* ---------- pills (identical atom as Library) ---------- */
.abu-pill{
  flex:none; display:inline-flex; align-items:center; gap:4px; padding:2px 10px;
  border-radius:999px; font-size:11px; font-weight:600; letter-spacing:.3px; white-space:nowrap;
}
.abu-pill-green{background:var(--abu-green-cont); color:var(--abu-green)}
.abu-pill-purple{background:var(--abu-purple-cont); color:var(--abu-purple)}
.abu-pill-amber{background:var(--abu-amber-cont); color:var(--abu-amber)}

/* ---------- courses grid ---------- */
.abu-courses{display:grid; grid-template-columns:1fr; gap:12px}
@media (min-width: 600px) { .abu-courses{grid-template-columns:repeat(2, minmax(0, 1fr)); gap:16px} }
@media (min-width: 1024px) { .abu-courses{grid-template-columns:repeat(3, minmax(0, 1fr))} }
.abu-course-head{display:flex; align-items:center; padding:16px 16px 12px; gap:12px; min-width:0}
.abu-course-logo{
  width:44px; height:44px; border-radius:14px; flex-shrink:0; overflow:hidden;
  display:flex; align-items:center; justify-content:center;
  background:var(--abu-primary-cont);
}
.abu-tilegrid{padding:0 16px 16px; display:grid; grid-template-columns:repeat(2, minmax(0, 1fr)); gap:8px}
@media (min-width: 480px) { .abu-tilegrid{grid-template-columns:repeat(4, minmax(0, 1fr))} }
.abu-tile{border-radius:12px; padding:8px 10px; min-width:0; background:var(--abu-surf-cont)}
.abu-tile-label{font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:.06em; opacity:.75}
.abu-tile-value{font-size:13px; font-weight:600; margin-top:2px; line-height:1.35; overflow-wrap:anywhere}

/* ---------- skeletons ---------- */
.abu-skel{background:var(--abu-surf-high); animation:abu-shimmer 1.5s ease-in-out infinite}

/* ---------- empty state (identical atom as Library) ---------- */
.abu-empty{text-align:center; padding:48px 20px; background:var(--abu-surf-cont); border-radius:18px}
.abu-empty-ico{font-size:32px}
.abu-empty-sub{font-size:13px; color:var(--abu-ink-3); margin:10px 0 0}

/* ---------- tiny phones (<=379px, incl. foldables' cover screens) -------- */
@media (max-width: 379px) {
  .abu-hide-xs{display:none !important}
  .abu-row{padding:12px; gap:10px}
  .abu-stat{padding:12px; gap:10px}
  .abu-hero{padding:14px}
}

/* ---------- keyframes ---------- */
@keyframes abu-shimmer{0%{opacity:1} 50%{opacity:.35} 100%{opacity:1}}
@keyframes abu-fade-up{from{opacity:0; transform:translateY(6px)} to{opacity:1; transform:none}}

/* ---------- accessibility: honor reduced-motion preference ---------- */
@media (prefers-reduced-motion: reduce) {
  .abu-dash *, .abu-dash *::before, .abu-dash *::after{animation:none !important; transition:none !important}
}
`;

/* ================= SMALL BUILDING BLOCKS ================= */

function parseNum(val: any): number {
  const str = String(val ?? "0").replace(/,/g, "").trim();
  const num = parseFloat(str);
  return isNaN(num) ? 0 : num;
}

// HARDENED: a missing/NaN amount can never crash rendering again (fixes the
// "Cannot read properties of undefined (reading 'toLocaleString')" white screen).
function formatCurrency(amount: number): string {
  if (!amount) return "0.00";
  return Number(amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatCompact(amount: number): string {
  if (!amount) return "0";
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(Number(amount));
}

function getAvatarColor(str: string) {
  const colors = ["#0b57d0", "#d93025", "#188038", "#e8710a", "#8430ce", "#5f6368", "#c5221f", "#12afda"];
  let hash = 0;
  for (let i = 0; i < str.length; i++) hash = str.charCodeAt(i) + ((hash << 5) - hash);
  return colors[Math.abs(hash) % colors.length];
}

/** Newest-first (createdAt camelCase locally, created_at from Supabase).
 *  Keeps "Recent Users" showing genuinely recent accounts -- without this a
 *  just-created user could sit beyond the first 5 rows and never be seen. */
function sortUsersByCreatedDesc(arr: any[]): any[] {
  return [...arr].sort((a, b) => {
    const ta = new Date(a?.createdAt || a?.created_at || 0).getTime() || 0;
    const tb = new Date(b?.createdAt || b?.created_at || 0).getTime() || 0;
    return tb - ta;
  });
}

function calculateDuration(startDate: string, endDate: string) {
  if (!startDate || !endDate) return "TBD";
  const start = new Date(startDate); const end = new Date(endDate);
  if (isNaN(start.getTime()) || isNaN(end.getTime())) return "TBD";
  const diffDays = Math.ceil(Math.abs(end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));
  if (diffDays <= 0) return "0 days";
  if (diffDays < 7) return `${diffDays} day${diffDays > 1 ? "s" : ""}`;
  if (diffDays < 30) { const w = Math.floor(diffDays / 7); return `${w} week${w > 1 ? "s" : ""}`; }
  if (diffDays < 365) { const m = Math.floor(diffDays / 30); return `${m} month${m > 1 ? "s" : ""}`; }
  const y = Math.floor(diffDays / 365); return `${y} year${y > 1 ? "s" : ""}`;
}

/** Keyboard activation for tappable cards/rows -- TalkBack + physical-keyboard
 *  users get the same action as a pointer tap (Android a11y parity). */
function pressActivates(onClick?: () => void) {
  if (!onClick) return undefined;
  return (e: ReactKeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onClick();
    }
  };
}

function StatCard({ icon, label, value, bg, fg, valueColor, hint, delay, onClick }: {
  icon: ReactNode; label: string; value: string | number;
  bg: string; fg: string; valueColor?: string; hint?: string; delay?: number;
  onClick?: () => void; // MTN PREPAID WALLET: let the wallet card open /admin/wallet
}) {
  return (
    <div
      title={hint}
      onClick={onClick}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={pressActivates(onClick)}
      className={`abu-card abu-stat abu-anim${onClick ? " abu-tappable abu-lift" : ""}`}
      style={{ animationDelay: `${delay ?? 0}ms` }}
    >
      <div className="abu-stat-icon" style={{ background: bg, color: fg }}>{icon}</div>
      <div className="abu-stat-text">
        <div className="abu-stat-label">{label}</div>
        <div className="abu-stat-value" style={valueColor ? { color: valueColor } : undefined}>{value}</div>
      </div>
    </div>
  );
}

function ChartCard({ title, chip, chipColor, children }: {
  title: string; chip?: string | number; chipColor?: string; children: ReactNode;
}) {
  return (
    <div className="abu-card abu-chartcard">
      <div className="abu-chart-head">
        <span className="abu-chart-title">{title}</span>
        {chip != null && (
          <span className="abu-chart-chip" style={chipColor ? { color: chipColor } : undefined}>{chip}</span>
        )}
      </div>
      {children}
    </div>
  );
}

function SectionHeader({ title, onViewAll }: { title: string; onViewAll?: () => void }) {
  return (
    <div className="abu-section-h">
      <span className="abu-section-title">{title}</span>
      {onViewAll && (
        <button onClick={onViewAll} className="abu-btn abu-btn-sm abu-btn-text">
          See all
        </button>
      )}
    </div>
  );
}

function EmptyState({ icon, text }: { icon: string; text: string }) {
  return (
    <div className="abu-empty">
      <div className="abu-empty-ico" aria-hidden="true">{icon}</div>
      <p className="abu-empty-sub">{text}</p>
    </div>
  );
}

/* ================= CHARTS ================= */

const DonutChart = ({ data, colors, size = 120, strokeWidth = 16, centerLabel, centerValue }: any) => {
  const total = data.reduce((sum: number, item: any) => sum + item.value, 0);
  const radius = (size - strokeWidth) / 2;
  const circumference = radius * 2 * Math.PI;
  let offset = 0;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 20, flexWrap: "wrap", minWidth: 0 }}>
      <div style={{ position: "relative", width: size, height: size, flexShrink: 0, margin: "0 auto" }}>
        <svg width={size} height={size} style={{ transform: "rotate(-90deg)", display: "block" }}>
          {total > 0 ? data.map((item: any, index: number) => {
            const dash = (item.value / total) * circumference;
            const circle = <circle key={index} cx={size / 2} cy={size / 2} r={radius} fill="transparent" stroke={colors[index]} strokeWidth={strokeWidth} strokeDasharray={`${dash} ${circumference - dash}`} strokeDashoffset={-offset} />;
            offset += dash;
            return circle;
          }) : <circle cx={size / 2} cy={size / 2} r={radius} fill="transparent" stroke={C.outline} strokeWidth={strokeWidth} />}
        </svg>
        {centerLabel && centerValue && (
          <div style={{ position: "absolute", top: "50%", left: "50%", transform: "translate(-50%, -50%)", textAlign: "center" }}>
            <div style={{ fontSize: 11, color: C.onSurfaceVariant, textTransform: "uppercase", fontWeight: 700, letterSpacing: "0.08em" }}>{centerLabel}</div>
            <div style={{ fontSize: 18, color: C.onSurface, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{centerValue}</div>
          </div>
        )}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 10, minWidth: 0, flex: 1 }}>
        {data.map((item: any, index: number) => (
          <div key={index} style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div style={{ width: 12, height: 12, borderRadius: 3, background: colors[index], flexShrink: 0 }} />
            <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
              <span style={{ fontSize: 14, fontWeight: 600, color: C.onSurface, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{item.label}</span>
              <span style={{ fontSize: 12, color: C.onSurfaceVariant, fontVariantNumeric: "tabular-nums" }}>{item.value}</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

const BarChart = ({ data, colors }: any) => {
  const maxValue = Math.max(...data.map((d: any) => d.value), 1);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14, width: "100%" }}>
      {data.map((item: any, index: number) => (
        <div key={index} style={{ width: "100%", minWidth: 0 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 6, gap: 10 }}>
            <span style={{ fontSize: 14, color: C.onSurface, fontWeight: 600, minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{item.label}</span>
            <span style={{ fontSize: 14, color: C.onSurfaceVariant, fontVariantNumeric: "tabular-nums", flexShrink: 0 }}>{item.value}</span>
          </div>
          <div style={{ width: "100%", height: 8, borderRadius: 4, background: C.surfaceVariant, overflow: "hidden" }}>
            <div style={{ width: `${(item.value / maxValue) * 100}%`, height: "100%", borderRadius: 4, background: colors[index], transition: "width 0.5s cubic-bezier(0.2,0,0,1)" }} />
          </div>
        </div>
      ))}
    </div>
  );
};

/** Smooth area trend chart -- SVG line (stretched) + perfectly round HTML dots overlay */
const TrendChart = ({ data, color, gradientId, emptyText }: {
  data: { day: string; value: number }[]; color: string; gradientId: string; emptyText?: string;
}) => {
  const maxValue = Math.max(...data.map((d) => d.value), 1);
  const total = data.reduce((s, d) => s + d.value, 0);
  const pts = data.map((d, i) => `${(i / (data.length - 1)) * 100},${100 - (d.value / maxValue) * 100}`).join(" ");
  return (
    <div style={{ width: "100%", minWidth: 0 }}>
      {total === 0 && emptyText ? (
        <div style={{ textAlign: "center", color: C.onSurfaceVariant, padding: "30px 0", fontSize: 14 }}>{emptyText}</div>
      ) : (
        <>
          <div style={{ position: "relative", height: 140, width: "100%" }}>
            <svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none" style={{ display: "block" }}>
              <defs>
                <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={color} stopOpacity={0.18} />
                  <stop offset="100%" stopColor={color} stopOpacity={0} />
                </linearGradient>
              </defs>
              {[25, 50, 75].map((y) => (
                <line key={y} x1="0" x2="100" y1={y} y2={y} stroke={C.outline} strokeWidth="1" strokeDasharray="3 5" vectorEffect="non-scaling-stroke" opacity={0.7} />
              ))}
              <polygon points={`0,100 ${pts} 100,100`} fill={`url(#${gradientId})`} />
              <polyline points={pts} fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            </svg>
            {data.map((d, i) => (
              <div
                key={i}
                style={{
                  position: "absolute",
                  left: `${(i / (data.length - 1)) * 100}%`,
                  top: `${100 - (d.value / maxValue) * 100}%`,
                  width: 9, height: 9, borderRadius: "50%",
                  background: C.surface, border: `2.5px solid ${color}`,
                  transform: "translate(-50%, -50%)",
                  boxShadow: S.level1,
                }}
              />
            ))}
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", marginTop: 8 }}>
            {data.map((d, i) => (
              <span key={i} style={{ fontSize: "clamp(8px, 2.4vw, 11px)", color: C.onSurfaceVariant, fontWeight: 400 }}>{d.day}</span>
            ))}
          </div>
        </>
      )}
    </div>
  );
};

/* ================= SKELETONS (Material shimmer) ================= */

function SkeletonStat() {
  return (
    <div className="abu-card abu-stat">
      <div className="abu-skel" style={{ width: 40, height: 40, borderRadius: 12, flexShrink: 0 }} />
      <div className="abu-stat-text">
        <div className="abu-skel" style={{ width: "55%", height: 10, borderRadius: 5, marginBottom: 8 }} />
        <div className="abu-skel" style={{ width: "75%", height: 16, borderRadius: 5, animationDelay: "0.2s" }} />
      </div>
    </div>
  );
}

function SkeletonChart() {
  return (
    <div className="abu-card abu-chartcard">
      <div className="abu-skel" style={{ width: "40%", height: 10, borderRadius: 5 }} />
      <div className="abu-skel" style={{ marginTop: 16, width: "100%", height: 120, borderRadius: 8, opacity: 0.7 }} />
    </div>
  );
}

function SkeletonList({ rows = 3 }: { rows?: number }) {
  return (
    <div className="abu-rows">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="abu-row">
          <div className="abu-skel" style={{ width: 40, height: 40, borderRadius: "50%", flexShrink: 0 }} />
          <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
            <div className="abu-skel" style={{ width: "50%", height: 14, borderRadius: 4 }} />
            <div className="abu-skel" style={{ width: "35%", height: 10, borderRadius: 4, animationDelay: "0.2s" }} />
          </div>
        </div>
      ))}
    </div>
  );
}

/* ================= MAIN ================= */

export default function AdminDashboard() {
  const navigate = useNavigate();
  const [isLoading, setIsLoading] = useState(true);

  const [allUsers, setAllUsers] = useState<any[]>([]);
  const [allCourses, setAllCourses] = useState<any[]>([]);
  const [allSchedules, setAllSchedules] = useState<any[]>([]);
  // Active enrollment rows (course_id / user_id / role) -- the enrollments
  // table is the source of truth for which trainees and trainers belong to
  // which course. Empty (offline / pre-refresh) -> course chips fall back to
  // the legacy users.assigned_courses scan.
  const [enrollments, setEnrollments] = useState<any[]>([]);
  const [smsStats, setSmsStats] = useState({ totalThisMonth: 0, last7Days: [] as { day: string; value: number }[] });
  // MTN PREPAID WALLET: prepaid balance for the stat card (null = not loaded)
  const [wallet, setWallet] = useState<Wallet | null>(null);

  useEffect(() => {
    async function loadDashboardData() {
      try {
        const currentUser = JSON.parse(localStorage.getItem("currentUser") || "{}");
        const tenantId =
          currentUser?.tenantId || currentUser?.tenant_id || "";

        let localUsers: any[] = [];
        let localCourses: any[] = [];
        let localSchedules: any[] = [];

        // STEP 1: Local-first instant paint -- Dexie only, no network. Each
        // read is independent; a failure leaves that item as []. Users are
        // normalized to the camelCase fields the render expects (profilePic /
        // assignedCourses) so cloud-cached snake_case rows render identically
        // to locally-created ones. The authoritative RPC refresh is STEP 2.
        // getUsersDetailed is NOT used here on purpose: it is RPC-first, and
        // the old getUsers() (no tenant) called fetch_tenant_users('') which
        // matched no rows -- reading Dexie directly keeps the first paint both
        // instant AND non-empty on a warm device.
        try {
          const [rawUsers, courses, schedules] = await Promise.all([
            (db as any).users.toArray().catch(() => [] as any[]),
            getCourses().catch(() => [] as any[]),
            db.schedules.toArray().catch(() => [] as any[]),
          ]);
          localUsers = rawUsers
            .filter(
              (u: any) =>
                (!tenantId ||
                  u.tenant_id === tenantId ||
                  u.tenantId === tenantId) &&
                u.role !== "admin" &&
                !u.deleted_at,
            )
            .map((u: any) => ({
              ...u,
              assignedCourses: u.assignedCourses ?? u.assigned_courses ?? [],
              profilePic: u.profilePic ?? u.profile_pic ?? null,
            }));
          localCourses = courses;
          localSchedules = schedules;
        } catch (e) {
          console.warn("Local DB fetch failed", e);
        }

        setAllUsers(sortUsersByCreatedDesc(localUsers));
        setAllCourses(localCourses);
        setAllSchedules(localSchedules);

        // SMS stats -- read from local Dexie (cloud logs get merged into it below).
        // Wrapped in a reusable fn so it can re-run after the cloud merge.
        const refreshSmsStats = async () => {
          let logs: any[] = [];
          try { logs = await db.smsLogs.toArray(); } catch (e) { /* table may not exist */ }
          const now = new Date();
          const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
          const totalThisMonth = logs.filter((log: any) =>
            new Date(log.sentAt || log.sent_at) >= startOfMonth
          ).length;
          const days = Array.from({ length: 7 }, (_, i) => {
            const d = new Date(); d.setDate(d.getDate() - (6 - i)); d.setHours(0, 0, 0, 0);
            return d;
          });
          const last7DaysData = days.map(day => {
            const nextDay = new Date(day); nextDay.setDate(nextDay.getDate() + 1);
            const count = logs.filter((log: any) => {
              const d = new Date(log.sentAt || log.sent_at);
              return d >= day && d < nextDay;
            }).length;
            return { day: day.toLocaleDateString("en-US", { weekday: "short" }), value: count };
          });
          setSmsStats({ totalThisMonth, last7Days: last7DaysData });
        };
        await refreshSmsStats();

        setIsLoading(false);

        // STEP 2: Authoritative background refresh from Supabase.
        // The browser client runs as the ANON role (MedStat tokens, not
        // Supabase Auth), so direct .from() reads on users / enrollments
        // return ZERO rows under the TO authenticated RLS policies -- and
        // because [] carries no error, the old `length > 0` / `if (er)`
        // guards silently skipped the set-state call, leaving trainers,
        // trainees and the enrollment-backed course chips empty. Every
        // refresh below goes through the SECURITY DEFINER RPCs
        // (fetch_tenant_users / fetch_enrollments / fetch_courses) that
        // bypass RLS with an explicit, validated tenant parameter -- the
        // same pattern userDB and courseDB already use.
        if (tenantId && navigator.onLine) {
          // MTN PREPAID WALLET: tiny independent read -- runs in parallel with
          // the Supabase refresh; failure (offline, not provisioned yet) just
          // leaves the card neutral, never blocks the dashboard.
          fetchWallet().then(setWallet).catch(() => { /* wallet stays null */ });

          // All five cloud refreshes run IN PARALLEL. Each keeps its own
          // try/catch (one failure never blocks the others) and allSettled
          // never gates the page on any of them.
          const refreshUsers = async () => {
            // Users -- via the fetch_tenant_users SECURITY DEFINER RPC.
            // getUsersDetailed does the RPC call, strips the password
            // server-side, filters deleted_at + tombstones, merges local
            // pending (synced:false) rows, and normalizes to the camelCase
            // shape the render expects. Replaces the old direct
            // .from("users") read that returned [] under anon RLS.
            try {
              const { users } = await getUsersDetailed(tenantId);
              const nonAdmin = users.filter((u: any) => u.role !== "admin");
              setAllUsers(sortUsersByCreatedDesc(nonAdmin));
            } catch (e) {
              console.warn("Dashboard user refresh threw, keeping local DB", e);
            }
          };

          const refreshCourses = async () => {
            // Courses -- SHAPE-AWARE pull (supabaseCourseSync v5). The cloud
            // public.courses table is doc-store { id, tenant_id, course_id,
            // data jsonb, updated_at } with NO deleted_at / created_at columns,
            // so the old `select("*").is("deleted_at", null)` answered 400 on
            // every dashboard load. fetchCoursesFromSupabase filters soft-
            // deletes itself (relational deleted_at OR data.deleted_at) and
            // returns local-shape courses -- or null offline (local stays).
            try {
              const cloudCourses = await fetchCoursesFromSupabase(tenantId);
              if (cloudCourses && cloudCourses.length > 0) {
                const remoteIds = new Set(cloudCourses.map((c: any) => c.id));
                const pendingLocalCourses = localCourses.filter(
                  (c: any) => c.synced === false && !remoteIds.has(c.id)
                );
                setAllCourses([...cloudCourses, ...pendingLocalCourses]);
              }
            } catch (e) {
              console.warn("Dashboard course refresh failed, keeping local DB", e);
            }
          };

          const refreshSchedules = async () => {
            // Schedules -- map BOTH table shapes. Doc-store schedule rows carry
            // everything inside `data` (no scheduled_at / created_at columns),
            // relational rows are the schedule itself.
            //
            // NOTE: there is no fetch_schedules SECURITY DEFINER RPC yet, so
            // this direct .from("schedules") read returns [] under anon RLS
            // (length 0 -> the local schedules from STEP 1 are kept, which is
            // why the Schedules card works on a warm device but is empty on a
            // fresh one). To populate schedules on a fresh device, add a
            // fetch_schedules RPC in anon-cloud-rpc.sql mirroring
            // fetch_courses and call it here. Until then, schedules are
            // local-only.
            try {
              const { data: schedData } = await supabase
                .from("schedules")
                .select("*")
                .eq("tenant_id", tenantId);
              if (schedData && schedData.length > 0) {
                const mappedSchedules = schedData.map((s: any) => {
                  const src: any =
                    s && typeof s === "object" && "data" in s && !s.title
                      ? (s.data ?? {})
                      : s;
                  return {
                    ...src,
                    id: s.id,
                    tenantId: src.tenantId ?? s.tenant_id,
                    courseId: src.courseId ?? s.course_id ?? src.course_id,
                    trainerId: src.trainerId ?? s.trainer_id ?? s.trainer_id,
                    scheduledAt:
                      src.scheduledAt ?? src.scheduled_at ?? s.scheduled_at ??
                      src.createdAt ?? src.created_at ?? s.updated_at,
                  };
                });
                // Merge: keep local pending (synced:false) schedules not in
                // the remote set so an offline-created schedule is never lost.
                const remoteIds = new Set(mappedSchedules.map((s: any) => s.id));
                const pendingLocal = localSchedules.filter(
                  (s: any) => s.synced === false && !remoteIds.has(s.id),
                );
                setAllSchedules([...mappedSchedules, ...pendingLocal]);
              }
            } catch (e) { /* schedules table may not exist */ }
          };

          const refreshEnrollments = async () => {
            // ENROLLMENTS = source of truth for course -> trainee / trainer
            // assignment. Pulled via the fetch_enrollments SECURITY DEFINER
            // RPC and merged into Dexie (tombstone + pending-delete guarded),
            // then read back locally. The old direct .from("enrollments")
            // read returned [] under anon RLS -- and because [] is truthy,
            // setEnrollments([]) wiped the chips' source of truth and forced
            // the course cards onto the unreliable users.assigned_courses
            // fallback (which labels trainers as trainee / NULL).
            //
            // pullEnrollmentsFromCloud stores camelCase keys (courseId /
            // userId); the course-card chip logic below reads snake_case
            // (course_id / user_id), so the read-back is mapped to the shape
            // the render expects. Active rows only, mirroring the old filter.
            try {
              await pullEnrollmentsFromCloud(tenantId);
              const rows = await (db as any).enrollments
                .toArray()
                .catch(() => [] as any[]);
              const er = rows
                .filter((e: any) =>
                  String(e?.status || "active").toLowerCase() === "active",
                )
                .map((e: any) => ({
                  course_id: e.courseId ?? e.course_id,
                  user_id: e.userId ?? e.user_id,
                  role: e.role,
                }));
              setEnrollments(er);
            } catch (e) { /* best-effort -- chips fall back to assigned_courses */ }
          };

          const refreshSms = async () => {
            // Merge cloud SMS logs into Dexie so the graph reflects all devices/updates
            try {
              await syncUnsyncedSmsLogs();
              const added = await pullRemoteSmsLogs(tenantId);
              if (added > 0) await refreshSmsStats();
            } catch (e) { /* sms merge best-effort */ }
          };

          await Promise.allSettled([refreshUsers(), refreshCourses(), refreshSchedules(), refreshEnrollments(), refreshSms()]);
        }
      } catch (error) {
        console.error("Failed to load dashboard data", error);
        setIsLoading(false);
      }
    }
    loadDashboardData();
  }, []);

  const trainers = allUsers.filter(u => u.role === "trainer");
  const learners = allUsers.filter(u => u.role === "trainee");
  const freeCourses = allCourses.filter(c => c.tuitionType === "free");
  const paidCourses = allCourses.filter(c => c.tuitionType === "paid");

  const totalExpected = learners.reduce((sum, u) => sum + parseNum(u.tuition?.expected), 0);
  const totalPaid = learners.reduce((sum, u) => sum + parseNum(u.tuition?.paid), 0);
  const totalOutstanding = totalExpected - totalPaid;

  // MTN PREPAID WALLET: health buckets for the balance card
  //   red    -> 0 UGX (prepaid stopped, SMS will 402)
  //   orange -> at or under low_balance_threshold_ugx (top up soon)
  //   green  -> healthy
  const walletThreshold = wallet?.low_balance_threshold_ugx ?? 0;
  const walletEmpty = !!wallet && wallet.balance_ugx <= 0;
  const walletLow = !!wallet && !walletEmpty && wallet.balance_ugx <= walletThreshold;
  const walletFg = !wallet ? C.onSurfaceVariant : walletEmpty ? C.red : walletLow ? C.orange : C.green;
  const walletBg = !wallet ? C.surfaceVariant : walletEmpty ? C.redBg : walletLow ? C.orangeBg : C.greenBg;

  const recentUsers = allUsers.slice(0, 5);
  const recentCourses = allCourses.slice(0, 5);
  const upcomingSchedules = allSchedules
    .filter((s: any) => new Date(s.scheduledAt || s.created_at) >= new Date())
    .sort((a: any, b: any) => new Date(a.scheduledAt || a.created_at).getTime() - new Date(b.scheduledAt || b.created_at).getTime())
    .slice(0, 5);

  const tuitionLabel = (expected: number, paid: number) => {
    if (expected <= 0) return "N/A";
    const balance = expected - paid;
    if (balance <= 0) return "Fully Paid";
    return "Due: " + formatCurrency(balance);
  };

  // MD3 tonal pill for the course tuition (Free = green, Paid = amber)
  const tuitionPillClass = (course: any): string => course.tuitionType === "paid"
    ? "abu-pill abu-pill-amber"
    : "abu-pill abu-pill-green";

  const displayTuition = (course: any) => course.tuitionType === "paid" ? formatCurrency(course.amount || 0) : "Free";

  // Schedules-per-day series (computed once for chart + chip)
  const scheduleWeekData = (() => {
    const days = Array.from({ length: 7 }, (_, i) => { const d = new Date(); d.setDate(d.getDate() - (6 - i)); return d; });
    return days.map(day => {
      const count = allSchedules.filter((s: any) => {
        const sDate = new Date(s.scheduledAt || s.created_at);
        return sDate.toDateString() === day.toDateString();
      }).length;
      return { day: day.toLocaleDateString("en-US", { weekday: "short" }), value: count };
    });
  })();
  const scheduleWeekTotal = scheduleWeekData.reduce((s, d) => s + d.value, 0);

  // Hero content
  const me = JSON.parse(localStorage.getItem("currentUser") || "{}");
  const firstName = (me?.username || "Admin").split(" ")[0];
  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  const dateStr = new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });

  const statDefs: { label: string; value: string | number; bg: string; fg: string; valueColor?: string; hint?: string; icon: ReactNode; onClick?: () => void }[] = [
    {
      label: "Trainers", value: trainers.length, bg: C.purpleBg, fg: C.purple,
      icon: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 7h-9" /><path d="M14 17H5" /><circle cx="17" cy="17" r="3" /><circle cx="7" cy="7" r="3" /></svg>,
    },
    {
      label: "Learners", value: learners.length, bg: C.greenBg, fg: C.green,
      icon: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M22 10v6M2 10l10-5 10 5-10 5z" /><path d="M6 12v5c3 3 9 3 12 0v-5" /></svg>,
    },
    {
      label: "Courses", value: allCourses.length, bg: C.medBlueBg, fg: C.medBlue,
      icon: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" /><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" /></svg>,
    },
    {
      label: "Schedules", value: allSchedules.length, bg: C.orangeBg, fg: C.orange,
      icon: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /></svg>,
    },
    {
      label: "Expected", value: formatCompact(totalExpected), bg: C.blueBg, fg: C.blue,
      hint: `Expected tuition: ${formatCurrency(totalExpected)}`,
      icon: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="1" y="4" width="22" height="16" rx="2" ry="2" /><line x1="1" y1="10" x2="23" y2="10" /></svg>,
    },
    {
      label: "Outstanding",
      value: totalExpected <= 0 ? "N/A" : formatCompact(totalOutstanding),
      bg: totalOutstanding > 0 ? C.redBg : C.greenBg,
      fg: totalOutstanding > 0 ? C.red : C.green,
      valueColor: totalOutstanding > 0 ? C.red : C.green,
      hint: totalExpected <= 0 ? "No tuition expected yet" : `Outstanding balance: ${formatCurrency(totalOutstanding)}`,
      icon: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><line x1="12" y1="8" x2="12" y2="12" /><line x1="12" y1="16" x2="12.01" y2="16" /></svg>,
    },
    // MTN PREPAID WALLET: live prepaid balance -- click opens /admin/wallet
    {
      label: "Wallet",
      // HARDENED: balance_ugx can be undefined (API shape) or a string (Supabase
      // bigint columns arrive as text) -- Number() makes both render correctly.
      value: wallet ? `UGX ${formatCompact(Number(wallet.balance_ugx) || 0)}` : "--",
      bg: walletBg,
      fg: walletFg,
      valueColor: wallet ? walletFg : undefined,
      hint: wallet
        ? `Prepaid balance: UGX ${Number(wallet.balance_ugx ?? 0).toLocaleString("en-US")}${walletEmpty ? " -- SMS sending is blocked until you top up" : walletLow ? " -- below the low-balance threshold, top up soon" : ""}`
        : "Wallet not loaded yet -- open Wallet & Top-up",
      onClick: () => navigate("/admin/wallet"),
      icon: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12V7H5a2 2 0 0 1 0-4h14v4" /><path d="M3 5v14a2 2 0 0 0 2 2h16v-5" /><path d="M18 12a2 2 0 0 0 0 4h4v-4Z" /></svg>,
    },
  ];

  return (
    <div className="abu-dash">
      {/* Responsive MD3 stylesheet -- one injection, real media queries */}
      <style>{DASH_CSS}</style>

      <div className="abu-page">

        {/* ===== HERO -- greeting bar (stacks on phones, one row from 600px) ===== */}
        <section className="abu-card abu-hero abu-anim">
          <div className="abu-hero-top">
            {/* Tonal avatar square -- same shape as the Library header icon */}
            <div className="abu-hero-avatar">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg>
            </div>
            <div style={{ minWidth: 0, flex: 1 }}>
              <p className="abu-hero-date">{dateStr}</p>
              <h2 className="abu-hero-greet">
                {greeting}, <span className="abu-hero-name">{firstName}</span>
              </h2>
            </div>
          </div>
          {/* Hero quick actions -- Library (upload books / reading materials)
              + Wallet & Top-up. Side-by-side split on phones, inline pills
              from 600px. Wire /admin/library to <AdminBookUpload
              tenantId={...} username={...} courses={...} /> in your router. */}
          <div className="abu-hero-actions">
            <button onClick={() => navigate("/admin/library")} className="abu-btn abu-btn-tonal abu-hero-action">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" /><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" /></svg>
              Library
            </button>
            <button onClick={() => navigate("/admin/wallet")} className="abu-btn abu-btn-filled abu-hero-action">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12V7H5a2 2 0 0 1 0-4h14v4" /><path d="M3 5v14a2 2 0 0 0 2 2h16v-5" /><path d="M18 12a2 2 0 0 0 0 4h4v-4Z" /></svg>
              Wallet &amp; Top-up
            </button>
          </div>
        </section>

        {/* ===== STAT CARDS -- 2-col phone * 3-col large phone * 4-col tablet * auto-fit desktop ===== */}
        <div className="abu-stats">
          {isLoading
            ? Array.from({ length: 7 }).map((_, i) => <SkeletonStat key={i} />)
            : statDefs.map((s, i) => (
              <StatCard key={s.label} icon={s.icon} label={s.label} value={s.value} bg={s.bg} fg={s.fg} valueColor={s.valueColor} hint={s.hint} onClick={s.onClick} delay={i * 50} />
            ))}
        </div>

        {/* ===== CHARTS -- 1-col mobile, 2-col from 768px ===== */}
        <div className="abu-charts">
          {isLoading ? (
            <><SkeletonChart /><SkeletonChart /><SkeletonChart /><SkeletonChart /></>
          ) : (
            <>
              <ChartCard title="Course Types">
                <DonutChart
                  data={[{ label: "Free", value: freeCourses.length }, { label: "Paid", value: paidCourses.length }]}
                  colors={[C.green, C.orange]} centerLabel="Total" centerValue={String(allCourses.length)}
                />
              </ChartCard>

              <ChartCard title="User Distribution">
                <BarChart data={[{ label: "Trainers", value: trainers.length }, { label: "Learners", value: learners.length }]} colors={[C.purple, C.green]} />
              </ChartCard>

              <ChartCard title="Schedules This Week" chip={scheduleWeekTotal}>
                <TrendChart data={scheduleWeekData} color={C.primary} gradientId="gradSchedules" emptyText="No schedules this week" />
              </ChartCard>

              <ChartCard title="SMS -- Last 7 Days" chip={smsStats.totalThisMonth} chipColor={C.green}>
                <TrendChart data={smsStats.last7Days} color={C.green} gradientId="gradSms" emptyText="No SMS activity this week" />
              </ChartCard>
            </>
          )}
        </div>

        {/* ===== RECENT USERS -- tonal row cards; tuition + chevron trimmed on tiny phones ===== */}
        <SectionHeader title="Recent Users" onViewAll={() => navigate("/admin/users")} />
        {isLoading ? (
          <SkeletonList rows={4} />
        ) : recentUsers.length === 0 ? (
          <EmptyState icon="👥" text="No users yet" />
        ) : (
          <div className="abu-rows">
            {recentUsers.map((user: any, index: number) => {
              const expected = parseNum(user.tuition?.expected);
              const paid = parseNum(user.tuition?.paid);
              const balance = expected - paid;
              let balanceColor = C.onSurfaceVariant;
              if (expected > 0 && balance <= 0) balanceColor = C.green;
              else if (expected > 0 && balance > 0) balanceColor = C.red;
              return (
                <div
                  key={user.id}
                  onClick={() => navigate("/admin/users")}
                  onKeyDown={pressActivates(() => navigate("/admin/users"))}
                  tabIndex={0}
                  role="button"
                  className="abu-row abu-tappable abu-anim"
                  style={{ animationDelay: `${index * 40}ms` }}
                >
                  {user.profilePic ? (
                    <div className="abu-row-avatar" style={{ background: C.surfaceVariant }}>
                      <img src={user.profilePic} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                    </div>
                  ) : (
                    <div className="abu-row-avatar" style={{ background: getAvatarColor(user.username || "U"), color: C.onPrimary, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 16, fontWeight: 600 }}>
                      {(user.username || "U").charAt(0).toUpperCase()}
                    </div>
                  )}
                  <div className="abu-row-main">
                    <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "wrap" }}>
                      <span className="abu-row-title">{user.username}</span>
                      {/* MD3 tonal pill badge */}
                      <span className={`abu-pill ${user.role === "trainer" ? "abu-pill-purple" : "abu-pill-green"}`}>
                        {user.role === "trainer" ? "Trainer" : "Trainee"}
                      </span>
                    </div>
                    <div className="abu-row-sub">
                      {user.phone || user.email || "No contact"}
                    </div>
                  </div>
                  {user.role === "trainee" && (
                    <div className="abu-row-meta abu-hide-xs">
                      <div className="abu-row-meta-label">Tuition</div>
                      <div className="abu-row-meta-value" style={{ color: balanceColor }}>{tuitionLabel(expected, paid)}</div>
                    </div>
                  )}
                  <svg className="abu-hide-xs" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={C.outlineVariant} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><polyline points="9 18 15 12 9 6" /></svg>
                </div>
              );
            })}
          </div>
        )}

        {/* ===== COURSES -- 1-col mobile * 2-col phablet/tablet * 3-col desktop ===== */}
        <SectionHeader title="Courses" onViewAll={() => navigate("/admin/courses")} />
        {isLoading ? (
          <SkeletonList rows={3} />
        ) : recentCourses.length === 0 ? (
          <EmptyState icon="📚" text="No courses yet" />
        ) : (
          <div className="abu-courses">
            {recentCourses.map((course: any, index: number) => {
              // Enrollments table = source of truth for course membership
              // (role trainee / trainer per row). Falls back to the legacy
              // users.assigned_courses scan while offline or before the
              // cloud refresh lands.
              const hasEnrollmentData = enrollments.length > 0;
              const courseEnrollments = hasEnrollmentData
                ? enrollments.filter((e: any) => e.course_id === course.id)
                : [];
              const courseTrainees = hasEnrollmentData
                ? allUsers.filter((u: any) => courseEnrollments.some((e: any) => e.user_id === u.id && (e.role === "trainee" || !e.role)))
                : allUsers.filter((u: any) => u.role === "trainee" && Array.isArray(u.assignedCourses) && u.assignedCourses.includes(course.id));
              const courseTrainer = hasEnrollmentData
                ? allUsers.find((u: any) => u.id === courseEnrollments.find((e: any) => e.role === "trainer")?.user_id)
                : allUsers.find((u: any) => u.role === "trainer" && Array.isArray(u.assignedCourses) && u.assignedCourses.includes(course.id));
              const courseSchedules = allSchedules.filter((s: any) => s.courseId === course.id);
              return (
                <div
                  key={course.id}
                  onClick={() => navigate("/admin/courses")}
                  onKeyDown={pressActivates(() => navigate("/admin/courses"))}
                  tabIndex={0}
                  role="button"
                  className="abu-card abu-tappable abu-lift abu-anim"
                  style={{ animationDelay: `${index * 40}ms` }}
                >
                  <div className="abu-course-head">
                    <div
                      className="abu-course-logo"
                      style={{ background: course.logo || course.mediaUrl ? "transparent" : C.primaryContainer }}
                    >
                      {course.logo || course.mediaUrl
                        ? <img src={course.logo || course.mediaUrl} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                        : <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={C.primary} strokeWidth="1.8"><path d="M6 2v6a6 6 0 0 0 12 0V2" /><circle cx="12" cy="14" r="2" /></svg>}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="abu-row-title">{course.name}</div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 4, flexWrap: "wrap", minWidth: 0 }}>
                        <span className={tuitionPillClass(course)}>{displayTuition(course)}</span>
                        {course.startDate && <span className="abu-hide-xs" style={{ fontSize: 12, color: C.onSurfaceVariant, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{course.startDate}</span>}
                      </div>
                    </div>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={C.outlineVariant} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><polyline points="9 18 15 12 9 6" /></svg>
                  </div>
                  {/* MD3 tonal tile grid -- 2x2 on phones, 4-across from 480px */}
                  <div className="abu-tilegrid">
                    {[
                      { label: "Trainer", value: courseTrainer?.username || "None", bg: C.purpleBg, fg: C.purple },
                      { label: "Trainees", value: String(courseTrainees.length), bg: C.greenBg, fg: C.green },
                      { label: "Duration", value: calculateDuration(course.startDate, course.period), bg: C.orangeBg, fg: C.orange },
                      { label: "Schedules", value: String(courseSchedules.length), bg: C.medBlueBg, fg: C.medBlue },
                    ].map((chip) => (
                      <div key={chip.label} className="abu-tile" style={{ background: chip.bg, color: chip.fg }}>
                        <div className="abu-tile-label">{chip.label}</div>
                        <div className="abu-tile-value">{chip.value}</div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* ===== UPCOMING SCHEDULES ===== */}
        <SectionHeader title="Upcoming Schedules" onViewAll={() => navigate("/admin/courses")} />
        {isLoading ? (
          <SkeletonList rows={3} />
        ) : upcomingSchedules.length === 0 ? (
          <EmptyState icon="📅" text="No upcoming schedules" />
        ) : (
          <div className="abu-rows">
            {upcomingSchedules.map((schedule: any, index: number) => {
              const linkedCourse = allCourses.find((c: any) => c.id === schedule.courseId);
              const linkedTrainer = allUsers.find((u: any) => u.id === schedule.trainerId);
              const scheduleDate = new Date(schedule.scheduledAt || schedule.created_at);
              const isPast = scheduleDate < new Date();
              return (
                <div
                  key={schedule.id}
                  className="abu-row abu-anim"
                  style={{
                    opacity: isPast ? 0.55 : 1,
                    animationDelay: `${index * 40}ms`,
                  }}
                >
                  <div className="abu-row-ico" style={{ background: isPast ? C.surfaceVariant : C.orangeBg, color: isPast ? C.onSurfaceVariant : C.orange }}>
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /></svg>
                  </div>
                  <div className="abu-row-main">
                    <div className="abu-row-title">{schedule.title || "Untitled Schedule"}</div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 3, flexWrap: "wrap", minWidth: 0 }}>
                      {linkedCourse && <span style={{ fontSize: 12, color: C.primary, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: "60%" }}>{linkedCourse.name}</span>}
                      {linkedTrainer && <span className="abu-hide-xs" style={{ fontSize: 12, color: C.purple, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{linkedTrainer.username}</span>}
                    </div>
                  </div>
                  <div className="abu-row-meta">
                    <div style={{ fontSize: 11, color: C.onSurfaceVariant, whiteSpace: "nowrap" }}>{scheduleDate.toLocaleDateString("en-US", { month: "short", day: "numeric" })}</div>
                    <div className="abu-row-meta-value">{scheduleDate.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" })}</div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
