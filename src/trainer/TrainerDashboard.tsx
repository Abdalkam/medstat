import { useEffect, useState, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import type { Course, BusinessSettings, User } from "../types";
import { supabase } from "../auth/supabase";
import {
  getTrainerCourses,
  fetchCoursesFromSupabase,
  pullEnrollmentsFromCloud,
  getCourseLearnerCounts,
} from "../database/courseDB";
// Course Books & Materials — shared section (books attached to your courses;
// the admin's "Allow downloads" switch locks/unlocks downloads per book)
import CourseBooks from "../library/CourseBooks";
// Case Gallery — shared section (clinical cases: trainees upload a video +
// clinical notes; the trainer's gallery reveals cases from his own
// trainees only)
import CaseGallery from "../library/CaseGallery";

/* ------------------------------------------------------------------ */
/*  TrainerDashboard — Material Design 3 (Android) look                 */
/*                                                                     */
/*  Instant-data strategy (offline-first, zero skeleton on re-visits): */
/*   1. First paint reads localStorage synchronously — cached user,    */
/*      settings, avatar, courses, learner counts, pending forms.      */
/*   2. Local Dexie courses paint immediately after mount.             */
/*   3. Supabase refreshes run in the background (stale-while-         */
/*      -revalidate) and swap content in place; every result is        */
/*      written back to localStorage so the next visit is instant.     */
/*   4. The render-blocking Google Fonts @import is gone — Segoe UI    */
/*      is a system font on Windows (and Tauri WebView2).              */
/* ------------------------------------------------------------------ */

function initialsOf(name: string | null | undefined, fallback: string): string {
  const parts = (name || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0].charAt(0) + parts[1].charAt(0)).toUpperCase();
  return (parts[0]?.slice(0, 2) || fallback).toUpperCase();
}

function readJSON<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJSON(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

/* Only render image sources that cannot 404: data URLs, absolute/protocol-
   relative/blob URLs and app-absolute paths. A bare filename ("loadlogo.png")
   would be resolved against the app origin and 404, so it is dropped and the
   letter-avatar fallback renders instead. */
function normalizeImageSrc(value?: string | null): string {
  const raw = (value ?? "").trim();
  if (!raw) return "";
  if (raw.startsWith("data:")) return raw;
  if (raw.startsWith("<svg") || raw.startsWith("<?xml")) {
    return `data:image/svg+xml;utf8,${encodeURIComponent(raw)}`;
  }
  const compact = raw.replace(/\s+/g, "");
  if (compact.length > 100 && /^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    return `data:image/png;base64,${compact}`;
  }
  if (/^(https?:\/\/|\/\/|blob:)/i.test(raw) || raw.startsWith("/")) return raw;
  return "";
}

/* Local caches that make remounts instant (even fully offline). */
const COURSES_CACHE = "td_courses_cache_v1";
const STATS_CACHE = "td_stats_cache_v1";
const FORMS_CACHE = "td_pending_forms_v1";

/* Material 3 (Material You) palette - Android look */
const BRAND = "#6750A4";          // M3 primary
const BRAND_HOVER = "#7965A8";    // primary hover
const BRAND_PRESSED = "#4F4587";
const BRAND_TINT = "#EADDFF";     // primaryContainer - tinted surfaces / active rail pill
const CANVAS = "#FEF7FF";         // M3 background
const RAIL_BG = "#F3EDF7";        // surfaceContainer - nav rail
const HOVER_BG = "#EDE7F0";       // surfaceContainerHigh hover
const PRESSED_BG = "#E7E0EC";     // surfaceVariant pressed
const STROKE = "#CAC4D0";         // outlineVariant - hairline borders
const STROKE_2 = "#79747E";       // outline - input borders
const TEXT = "#1C1B1F";           // onSurface
const TEXT_2 = "#49454F";         // onSurfaceVariant
const TEXT_3 = "#49454F";
const PLACEHOLDER = "#79747E";
const PRESENCE_GREEN = "#386A20"; // M3 green
const DANGER = "#B3261E";         // M3 error
const DANGER_TINT = "#F9DEDC";    // errorContainer

const FONT_STACK =
  "'Roboto', 'Roboto Flex', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Arial, sans-serif";

const TD_CSS = `
.td-root { min-height:100vh; min-height:100dvh; width:100%; background:${CANVAS}; color:${TEXT};
  font-family:${FONT_STACK}; -webkit-text-size-adjust:100%; text-size-adjust:100%; }
.td-root *, .td-root *::before, .td-root *::after { box-sizing:border-box; }

/* ---------------- left app rail (M3 navigation rail) ---------------- */
.td-rail { position:fixed; top:0; left:0; bottom:0; width:92px; background:${RAIL_BG};
  display:flex; flex-direction:column; align-items:center; gap:4px; padding:10px 0 12px;
  z-index:40; overflow-y:auto; }
/* Single brand anchor: the business logo + name live in the top app bar
   only. The left rail used to repeat the logo (double-logo report) — the
   rail is now pure navigation, matching M3 navigation rails. */
.td-railnav { display:flex; flex-direction:column; gap:2px; margin-top:10px; }
.td-raildiv { width:56px; height:1px; background:${STROKE}; margin:10px 0 4px; flex-shrink:0; }
/* Upload / Attendance / Schedule live in the rail (disabled until a course
   card is selected); Live class and Assignment live on each course card. */
.td-railactions { display:flex; flex-direction:column; gap:2px; }
.td-railbtn { position:relative; width:64px; min-height:56px; border:none; border-radius:16px;
  background:transparent; color:${TEXT_2}; display:flex; flex-direction:column; align-items:center;
  justify-content:center; gap:3px; padding:5px 2px; cursor:pointer; font-family:inherit;
  transition:background .12s ease, color .12s ease; }
.td-raillabel { font-size:10.5px; font-weight:600; line-height:1.25; color:inherit; text-align:center; }
.td-railbtn:hover { background:${PRESSED_BG}; color:${TEXT}; }
.td-railbtn:active { background:${STROKE}; }
.td-railbtn:disabled { opacity:.38; cursor:default; }
.td-railbtn:disabled:hover { background:transparent; color:${TEXT_2}; }
.td-railbtn.active { background:transparent; color:${BRAND}; }
.td-railbtn.active:hover { background:transparent; color:${BRAND}; }
/* M3 active rail item: rounded tonal pill BEHIND the icon, label below.
   The svg needs position:relative so it paints above the ::before pill. */
.td-railbtn.active::before { content:""; position:absolute; left:50%; margin-left:-24px; top:4px;
  width:48px; height:32px; border-radius:16px; background:${BRAND_TINT}; }
.td-railbtn svg { position:relative; }
.td-railbadge { position:absolute; top:3px; right:3px; min-width:17px; height:17px; border-radius:9px;
  background:${DANGER}; color:#fff; font-size:10.5px; font-weight:600; display:flex; align-items:center;
  justify-content:center; padding:0 4px; border:2px solid ${RAIL_BG}; box-sizing:content-box; }
.td-railspacer { flex:1; }

/* ---------------- top bar ---------------- */
.td-main { margin-left:92px; display:flex; flex-direction:column; min-width:0; min-height:100dvh; }
.td-bar { position:sticky; top:0; z-index:30; background:#fff; border-bottom:1px solid ${STROKE};
  box-shadow:0 1px 3px rgba(0,0,0,.04); }
.td-bar-grid { display:grid; grid-template-columns:1fr auto; align-items:center;
  gap:14px; padding:8px clamp(12px,2.5vw,20px); }
.td-brand { display:flex; align-items:center; gap:10px; min-width:0; }
.td-logo { width:34px; height:34px; border-radius:12px; object-fit:contain; background:#fff;
  flex-shrink:0; }
.td-logo-fallback { display:flex; align-items:center; justify-content:center; background:${BRAND};
  color:#fff; font-weight:600; font-size:15px; border:none; }
/* Business name (app-bar title). Weight 600 with zero tracking reads as
   "congested" — a small positive letter-spacing opens the counters, the bump
   to 16px matches M3 Title Medium, and nowrap+ellipsis keeps it on one line
   next to the logo instead of wrapping into a cramped stack. */
.td-name { margin:0; font-size:16px; font-weight:600; color:${TEXT}; line-height:1.3;
  letter-spacing:.2px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.td-phone { font-size:12px; color:${TEXT_3}; text-decoration:none; display:inline-flex;
  align-items:center; gap:5px; margin-top:1px; white-space:nowrap; }
.td-phone:hover { color:${BRAND}; text-decoration:underline; }

/* Search lives in the page body now (below the heading) — M3 search bar:
   tonal surface, fully rounded, primary ring on focus. */
.td-search { display:flex; align-items:center; gap:8px; background:${PRESSED_BG};
  border:none; border-radius:999px; padding:9px 16px; color:${TEXT_3};
  transition:background .12s, box-shadow .12s; }
.td-search:focus-within { background:#fff; box-shadow:inset 0 0 0 1.5px ${BRAND}; }
/* Search shares the heading line: sits right after the count pill (or the
   selected-course chip) as the trailing element.
   On small screens the search wraps onto its own full-width line. */
.td-heading-search { width:min(320px,100%); min-width:0; }
.td-search svg { flex-shrink:0; }
.td-search input { flex:1; min-width:0; border:none; outline:none; background:transparent;
  font:inherit; font-size:16px; color:${TEXT}; }
.td-search input::placeholder { color:${PLACEHOLDER}; }

.td-bar-actions { display:flex; align-items:center; justify-content:flex-end; gap:8px; }
.td-chip { display:flex; align-items:center; gap:9px; background:transparent; border:none;
  border-radius:999px; padding:4px 10px 4px 4px; max-width:230px; min-width:0; cursor:pointer;
  font-family:inherit; transition:background .12s; }
.td-chip:hover { background:${HOVER_BG}; }
.td-avatar { position:relative; width:32px; height:32px; border-radius:999px; background:${BRAND};
  color:#fff; font-size:12.5px; font-weight:600; display:flex; align-items:center; justify-content:center;
  overflow:visible; flex-shrink:0; }
.td-avatar > img, .td-avatar > span:first-child { width:100%; height:100%; border-radius:999px;
  overflow:hidden; display:flex; align-items:center; justify-content:center; }
.td-avatar img { width:100%; height:100%; object-fit:cover; border-radius:999px; }
.td-presence { position:absolute; right:-2px; bottom:-2px; width:11px; height:11px; border-radius:50%;
  background:${PRESENCE_GREEN}; border:2px solid #fff; }
.td-username { font-size:13px; font-weight:600; color:${TEXT}; }

/* ---------------- body ---------------- */
/* Page balance: content is centred and capped so cards never stretch
   edge-to-edge on wide monitors; heading and grid share the same column. */
.td-body { flex:1; width:100%; max-width:1640px; margin:0 auto;
  padding:clamp(16px,3vw,28px) clamp(14px,3vw,28px) 56px; }
.td-heading { display:flex; flex-wrap:wrap; align-items:center; gap:10px; margin:2px 2px 18px; }
.td-heading h2 { margin:0; font-size:clamp(20px,2.3vw,24px); font-weight:500; color:${TEXT}; }
.td-count { background:#E8DEF8; border:none; border-radius:8px; padding:4px 12px;
  font-size:12.5px; font-weight:600; color:#1D192B; white-space:nowrap; }
/* Selected-course chip: names the course the rail actions act on. */
.td-selchip { display:inline-flex; align-items:center; gap:2px; background:${BRAND_TINT}; color:${BRAND};
  border-radius:999px; padding:4px 6px 4px 12px; font-size:12.5px; font-weight:600;
  max-width:min(300px,100%); min-width:0; white-space:nowrap; }
.td-selchip-name { overflow:hidden; text-overflow:ellipsis; min-width:0; }
.td-selclear { width:22px; height:22px; border-radius:999px; border:none; background:transparent;
  color:${BRAND}; display:flex; align-items:center; justify-content:center; cursor:pointer;
  flex-shrink:0; padding:0; }
.td-selclear:hover { background:rgba(103,80,164,.14); }
.td-hint { font-size:12px; color:${TEXT_3}; white-space:nowrap; }

.td-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(320px,100%),1fr));
  gap:clamp(14px,1.8vw,20px); }

/* M3 outlined cards: 12dp radius, elevation-1 hover lift, no layout shift. */
.td-card { background:#fff; border:1px solid ${STROKE}; border-radius:12px; overflow:hidden;
  display:flex; flex-direction:column; min-width:0; cursor:pointer;
  box-shadow:0 1px 2px rgba(0,0,0,.06); transition:box-shadow .18s ease, transform .18s ease; }
.td-card:hover { transform:translateY(-1px);
  box-shadow:0 2px 6px rgba(0,0,0,.10), 0 1px 2px rgba(0,0,0,.06); }
/* Selected card (all actions now live in the rail): primary ring + check
   badge on the media. An outline avoids the layout shift a 2px border adds. */
.td-card.selected { outline:2px solid ${BRAND}; outline-offset:2px; }
.td-check { position:absolute; top:10px; right:10px; width:26px; height:26px; border-radius:999px;
  background:${BRAND}; color:#fff; display:flex; align-items:center; justify-content:center;
  box-shadow:0 1px 4px rgba(0,0,0,.25); }

.td-media { position:relative; width:100%; height:clamp(140px,20vw,180px); background:${BRAND_TINT}; }
.td-media img { width:100%; height:100%; object-fit:cover; display:block; }
.td-media-fallback { width:100%; height:100%; display:flex; align-items:center; justify-content:center;
  font-size:52px; font-weight:600; color:${BRAND};
  background:linear-gradient(135deg, #E8EBFA 0%, ${BRAND_TINT} 55%, #F3F0FB 100%); }

.td-cardbody { padding:14px 16px 12px; flex:1; display:flex; flex-direction:column; min-width:0; }
.td-cardtitle { margin:0 0 5px; font-size:16px; font-weight:600; color:${TEXT}; }
.td-carddesc { margin:0; color:${TEXT_3}; font-size:13px; line-height:1.55;
  overflow-wrap:break-word; }
.td-meta { display:flex; flex-wrap:wrap; gap:6px; margin-top:12px; }
/* Pills wrap as whole units (container flex-wrap) — labels never break mid-word. */
.td-metapill { display:inline-flex; align-items:center; gap:6px; font-size:12px; font-weight:600;
  color:${TEXT_2}; background:${RAIL_BG}; border:none; border-radius:999px; padding:5px 12px;
  white-space:nowrap; }
/* Per-card course actions (Live class + Assignment) — tonal pills matching the
   strip buttons. They act on the card's own course, so no selection is needed. */
.td-cardactions { display:flex; gap:8px; margin-top:14px; }
.td-cardbtn { flex:1 1 0; display:inline-flex; align-items:center; justify-content:center; gap:6px;
  min-width:0; height:36px; padding:0 12px; border-radius:999px; border:none;
  background:${BRAND_TINT}; color:${BRAND}; font-size:12.5px; font-weight:600;
  cursor:pointer; font-family:inherit; white-space:nowrap; transition:background .12s; }
.td-cardbtn:hover { background:#DCCEF8; }
.td-cardbtn:active { background:#D4C1F5; }
.td-cardbtn svg { flex-shrink:0; }
/* Section page (Course Books / Case Gallery opened from the rail) — replaces
   the courses grid while open. A slim back bar returns to the grid. */
.td-section { display:flex; flex-direction:column; min-width:0; }
.td-section-backbar { display:flex; align-items:center; gap:8px; padding:2px 2px 16px; }
.td-backbtn { display:inline-flex; align-items:center; gap:6px; height:36px; padding:0 14px 0 10px;
  border:none; border-radius:999px; background:transparent; color:${TEXT_2}; font-size:13px;
  font-weight:600; cursor:pointer; font-family:inherit; transition:background .12s, color .12s; }
.td-backbtn:hover { background:${HOVER_BG}; color:${BRAND}; }
.td-backbtn svg { flex-shrink:0; }
.td-card:focus-visible, .td-railbtn:focus-visible, .td-chip:focus-visible,
.td-close:focus-visible, .td-delbtn:focus-visible, .td-btn-primary:focus-visible,
.td-stripbtn:focus-visible, .td-stripclose:focus-visible, .td-selclear:focus-visible,
.td-cardbtn:focus-visible, .td-backbtn:focus-visible
  { outline:2px solid ${BRAND}; outline-offset:2px; }

/* ---------------- dialogs (M3 panels) ---------------- */
.td-overlay { position:fixed; inset:0; background:rgba(0,0,0,.4); display:flex;
  align-items:center; justify-content:center; z-index:1000; padding:20px;
  backdrop-filter:blur(2px); }
.td-dialog { background:#fff; border-radius:28px; width:100%; max-width:580px;
  max-height:88vh; max-height:88dvh; display:flex; flex-direction:column; overflow:hidden;
  box-shadow:0 32px 64px rgba(0,0,0,.24), 0 2px 21px rgba(0,0,0,.18); }
.td-sheet-handle { display:none; }
.td-dialog-head { padding:24px 24px 8px; display:flex; align-items:flex-start;
  justify-content:space-between; gap:12px; border-bottom:none; }
.td-dialog-title { margin:0; font-size:21px; font-weight:600; color:${TEXT}; }
.td-dialog-sub { margin:3px 0 0; font-size:12.5px; color:${TEXT_3}; }
.td-dialog-body { padding:18px 22px 24px; overflow-y:auto; }
/* Overlay scrollbar inside dialogs. */
.td-dialog-body::-webkit-scrollbar { width:10px; }
.td-dialog-body::-webkit-scrollbar-track { background:transparent; }
.td-dialog-body::-webkit-scrollbar-thumb { background:#C8C8C8; border-radius:5px;
  border:2px solid #fff; }
.td-dialog-body::-webkit-scrollbar-thumb:hover { background:#B4B4B4; }
.td-close { width:40px; height:40px; border-radius:999px; border:none; background:transparent;
  color:${TEXT_2}; display:flex; align-items:center; justify-content:center; cursor:pointer;
  flex-shrink:0; transition:background .12s; }
.td-close:hover { background:${PRESSED_BG}; }

/* M3 outlined text field: 4dp radius, 16px text (no mobile zoom), primary
   ring on focus — replaces the old Fluent underline emphasis. */
.td-field { width:100%; padding:12px 16px; border:1px solid ${STROKE_2}; border-radius:4px;
  font-size:16px; font-family:inherit; color:${TEXT}; outline:none; background:#fff;
  margin-bottom:12px; transition:border-color .12s, box-shadow .12s; }
.td-field:focus { border-color:${BRAND}; box-shadow:inset 0 0 0 1px ${BRAND}; }
.td-field::placeholder { color:${PLACEHOLDER}; }
.td-label { font-size:13px; font-weight:600; color:${TEXT_2}; margin:2px 0 6px; display:block; }
.td-btn-primary { width:100%; height:48px; padding:0 18px; border:none; border-radius:999px; background:${BRAND};
  color:#fff; font-size:15px; font-weight:600; font-family:inherit; cursor:pointer;
  margin-top:4px; transition:background .12s; }
.td-btn-primary:hover { background:${BRAND_HOVER}; }
.td-btn-primary:active { background:${BRAND_PRESSED}; }
.td-btn-primary:disabled { background:${HOVER_BG}; color:${STROKE_2}; cursor:default; }
.td-upcoming { margin:20px 0 10px; font-size:13px; font-weight:600; color:${TEXT_2}; }

.td-listitem { display:flex; align-items:center; gap:12px; padding:8px 10px; border-radius:12px;
  transition:background .12s; }
.td-listitem:hover { background:${HOVER_BG}; }
.td-lavatar { width:36px; height:36px; border-radius:999px; background:${BRAND_TINT}; color:${BRAND};
  font-weight:600; font-size:14px; display:flex; align-items:center; justify-content:center;
  overflow:hidden; flex-shrink:0; }
.td-lavatar img { width:100%; height:100%; object-fit:cover; }
.td-listmeta { flex:1; min-width:0; }
.td-listname { font-size:14px; font-weight:600; color:${TEXT};
  overflow-wrap:break-word; }
.td-listsub { font-size:12.5px; color:${TEXT_3}; margin-top:1px;
  overflow-wrap:break-word; }

.td-schedrow { display:flex; align-items:center; gap:12px; background:#fff; border:1px solid ${STROKE};
  border-radius:12px; padding:10px 12px; }
.td-datesq { width:46px; border-radius:12px; background:${BRAND_TINT}; text-align:center;
  padding:6px 0 5px; flex-shrink:0; }
.td-datesq b { display:block; font-size:17px; font-weight:600; color:${BRAND}; line-height:1.1; }
.td-datesq span { font-size:10px; font-weight:600; color:${BRAND}; text-transform:uppercase;
  letter-spacing:.4px; }
.td-delbtn { border:none; background:transparent; color:${DANGER}; font-size:13px; font-weight:600;
  padding:8px 14px; border-radius:999px; cursor:pointer; font-family:inherit; flex-shrink:0;
  transition:background .12s; }
.td-delbtn:hover { background:${DANGER_TINT}; }

.td-empty { background:#fff; border:1px solid ${STROKE}; border-radius:12px; padding:52px 28px;
  text-align:center; }
.td-emptyicon { width:72px; height:72px; border-radius:50%; background:${BRAND_TINT}; color:${BRAND};
  display:flex; align-items:center; justify-content:center; margin:0 auto 16px; }
.td-emptytitle { margin:0 0 8px; font-size:18px; font-weight:600; color:${TEXT}; }
.td-emptysub { margin:0 auto; font-size:13.5px; color:${TEXT_3}; line-height:1.6; max-width:430px; }
.td-emptysmall { text-align:center; color:${TEXT_3}; padding:24px 0; font-size:13.5px; margin:0; }
.td-nomatch { text-align:center; color:${TEXT_3}; font-size:14px; padding:36px 0; margin:0;
  background:#fff; border:1px dashed ${STROKE_2}; border-radius:10px; }
.td-skel { border-radius:12px; background:linear-gradient(100deg,#ECE6F1 40%,#F8F5FC 50%,#ECE6F1 60%);
  background-size:200% 100%; animation:td-shimmer 1.3s infinite linear; }
@keyframes td-shimmer { to { background-position:-200% 0; } }

/* ---------------- mobile contextual action strip ----------------
   Phones collapse the rail into a bottom nav, so the rail-only course
   actions reappear here as a strip above the nav while a course is
   selected — the Android contextual-action-bar pattern. */
.td-actionstrip { position:fixed; left:0; right:0; bottom:calc(58px + env(safe-area-inset-bottom));
  z-index:41; display:none; align-items:center; gap:8px; padding:10px 12px; background:#fff;
  border-top:1px solid ${STROKE}; box-shadow:0 -4px 16px rgba(0,0,0,.08); overflow-x:auto;
  -webkit-overflow-scrolling:touch; scrollbar-width:none; }
.td-actionstrip::-webkit-scrollbar { display:none; }
.td-stripcourse { flex:0 1 auto; min-width:0; display:inline-flex; align-items:center; height:36px;
  padding:0 12px; border-radius:999px; background:${RAIL_BG}; color:${TEXT_2}; font-size:12px;
  font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:140px; }
.td-stripbtn { flex:0 0 auto; display:inline-flex; align-items:center; height:36px; padding:0 14px;
  border-radius:999px; border:none; background:${BRAND_TINT}; color:${BRAND}; font-size:12px;
  font-weight:600; cursor:pointer; font-family:inherit; white-space:nowrap; }
.td-stripbtn:hover { background:#DCCEF8; }
.td-stripbtn:active { background:#D4C1F5; }
.td-stripclose { flex:0 0 auto; width:36px; height:36px; border-radius:999px; border:none;
  background:transparent; color:${TEXT_2}; display:flex; align-items:center; justify-content:center;
  cursor:pointer; margin-left:2px; }
.td-stripclose:hover { background:${HOVER_BG}; }

/* ---------------- responsive ---------------- */
@media (max-width:760px){
  .td-username, .td-phone { display:none; }
  .td-chip { padding-right:4px; }
  .td-bar-grid { grid-template-columns:1fr auto; }
  .td-heading-search { flex:1 1 100%; }
  .td-rail { top:auto; bottom:0; left:0; right:0; width:auto; height:58px; flex-direction:row;
    justify-content:space-around; align-items:center; padding:4px 8px;
    border-top:1px solid ${STROKE}; box-shadow:0 -1px 4px rgba(0,0,0,.06); }
  .td-railspacer { display:none; }
  .td-railnav { flex-direction:row; margin-top:0; }
  /* Rail actions move into the contextual strip above this bar. */
  .td-railactions, .td-raildiv { display:none; }
  .td-actionstrip { display:flex; }
  .td-main.strip-open { padding-bottom:calc(132px + env(safe-area-inset-bottom)); }
  .td-logo { width:30px; height:30px; }
  .td-name { font-size:14px; }
  .td-bar-grid { gap:10px; }
  .td-rail { padding-bottom:max(6px, env(safe-area-inset-bottom)); }
  .td-main { margin-left:0; padding-bottom:calc(70px + env(safe-area-inset-bottom)); }
  .td-body { padding-bottom:24px; }
}
@media (max-width:640px){
  .td-overlay { align-items:flex-end; padding:0; }
  .td-dialog { max-width:100%; border-radius:28px 28px 0 0; max-height:92dvh; }
  .td-sheet-handle { display:block; width:36px; height:4px; border-radius:2px;
    background:${STROKE_2}; margin:10px auto 0; }
}
@media (max-width:380px){
  /* Small Androids / iPhone SE: tighten the brand lockup so the business
     name keeps maximum room without pushing the avatar chip out of the bar. */
  .td-logo { width:26px; height:26px; }
  .td-brand { gap:8px; }
  .td-bar-grid { gap:8px; padding-inline:10px; }
}
/* Short landscape (phone rotated): the sticky bar + bottom rail would eat
   ~30% of a 375px-tall viewport — let the bar scroll away, slim the rail. */
@media (max-width:760px) and (max-height:520px){
  .td-bar { position:static; }
  .td-search { padding:4px 10px; }
  .td-rail { height:48px; }
  .td-actionstrip { bottom:48px; }
  .td-main { padding-bottom:56px; }
  .td-main.strip-open { padding-bottom:110px; }
  .td-body { padding:12px 14px 20px; }
}
/* Wide layout — two balanced bands: media (~2/5) | body (guaranteed ≥260px).
   Live class + Assignment are per-card buttons, so the old fixed 176px action
   column is gone and the track shrank to match. */
@media (min-width:1150px){
  .td-grid { grid-template-columns:repeat(auto-fill,minmax(min(560px,100%),1fr)); }
  .td-card { flex-direction:row; align-items:stretch; }
  .td-media { width:clamp(200px,18vw,250px); height:auto; min-height:216px; flex-shrink:0; }
  .td-cardbody { flex:1 1 0; min-width:260px; justify-content:center; padding:20px 24px; }
  .td-cardtitle { font-size:17px; }
}
`;

async function cacheAvatarImage(userId: string, url: string) {
  try {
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

export default function TrainerDashboard() {
  const navigate = useNavigate();

  /* ---- synchronous first paint: everything localStorage already has ---- */
  const [currentUser] = useState<User | null>(() => {
    const u = readJSON<Partial<User> | null>("currentUser", null);
    return u && u.id && u.tenantId ? (u as User) : null;
  });
  const [settings, setSettings] = useState<BusinessSettings | null>(() =>
    readJSON<BusinessSettings | null>("localBusinessSettings", null)
  );
  const [profilePic, setProfilePic] = useState<string | null>(() => {
    if (!currentUser) return null;
    const cached = localStorage.getItem(`cachedAvatar_${currentUser.id}`);
    if (cached) return cached;
    const p = readJSON<{ avatar_url?: string } | null>(`cachedProfile_${currentUser.id}`, null);
    return p?.avatar_url || currentUser.profilePic || null;
  });
  const [profilePicError, setProfilePicError] = useState(false);
  const [courses, setCourses] = useState<Course[]>(() => readJSON<Course[]>(COURSES_CACHE, []));
  const [courseStats, setCourseStats] = useState<Record<string, number>>(() =>
    readJSON<Record<string, number>>(STATS_CACHE, {})
  );
  const [pendingForms, setPendingForms] = useState<number>(() => readJSON<number>(FORMS_CACHE, 0));
  const [loading, setLoading] = useState<boolean>(() => courses.length === 0);
  const [query, setQuery] = useState("");
  /* The rail's course actions (Upload / Attendance / Schedule) operate on
     ONE course — the card the trainer clicks. (Live class and Assignment are
     per-card buttons, so they don't need a selection.) Null until a card is
     selected; the chip by the heading names the target. */
  const [activeCourseId, setActiveCourseId] = useState<string | null>(null);

  /* Course Books & Case Gallery open as their own page (hiding the courses
     grid) when their rail button is clicked — mirrors UserDashboard's
     sectionView. null = courses grid; "books" / "cases" = that section's
     page. They only mount (and fetch) while open. */
  const [sectionView, setSectionView] = useState<"books" | "cases" | null>(null);

  const [attendanceCourse, setAttendanceCourse] = useState<Course | null>(null);
  const [assignedLearners, setAssignedLearners] = useState<Array<{ id: string; username: string; phone: string; profilePic: string }>>([]);
  const [loadingLearners, setLoadingLearners] = useState(false);
  const [scheduleCourse, setScheduleCourse] = useState<Course | null>(null);
  const [schedules, setSchedules] = useState<Array<{ id: string; title: string; scheduled_at: string; description?: string }>>([]);
  const [newScheduleTitle, setNewScheduleTitle] = useState("");
  const [newScheduleDesc, setNewScheduleDesc] = useState("");
  const [newScheduleDate, setNewScheduleDate] = useState("");

  /* ---- guard: not logged in → login screen ---- */
  useEffect(() => {
    if (!currentUser) navigate("/");
  }, [currentUser, navigate]);

  /* ---- background refresh: business settings (non-blocking) ---- */
  useEffect(() => {
    if (!currentUser?.tenantId) return;
    (async () => {
      try {
        const { data: s } = await supabase.from("business_settings").select("*").eq("tenant_id", currentUser.tenantId).maybeSingle();
        if (s) {
          const mapped = { id: s.id, businessName: s.business_name || "", address: s.address || "", phone: s.phone || "", email: s.email || "", website: s.website || "", logo: s.logo || "", header: s.header || "", adminProfile: s.admin_profile || "", loginBackground: s.login_background || "", themeColor: s.theme_color || "", appBarItems: s.app_bar_items || [], tenantId: s.tenant_id, createdAt: s.created_at };
          setSettings(mapped);
          localStorage.setItem("localBusinessSettings", JSON.stringify(mapped));
        }
      } catch { console.warn("Offline: Settings"); }
    })();
  }, [currentUser]);

  /* ---- background refresh: trainer avatar (cached value already painted) ---- */
  useEffect(() => {
    if (!currentUser?.id) return;
    setProfilePicError(false);

    const cached = localStorage.getItem(`cachedAvatar_${currentUser.id}`);
    const cachedProfile = readJSON<{ avatar_url?: string } | null>(`cachedProfile_${currentUser.id}`, null);
    if (cached || cachedProfile?.avatar_url || currentUser.profilePic) {
      setProfilePic(cached || cachedProfile?.avatar_url || currentUser.profilePic || null);
    }

    (async () => {
      try {
        const { data } = await supabase.from("profile_settings").select("avatar_url").eq("user_id", currentUser.id).maybeSingle();
        if (data?.avatar_url) {
          setProfilePic(data.avatar_url);
          localStorage.setItem(`cachedProfile_${currentUser.id}`, JSON.stringify({ id: currentUser.id, username: currentUser.username, role: currentUser.role, avatar_url: data.avatar_url }));
          cacheAvatarImage(currentUser.id, data.avatar_url);
          return;
        }

        const { data: u } = await supabase.from("users").select("profile_pic").eq("id", currentUser.id).maybeSingle();
        if (u?.profile_pic) {
          setProfilePic(u.profile_pic);
          cacheAvatarImage(currentUser.id, u.profile_pic);
        } else {
          setProfilePic(currentUser.profilePic || null);
        }
      } catch {}
    })();
  }, [currentUser]);

  /* ---- background refresh: pending forms (both queries in parallel) ---- */
  useEffect(() => {
    if (!currentUser?.tenantId || !currentUser?.id) return;
    (async () => {
      try {
        const [{ data: forms }, { data: subs }] = await Promise.all([
          supabase.from("forms").select("id").eq("tenant_id", currentUser.tenantId).eq("status", "published"),
          supabase.from("form_submissions").select("form_id").eq("user_id", currentUser.id),
        ]);
        const filled = new Set((subs || []).map((s: { form_id: string }) => s.form_id));
        const count = (forms || []).filter((f: { id: string }) => !filled.has(f.id)).length;
        setPendingForms(count);
        writeJSON(FORMS_CACHE, count);
      } catch {}
    })();
  }, [currentUser]);

  /* ---- courses: local Dexie paints instantly, Supabase reconciles behind it ---- */
  const fetchCourses = useCallback(async () => {
    if (!currentUser?.id || !currentUser?.tenantId) return;

    // 1) Local Dexie — instant, works fully offline. getTrainerCourses reads
    //    this user's active enrollments (v7.3: role is NOT gated — the role
    //    field on a user's own enrollment is unreliable) and resolves them
    //    to course rows already in the local store.
    try {
      const localCourses = await getTrainerCourses(currentUser.id);
      setCourses((prev) => (prev.length > 0 ? prev : localCourses)); // never clobber cached content with a smaller list
    } catch (e) { console.error("Local courses fetch failed", e); }
    setLoading(false); // skeleton gone at this point — network no longer blocks the UI

    // 2) Cloud via SECURITY DEFINER RPCs. The browser Supabase client runs
    //    as the ANON role (MedStat tokens, not Supabase Auth), so direct
    //    .from("courses") / .from("enrollments") reads return ZERO rows
    //    under the authenticated RLS policies — that was the trainer's empty
    //    dashboard. fetchCoursesFromSupabase / pullEnrollmentsFromCloud call
    //    the anon-cloud-rpc.sql functions (SECURITY DEFINER, tenant-param),
    //    and v7.3 courseDB merges their results INTO Dexie (tombstone +
    //    pending-edit guards). After the pulls, getTrainerCourses reads the
    //    merged store.
    try {
      await Promise.all([
        fetchCoursesFromSupabase(currentUser.tenantId),
        pullEnrollmentsFromCloud(currentUser.tenantId),
      ]);

      const merged = await getTrainerCourses(currentUser.id);
      // NO-BLINK: swap to the merged list when it is non-empty; otherwise
      // keep what already painted (a silent RPC failure must not blank the
      // list). A genuinely-unenrolled trainer with no local cache sees [].
      setCourses((prev) =>
        merged.length > 0 ? merged : prev.length > 0 ? prev : [],
      );
      if (merged.length > 0) writeJSON(COURSES_CACHE, merged);

      // Learner pills from the pulled enrollments (trainee-role, active,
      // not the trainer themself) — a local Dexie read, so it works the
      // same way offline. Replaces the old direct .from("enrollments")
      // stats query that returned zero rows under anon RLS.
      const counts = await getCourseLearnerCounts(currentUser.tenantId, currentUser.id);
      setCourseStats(counts);
      writeJSON(STATS_CACHE, counts);
    } catch (err) { console.warn("Cloud pull failed — keeping local courses", err); }
  }, [currentUser]);

  useEffect(() => { fetchCourses(); }, [fetchCourses]);

  /* ---- client-side search: filters the already-loaded list instantly ---- */
  const q = query.trim().toLowerCase();
  const visibleCourses = q
    ? courses.filter((c) => (c.name || "").toLowerCase().includes(q) || (c.description || "").toLowerCase().includes(q))
    : courses;
  const activeCourse = courses.find((c) => c.id === activeCourseId) ?? null;

  async function openAttendance(course: Course) {
    setAttendanceCourse(course);
    setLoadingLearners(true);
    try {
      // Active, non-deleted trainee enrollments only — soft-unenrolled
      // learners must not appear in attendance / SMS targeting. NULL status
      // ≡ 'active' (column default; legacy inserts bypassed it). The trainer
      // themself is excluded (their own row may carry role 'trainee').
      const { data: enrollments } = await supabase.from("enrollments").select("user_id").eq("course_id", course.id).eq("role", "trainee").or("status.eq.active,status.is.null").is("deleted_at", null).neq("user_id", currentUser?.id).eq("tenant_id", currentUser?.tenantId);
      if (enrollments && enrollments.length > 0) {
        const userIds = enrollments.map((e: { user_id: string }) => e.user_id);
        const { data: users } = await supabase.from("users").select("id, username, phone, profile_pic").in("id", userIds);
        setAssignedLearners((users || []).map((u: Record<string, string>) => ({ id: u.id, username: u.username || "Unknown", phone: u.phone || "", profilePic: u.profile_pic || "" })));
      } else { setAssignedLearners([]); }
    } catch (e) { console.error("Failed to load learners", e); setAssignedLearners([]); }
    finally { setLoadingLearners(false); }
  }

  const loadSchedules = useCallback(async () => {
    if (!scheduleCourse) return;
    try {
      const { data } = await supabase.from("schedules").select("*").eq("course_id", scheduleCourse.id).order("scheduled_at", { ascending: true });
      setSchedules((data || []).map((s: { id: string; title: string; scheduled_at: string; description?: string }) => ({ id: s.id, title: s.title, scheduled_at: s.scheduled_at, description: s.description })));
    } catch (e) { console.error("Could not load schedules:", e); setSchedules([]); }
  }, [scheduleCourse]);

  useEffect(() => { loadSchedules(); }, [loadSchedules]);

  async function handleCreateSchedule() {
    if (!scheduleCourse || !currentUser || !newScheduleTitle || !newScheduleDate) return;
    try {
      const { error } = await supabase.from("schedules").insert({
        id: crypto.randomUUID(), tenant_id: currentUser.tenantId, course_id: scheduleCourse.id, trainer_id: currentUser.id, trainer_name: currentUser.username,
        title: newScheduleTitle, description: newScheduleDesc, scheduled_at: new Date(newScheduleDate).toISOString(),
      });
      if (error) throw error;
      setNewScheduleTitle(""); setNewScheduleDesc(""); setNewScheduleDate("");
      loadSchedules();
    } catch (e) { console.error("Failed to save schedule:", e); alert("Failed to save schedule."); }
  }

  async function handleDeleteSchedule(id: string) {
    try { await supabase.from("schedules").delete().eq("id", id); setSchedules((prev) => prev.filter((s) => s.id !== id)); } catch (e) { console.error("Failed to delete schedule:", e); }
  }

  function handleLogout() {
    localStorage.removeItem("currentUser"); localStorage.removeItem("authToken"); localStorage.removeItem("adminDeviceId");
    window.dispatchEvent(new Event("authStateChanged")); navigate("/");
  }

  const businessName = settings?.businessName || "";
  const businessLogo = normalizeImageSrc(settings?.logo);
  const phone = settings?.phone || "";

  return (
    <div className="td-root">
      <style>{TD_CSS}</style>

      {/* -------- left app rail --------
          Navigation + the course actions that still need a selected course
          (Upload / Attendance / Schedule). Live class and Assignment live on
          each course card; Books and Cases open their own page here. */}
      <aside className="td-rail">
        <nav className="td-railnav" aria-label="Main navigation">
          <button className="td-railbtn" onClick={() => navigate("/forms")} title="Forms" aria-label="Forms">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><line x1="16" y1="13" x2="8" y2="13" /><line x1="16" y1="17" x2="8" y2="17" /></svg>
            <span className="td-raillabel">Forms</span>
            {pendingForms > 0 && <span className="td-railbadge">{pendingForms > 99 ? "99+" : pendingForms}</span>}
          </button>
          <button
            className={`td-railbtn${sectionView === "books" ? " active" : ""}`}
            onClick={() => setSectionView((v) => (v === "books" ? null : "books"))}
            title="Course books & materials"
            aria-label="Course books and materials"
            aria-pressed={sectionView === "books"}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" /><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" /></svg>
            <span className="td-raillabel">Books</span>
          </button>
          <button
            className={`td-railbtn${sectionView === "cases" ? " active" : ""}`}
            onClick={() => setSectionView((v) => (v === "cases" ? null : "cases"))}
            title="Case Gallery"
            aria-label="Case gallery"
            aria-pressed={sectionView === "cases"}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18" /><line x1="7" y1="2" x2="7" y2="22" /><line x1="17" y1="2" x2="17" y2="22" /><line x1="2" y1="12" x2="22" y2="12" /><line x1="2" y1="7" x2="7" y2="7" /><line x1="2" y1="17" x2="7" y2="17" /><line x1="17" y1="17" x2="22" y2="17" /><line x1="17" y1="7" x2="22" y2="7" /></svg>
            <span className="td-raillabel">Cases</span>
          </button>
          <button className="td-railbtn" onClick={() => navigate("/trainer/settings")} title="Settings" aria-label="Settings">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>
            <span className="td-raillabel">Settings</span>
          </button>
        </nav>

        <div className="td-raildiv" role="separator" aria-hidden="true" />
        <div className="td-railactions" aria-label="Course actions">
          <button
            className="td-railbtn"
            disabled={!activeCourse}
            onClick={() => activeCourse && navigate(`/trainer/upload/${activeCourse.id}`)}
            title={activeCourse ? `Upload materials — ${activeCourse.name}` : "Select a course first"}
            aria-label="Upload materials"
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="17 8 12 3 7 8" /><line x1="12" y1="3" x2="12" y2="15" /></svg>
            <span className="td-raillabel">Upload</span>
          </button>
          <button
            className="td-railbtn"
            disabled={!activeCourse}
            onClick={() => activeCourse && openAttendance(activeCourse)}
            title={activeCourse ? `Attendance — ${activeCourse.name}` : "Select a course first"}
            aria-label="Attendance"
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M9 11l3 3L22 4" /><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" /></svg>
            <span className="td-raillabel">Attendance</span>
          </button>
          <button
            className="td-railbtn"
            disabled={!activeCourse}
            onClick={() => activeCourse && setScheduleCourse(activeCourse)}
            title={activeCourse ? `Schedule sessions — ${activeCourse.name}` : "Select a course first"}
            aria-label="Schedule sessions"
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /></svg>
            <span className="td-raillabel">Schedule</span>
          </button>
        </div>
        <div className="td-railspacer" />
        <button className="td-railbtn" onClick={handleLogout} title="Log out" aria-label="Log out">
          <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><polyline points="16 17 21 12 16 7" /><line x1="21" y1="12" x2="9" y2="12" /></svg>
          <span className="td-raillabel">Log out</span>
        </button>
      </aside>

      {/* -------- top bar + content -------- */}
      <div className={activeCourse && !sectionView ? "td-main strip-open" : "td-main"}>
        <header className="td-bar">
          <div className="td-bar-grid">
            <div className="td-brand">
              {businessLogo ? (
                <img className="td-logo" src={businessLogo} alt="Logo" />
              ) : (
                <span className="td-logo td-logo-fallback">{(businessName || "M").charAt(0).toUpperCase()}</span>
              )}
              <div style={{ minWidth: 0 }}>
                {businessName && <h1 className="td-name">{businessName}</h1>}
                {phone && (
                  <a className="td-phone" href={`tel:${phone.replace(/\s+/g, "")}`}>
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" /></svg>
                    {phone}
                  </a>
                )}
              </div>
            </div>

            <div className="td-bar-actions">
              <button className="td-chip" onClick={() => navigate("/trainer/settings")} title="Profile &amp; settings">
                <span className="td-avatar">
                  {profilePic && !profilePicError ? (
                    <img src={profilePic} alt="" onError={() => setProfilePicError(true)} />
                  ) : (
                    <span>{initialsOf(currentUser?.username, "?")}</span>
                  )}
                  <span className="td-presence" title="Available" />
                </span>
                <span className="td-username">{currentUser?.username}</span>
              </button>
            </div>
          </div>
        </header>

        <main className="td-body">
          {sectionView === null ? (
          <>
          <div className="td-heading">
            <h2>My courses</h2>
            {!loading && (
              <span className="td-count">
                {q ? `${visibleCourses.length} of ${courses.length}` : `${courses.length} assigned`}
              </span>
            )}
            {!loading && courses.length > 0 && !activeCourse && (
              <span className="td-hint">Select a course to unlock the rail actions</span>
            )}
            {activeCourse && (
              <span className="td-selchip" title={activeCourse.name}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
                <span className="td-selchip-name">{activeCourse.name}</span>
                <button className="td-selclear" onClick={() => setActiveCourseId(null)} title="Clear selection" aria-label="Clear course selection">
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
                </button>
              </span>
            )}
            {courses.length > 0 && (
              <div className="td-search td-heading-search">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="7" /><line x1="21" y1="21" x2="16.65" y2="16.65" /></svg>
                <input
                  type="text" placeholder="Search courses…" aria-label="Search courses"
                  value={query} onChange={(e) => setQuery(e.target.value)}
                />
              </div>
            )}
          </div>

          {loading && (
            <div className="td-grid">
              <div className="td-skel" style={{ height: 320 }} />
              <div className="td-skel" style={{ height: 320 }} />
            </div>
          )}

          {!loading && courses.length === 0 && (
            <div className="td-empty">
              <div className="td-emptyicon">
                <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></svg>
              </div>
              <h3 className="td-emptytitle">No courses assigned</h3>
              <p className="td-emptysub">Your administrator hasn&apos;t assigned any courses to you yet. Once they do, your classes will appear here.</p>
            </div>
          )}

          {!loading && courses.length > 0 && visibleCourses.length === 0 && (
            <p className="td-nomatch">No courses match &ldquo;{query.trim()}&rdquo;.</p>
          )}

          {!loading && visibleCourses.length > 0 && (
            <div className="td-grid">
              {visibleCourses.map((course) => {
                const learnerCount = (course.id && courseStats[course.id]) || 0;
                const start = course.startDate ? new Date(course.startDate) : null;
                const startValid = start ? !isNaN(start.getTime()) : false;
                const selected = course.id === activeCourseId;
                const toggleSelect = () => setActiveCourseId(selected ? null : course.id ?? null);
                return (
                  <div
                    className={`td-card${selected ? " selected" : ""}`}
                    key={course.id}
                    role="button"
                    tabIndex={0}
                    aria-pressed={selected}
                    onClick={toggleSelect}
                    onKeyDown={(e) => {
                      /* Only toggle when the card itself has focus — let the
                         per-card buttons handle their own Enter/Space. */
                      if (e.currentTarget !== e.target) return;
                      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleSelect(); }
                    }}
                  >
                    <div className="td-media">
                      {course.logo ? (
                        <img src={course.logo} alt={course.name} loading="lazy" decoding="async" />
                      ) : (
                        <div className="td-media-fallback">{(course.name || "C").charAt(0).toUpperCase()}</div>
                      )}
                      {selected && (
                        <span className="td-check" aria-hidden="true">
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
                        </span>
                      )}
                    </div>

                    <div className="td-cardbody">
                      <h3 className="td-cardtitle">{course.name}</h3>
                      <p className="td-carddesc">{course.description || "No description provided."}</p>
                      <div className="td-meta">
                        <span className="td-metapill">
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></svg>
                          {learnerCount} learner{learnerCount === 1 ? "" : "s"}
                        </span>
                        {startValid && (
                          <span className="td-metapill">
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /></svg>
                            Starts {start!.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}
                          </span>
                        )}
                      </div>
                      <div className="td-cardactions">
                        <button
                          className="td-cardbtn"
                          onClick={(e) => { e.stopPropagation(); navigate(`/trainer/live/${course.id}`); }}
                          title={`Live class — ${course.name}`}
                          aria-label={`Start live class for ${course.name}`}
                        >
                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><polygon points="23 7 16 12 23 17 23 7" /><rect x="1" y="5" width="15" height="14" rx="2" ry="2" /></svg>
                          Live class
                        </button>
                        <button
                          className="td-cardbtn"
                          onClick={(e) => { e.stopPropagation(); navigate(`/trainer/assignments/${course.id}`); }}
                          title={`Assignments — ${course.name}`}
                          aria-label={`Assignments for ${course.name}`}
                        >
                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><line x1="16" y1="13" x2="8" y2="13" /><line x1="16" y1="17" x2="8" y2="17" /></svg>
                          Assignment
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          </>
          ) : (
            <section className="td-section">
              <div className="td-section-backbar">
                <button className="td-backbtn" onClick={() => setSectionView(null)} aria-label="Back to courses">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
                  Back to courses
                </button>
              </div>
              {sectionView === "books" ? (
                <CourseBooks
                  tenantId={currentUser?.tenantId}
                  username={currentUser?.username}
                  role={currentUser?.role}
                  courses={courses.map((c) => ({ id: c.id ?? "", name: c.name ?? "" }))}
                  theme="purple"
                />
              ) : (
                <CaseGallery
                  mode="trainer"
                  tenantId={currentUser?.tenantId}
                  userId={currentUser?.id}
                  username={currentUser?.username}
                  courses={courses.map((c) => ({ id: c.id ?? "", name: c.name ?? "" }))}
                  theme="purple"
                />
              )}
            </section>
          )}
        </main>
      </div>

      {/* -------- mobile contextual action strip --------
          Phones collapse the rail into a bottom nav, so the rail-only
          course actions reappear here while a course is selected. */}
      {activeCourse && !sectionView && (
        <div className="td-actionstrip" role="toolbar" aria-label={`Course actions — ${activeCourse.name}`}>
          <span className="td-stripcourse">{activeCourse.name}</span>
          <button className="td-stripbtn" onClick={() => navigate(`/trainer/upload/${activeCourse.id}`)}>Upload</button>
          <button className="td-stripbtn" onClick={() => openAttendance(activeCourse)}>Attendance</button>
          <button className="td-stripbtn" onClick={() => setScheduleCourse(activeCourse)}>Schedule</button>
          <button className="td-stripclose" onClick={() => setActiveCourseId(null)} title="Clear selection" aria-label="Clear course selection">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
          </button>
        </div>
      )}

      {/* -------- attendance dialog -------- */}
      {attendanceCourse && (
        <div className="td-overlay" onClick={() => setAttendanceCourse(null)}>
          <div className="td-dialog" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
            <div className="td-sheet-handle" />
            <div className="td-dialog-head">
              <div style={{ minWidth: 0 }}>
                <h2 className="td-dialog-title">{attendanceCourse.name}</h2>
                <p className="td-dialog-sub">
                  {loadingLearners ? "Loading learners…" : `${assignedLearners.length} learner${assignedLearners.length === 1 ? "" : "s"} enrolled`}
                </p>
              </div>
              <button className="td-close" onClick={() => setAttendanceCourse(null)} title="Close" aria-label="Close">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
              </button>
            </div>
            <div className="td-dialog-body">
              {loadingLearners ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div className="td-skel" style={{ height: 52, borderRadius: 6 }} />
                  <div className="td-skel" style={{ height: 52, borderRadius: 6 }} />
                  <div className="td-skel" style={{ height: 52, borderRadius: 6 }} />
                </div>
              ) : assignedLearners.length === 0 ? (
                <p className="td-emptysmall">No learners enrolled yet.</p>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 2, margin: "0 -10px" }}>
                  {assignedLearners.map((learner) => (
                    <div className="td-listitem" key={learner.id}>
                      <span className="td-lavatar">
                        {learner.profilePic ? <img src={learner.profilePic} alt="" /> : learner.username?.charAt(0).toUpperCase()}
                      </span>
                      <div className="td-listmeta">
                        <div className="td-listname">{learner.username}</div>
                        <div className="td-listsub">{learner.phone || "No phone"}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* -------- schedule dialog -------- */}
      {scheduleCourse && (
        <div className="td-overlay" onClick={() => setScheduleCourse(null)}>
          <div className="td-dialog" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
            <div className="td-sheet-handle" />
            <div className="td-dialog-head">
              <div style={{ minWidth: 0 }}>
                <h2 className="td-dialog-title">Schedule sessions</h2>
                <p className="td-dialog-sub">{scheduleCourse.name}</p>
              </div>
              <button className="td-close" onClick={() => setScheduleCourse(null)} title="Close" aria-label="Close">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
              </button>
            </div>
            <div className="td-dialog-body">
              <div style={{ background: RAIL_BG, borderRadius: 12, padding: 16, marginBottom: 20 }}>
                <input
                  className="td-field" type="text" placeholder="Session title"
                  value={newScheduleTitle} onChange={(e) => setNewScheduleTitle(e.target.value)}
                />
                <textarea
                  className="td-field" placeholder="Description (optional)" rows={2} style={{ resize: "none" }}
                  value={newScheduleDesc} onChange={(e) => setNewScheduleDesc(e.target.value)}
                />
                <label className="td-label">Date &amp; time</label>
                <input
                  className="td-field" type="datetime-local"
                  value={newScheduleDate} onChange={(e) => setNewScheduleDate(e.target.value)}
                />
                <button
                  className="td-btn-primary" onClick={handleCreateSchedule}
                  disabled={!newScheduleTitle || !newScheduleDate}
                >
                  Add session
                </button>
              </div>

              <h3 className="td-upcoming">Upcoming</h3>
              {schedules.length === 0 ? (
                <p className="td-emptysmall">No sessions scheduled yet.</p>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {schedules.map((sch) => {
                    const d = new Date(sch.scheduled_at);
                    const valid = !isNaN(d.getTime());
                    return (
                      <div className="td-schedrow" key={sch.id}>
                        <div className="td-datesq">
                          <b>{valid ? d.getDate() : "—"}</b>
                          <span>{valid ? d.toLocaleString(undefined, { month: "short" }) : ""}</span>
                        </div>
                        <div className="td-listmeta">
                          <div className="td-listname">{sch.title}</div>
                          {sch.description && <div className="td-listsub">{sch.description}</div>}
                          <div className="td-listsub">{valid ? d.toLocaleString() : ""}</div>
                        </div>
                        <button className="td-delbtn" onClick={() => handleDeleteSchedule(sch.id)}>Delete</button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

