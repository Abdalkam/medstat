
/* ============================================================================
 * src/components/DrawingBlackboard.tsx
 * Shared canvas blackboard for the live classroom.
 *
 * Features:
 * - 1280 x 720 shared drawing surface.
 * - Pen, duster eraser and text tools.
 * - Movable text labels with corrected drag calculations.
 * - Live animated hand-and-pen cursor on trainee screens.
 * - Live duster cursor on trainee screens when trainer erases.
 * - Supabase Realtime synchronization.
 * - Persistent stroke and text callbacks.
 * ========================================================================== */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CSSProperties,
  PointerEvent as ReactPointerEvent,
  ChangeEvent,
  KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { supabase } from "../auth/supabase";

const CANVAS_WIDTH = 1280;
const CANVAS_HEIGHT = 720;
const MAX_VISIBLE_LINES = 6;
const REMOTE_CURSOR_TIMEOUT = 1200;

// ==================== SHARED TYPES ====================

export interface Point {
  x: number;
  y: number;
}

export interface Stroke {
  id: string;
  points: Point[];
  color?: string;
  width?: number;
  tool?: "pen" | "eraser" | "text" | "line";
}

export interface TextItem {
  id: string;
  x: number;
  y: number;
  text: string;
  fontFamily: string;
  fontSize: number;
  fontColor: string;
  fontWeight: string;
  fontStyle: string;
}

export type ToolType = "pen" | "eraser" | "text";

export interface FontOptions {
  fontFamily: string;
  fontSize: number;
  fontColor: string;
  fontWeight: string;
  fontStyle: string;
}

export const FONT_FAMILIES = [
  "Arial",
  "Times New Roman",
  "Courier New",
  "Georgia",
  "Verdana",
  "Comic Sans MS",
  "Impact",
  "Trebuchet MS",
];

interface DrawPayload {
  type:
    | "start"
    | "draw"
    | "stop"
    | "clear"
    | "erase-point"
    | "text-add"
    | "cursor";

  x: number;
  y: number;
  color?: string;
  width?: number;
  eraserSize?: number;
  textItem?: TextItem;
  tool?: ToolType;
  visible?: boolean;
}

interface RemoteCursor {
  x: number;
  y: number;
  tool: ToolType;
}

// ==================== CANVAS PRIMITIVES ====================

function drawSegment(
  ctx: CanvasRenderingContext2D,
  from: Point,
  to: Point,
  color: string,
  width: number
) {
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(to.x, to.y);
  ctx.stroke();
  ctx.restore();
}

function drawDot(
  ctx: CanvasRenderingContext2D,
  pos: Point,
  color: string,
  radius: number
) {
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(pos.x, pos.y, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function eraseCircle(
  ctx: CanvasRenderingContext2D,
  pos: Point,
  radius: number
) {
  ctx.save();
  ctx.globalCompositeOperation = "destination-out";
  ctx.beginPath();
  ctx.arc(pos.x, pos.y, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawTextItem(ctx: CanvasRenderingContext2D, t: TextItem) {
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = t.fontColor || "#FFFFFF";
  ctx.font = `${t.fontStyle || "normal"} ${t.fontWeight || "normal"} ${
    t.fontSize || 24
  }px ${t.fontFamily || "Arial"}`;
  ctx.textBaseline = "top";

  const size = t.fontSize || 24;

  String(t.text)
    .split("\n")
    .forEach((line, i) => {
      ctx.fillText(line, t.x, t.y + i * size * 1.2);
    });

  ctx.restore();
}

// ==================== COMPONENT ====================

interface DrawingBlackboardProps {
  isTrainer: boolean;
  strokes: Stroke[];
  texts?: TextItem[];
  lines?: string[];

  onStrokeEnd?: (
    points: Point[],
    tool: ToolType,
    color?: string,
    width?: number
  ) => void;

  onErase?: (pos: Point, radius: number) => void;
  onTextAdd?: (text: TextItem) => void;
  onTextDelete?: (id: string) => void;

  activeTool?: ToolType;
  fontSize?: number;
  fontFamily?: string;
  fontColor?: string;
  fontWeight?: string;
  fontStyle?: string;
  penColor?: string;
  penWidth?: number;
  eraserSize?: number;

  /** Must be identical on trainer and learner screens. */
  courseId: string;
}

export default function DrawingBlackboard({
  isTrainer,
  strokes,
  texts = [],
  lines = [],
  onStrokeEnd,
  onErase,
  onTextAdd,
  onTextDelete,
  activeTool = "pen",
  fontSize = 24,
  fontFamily = "Arial",
  fontColor = "#FFFFFF",
  fontWeight = "normal",
  fontStyle = "normal",
  penColor = "#FFFFFF",
  penWidth = 4,
  eraserSize = 30,
  courseId,
}: DrawingBlackboardProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const isDrawingRef = useRef(false);
  const currentPointsRef = useRef<Point[]>([]);
  const lastErasePosRef = useRef<Point>({ x: 0, y: 0 });
  const lastSegRef = useRef<Point | null>(null);

  const channelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);

  // Keep the original label position separate from its moving position.
  // This prevents cumulative movement drift.
  const dragRef = useRef<{
    original: TextItem;
    current: TextItem;
    startX: number;
    startY: number;
    moved: boolean;
  } | null>(null);

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const remoteCursorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );

  const [activeTextInput, setActiveTextInput] = useState<TextItem | null>(null);
  const activeTextInputRef = useRef<TextItem | null>(null);

  const [dragText, setDragText] = useState<TextItem | null>(null);
  const [cursorPos, setCursorPos] = useState<Point | null>(null);
  const [remoteCursor, setRemoteCursor] = useState<RemoteCursor | null>(null);

  // Normalize legacy labels that may not have complete properties.
  const normTexts = useMemo<TextItem[]>(
    () =>
      (texts || []).map((t, i) => ({
        id: t.id || `label-${i}`,
        x: Number(t.x) || 0,
        y: Number(t.y) || 0,
        text: t.text || "",
        fontFamily: t.fontFamily || "Arial",
        fontSize: Number(t.fontSize) || 24,
        fontColor: t.fontColor || "#FFFFFF",
        fontWeight: t.fontWeight || "normal",
        fontStyle: t.fontStyle || "normal",
      })),
    [texts]
  );

  // Latest-value mirrors for event handlers.
  const textsRef = useRef(normTexts);
  textsRef.current = normTexts;

  const activeToolRef = useRef(activeTool);
  activeToolRef.current = activeTool;

  const penOpts = useRef({ penColor, penWidth, eraserSize });
  penOpts.current = { penColor, penWidth, eraserSize };

  // ---------------- Geometry ----------------

  const bitmapRect = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return null;

    const rect = canvas.getBoundingClientRect();

    const scale =
      Math.min(rect.width / CANVAS_WIDTH, rect.height / CANVAS_HEIGHT) || 1;

    const offsetX = (rect.width - CANVAS_WIDTH * scale) / 2;
    const offsetY = (rect.height - CANVAS_HEIGHT * scale) / 2;

    return { rect, scale, offsetX, offsetY };
  }, []);

  const getPos = useCallback(
    (e: ReactPointerEvent): Point => {
      const br = bitmapRect();

      if (!br) return { x: 0, y: 0 };

      const x = (e.clientX - br.rect.left - br.offsetX) / br.scale;
      const y = (e.clientY - br.rect.top - br.offsetY) / br.scale;

      return {
        x: Math.max(0, Math.min(CANVAS_WIDTH, x)),
        y: Math.max(0, Math.min(CANVAS_HEIGHT, y)),
      };
    },
    [bitmapRect]
  );

  const overlayPct = useCallback(
    (p: Point) => {
      const br = bitmapRect();

      if (!br) return { left: "50%", top: "50%", scale: 1 };

      return {
        left: `${
          ((br.offsetX + p.x * br.scale) / br.rect.width) * 100
        }%`,
        top: `${
          ((br.offsetY + p.y * br.scale) / br.rect.height) * 100
        }%`,
        scale: br.scale,
      };
    },
    [bitmapRect]
  );

  // ---------------- Realtime broadcast ----------------

  const broadcast = useCallback(
    (payload: DrawPayload) => {
      if (isTrainer && channelRef.current) {
        void channelRef.current.send({
          type: "broadcast",
          event: "draw-event",
          payload,
        });
      }
    },
    [isTrainer]
  );

  const broadcastCursor = useCallback(
    (pos: Point, tool: ToolType) => {
      broadcast({
        type: "cursor",
        x: pos.x,
        y: pos.y,
        tool,
        visible: true,
      });
    },
    [broadcast]
  );

  // ---------------- Realtime channel ----------------

  useEffect(() => {
    if (!courseId) return;

    const channel = supabase.channel(`whiteboard-${courseId}`);
    channelRef.current = channel;

    if (!isTrainer) {
      channel.on("broadcast", { event: "draw-event" }, ({ payload }) => {
        const d = payload as DrawPayload;

        // Remote trainer cursor.
        if (d.type === "cursor") {
          if (remoteCursorTimerRef.current) {
            clearTimeout(remoteCursorTimerRef.current);
          }

          if (d.visible === false) {
            setRemoteCursor(null);
          } else {
            setRemoteCursor({
              x: d.x,
              y: d.y,
              tool: d.tool || "pen",
            });

            remoteCursorTimerRef.current = setTimeout(() => {
              setRemoteCursor(null);
            }, REMOTE_CURSOR_TIMEOUT);
          }

          return;
        }

        const ctx = canvasRef.current?.getContext("2d");
        if (!ctx) return;

        if (d.type === "start") {
          lastSegRef.current = { x: d.x, y: d.y };

          drawDot(
            ctx,
            { x: d.x, y: d.y },
            d.color || "#FFFFFF",
            (d.width || 4) / 2
          );
        } else if (d.type === "draw") {
          const from = lastSegRef.current || { x: d.x, y: d.y };

          drawSegment(
            ctx,
            from,
            { x: d.x, y: d.y },
            d.color || "#FFFFFF",
            d.width || 4
          );

          lastSegRef.current = { x: d.x, y: d.y };
        } else if (d.type === "erase-point") {
          eraseCircle(
            ctx,
            { x: d.x, y: d.y },
            (d.eraserSize || 30) / 2
          );
        } else if (d.type === "clear") {
          ctx.globalCompositeOperation = "source-over";
          ctx.fillStyle = "#1A1A1A";
          ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
          lastSegRef.current = null;
        } else if (d.type === "text-add" && d.textItem) {
          drawTextItem(ctx, d.textItem);
        }
      });
    }

    channel.subscribe();

    return () => {
      if (remoteCursorTimerRef.current) {
        clearTimeout(remoteCursorTimerRef.current);
        remoteCursorTimerRef.current = null;
      }

      supabase.removeChannel(channel);

      if (channelRef.current === channel) {
        channelRef.current = null;
      }
    };
  }, [courseId, isTrainer]);

  // ---------------- Authoritative redraw ----------------

  useEffect(() => {
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx) return;

    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#1A1A1A";
    ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

    (strokes || []).forEach((s) => {
      const pts = s.points || [];
      if (!pts.length) return;

      if (s.tool === "eraser") {
        const radius = (s.width || eraserSize) / 2;
        pts.forEach((p) => eraseCircle(ctx, p, radius));
        return;
      }

      const color = s.color || "#FFFFFF";
      const width = s.width || penWidth;

      if (s.tool === "line" && pts.length >= 2) {
        drawSegment(ctx, pts[0], pts[pts.length - 1], color, width);
      } else if (pts.length === 1) {
        drawDot(ctx, pts[0], color, width / 2);
      } else {
        for (let i = 1; i < pts.length; i++) {
          drawSegment(ctx, pts[i - 1], pts[i], color, width);
        }
      }
    });

    normTexts.forEach((t) => {
      if (!t.text) return;
      if (dragText && t.id === dragText.id) return;
      drawTextItem(ctx, t);
    });

    if (dragText) {
      drawTextItem(ctx, dragText);
    }

    const shownLines = (lines || []).slice(-MAX_VISIBLE_LINES);
    const lineHeight = Math.min(fontSize, 24) * 1.35;

    shownLines.forEach((line, i) => {
      ctx.save();
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = "rgba(255,255,255,0.95)";
      ctx.font = `normal 600 ${Math.min(fontSize, 24)}px ${
        fontFamily || "Arial"
      }`;
      ctx.textBaseline = "alphabetic";
      ctx.shadowColor = "rgba(0,0,0,0.5)";
      ctx.shadowBlur = 4;

      ctx.fillText(
        line,
        18,
        CANVAS_HEIGHT - 14 - (shownLines.length - 1 - i) * lineHeight
      );

      ctx.restore();
    });
  }, [
    strokes,
    normTexts,
    lines,
    dragText,
    eraserSize,
    penWidth,
    fontSize,
    fontFamily,
  ]);

  // ---------------- Text helpers ----------------

  const hitTestText = useCallback((pos: Point): TextItem | null => {
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx) return null;

    for (let i = textsRef.current.length - 1; i >= 0; i--) {
      const t = textsRef.current[i];
      if (!t.text) continue;

      ctx.save();

      ctx.font = `${t.fontStyle || "normal"} ${
        t.fontWeight || "normal"
      } ${t.fontSize || 24}px ${t.fontFamily || "Arial"}`;

      const size = t.fontSize || 24;
      const textLines = String(t.text).split("\n");
      const width = Math.max(
        0,
        ...textLines.map((line) => ctx.measureText(line).width)
      );

      ctx.restore();

      const height = textLines.length * size * 1.2;

      if (
        pos.x >= t.x - 10 &&
        pos.x <= t.x + width + 18 &&
        pos.y >= t.y - 8 &&
        pos.y <= t.y + height + 10
      ) {
        return t;
      }
    }

    return null;
  }, []);

  const commitText = useCallback(() => {
    const item = activeTextInputRef.current;
    if (!item) return;

    activeTextInputRef.current = null;
    setActiveTextInput(null);

    if (!item.text.trim()) {
      if (textsRef.current.some((t) => t.id === item.id)) {
        onTextDelete?.(item.id);
      }
      return;
    }

    onTextAdd?.(item);

    broadcast({
      type: "text-add",
      x: item.x,
      y: item.y,
      textItem: item,
    });
  }, [broadcast, onTextAdd, onTextDelete]);

  const cancelText = useCallback(() => {
    activeTextInputRef.current = null;
    setActiveTextInput(null);
  }, []);

  useEffect(() => {
    if (activeTextInput) {
      inputRef.current?.focus();
    }
  }, [activeTextInput]);

  // ---------------- Eraser ----------------

  const eraseAt = useCallback(
    (pos: Point) => {
      const ctx = canvasRef.current?.getContext("2d");
      if (!ctx) return;

      const radius = penOpts.current.eraserSize;

      eraseCircle(ctx, pos, radius / 2);

      broadcast({
        type: "erase-point",
        x: pos.x,
        y: pos.y,
        eraserSize: radius,
      });

      onErase?.(pos, radius);
    },
    [broadcast, onErase]
  );

  // ---------------- Pointer down ----------------

  const handlePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>) => {
      if (!isTrainer || !e.isPrimary) return;

      // Allow an open editor to lose focus naturally.
      if (activeTextInputRef.current) return;

      e.preventDefault();

      const pos = getPos(e);
      const tool = activeToolRef.current;

      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Pointer capture may not be supported in older browsers.
      }

      broadcastCursor(pos, tool);

      if (tool === "text") {
        const hit = hitTestText(pos);

        if (hit) {
          const original = { ...hit };

          dragRef.current = {
            original,
            current: { ...original },
            startX: pos.x,
            startY: pos.y,
            moved: false,
          };
        } else {
          const item: TextItem = {
            id: `text-${Date.now()}-${Math.random()
              .toString(36)
              .slice(2, 7)}`,
            x: pos.x,
            y: pos.y,
            text: "",
            fontFamily,
            fontSize,
            fontColor,
            fontWeight,
            fontStyle,
          };

          activeTextInputRef.current = item;
          setActiveTextInput(item);
        }

        return;
      }

      if (tool === "eraser") {
        isDrawingRef.current = true;
        currentPointsRef.current = [pos];
        lastErasePosRef.current = pos;
        setCursorPos(pos);
        eraseAt(pos);
        return;
      }

      // Pen.
      isDrawingRef.current = true;
      currentPointsRef.current = [pos];

      const ctx = canvasRef.current?.getContext("2d");

      if (ctx) {
        drawDot(
          ctx,
          pos,
          penOpts.current.penColor,
          penOpts.current.penWidth / 2
        );
      }

      broadcast({
        type: "start",
        x: pos.x,
        y: pos.y,
        color: penOpts.current.penColor,
        width: penOpts.current.penWidth,
      });
    },
    [
      isTrainer,
      getPos,
      hitTestText,
      fontFamily,
      fontSize,
      fontColor,
      fontWeight,
      fontStyle,
      eraseAt,
      broadcast,
      broadcastCursor,
    ]
  );

  // ---------------- Pointer move ----------------

  const handlePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>) => {
      if (!isTrainer) return;

      const pos = getPos(e);
      const tool = activeToolRef.current;

      if (!e.isPrimary) return;

      // Broadcast the trainer's cursor so trainees can see the hand/duster.
      broadcastCursor(pos, tool);

      if (tool === "eraser") {
        setCursorPos(pos);
      } else {
        setCursorPos(null);
      }

      // Move an existing text label.
      const drag = dragRef.current;

      if (tool === "text" && drag) {
        const dx = pos.x - drag.startX;
        const dy = pos.y - drag.startY;

        if (Math.hypot(dx, dy) > 8 || drag.moved) {
          drag.moved = true;

          const item: TextItem = {
            ...drag.original,
            x: Math.max(
              0,
              Math.min(CANVAS_WIDTH - 20, drag.original.x + dx)
            ),
            y: Math.max(
              0,
              Math.min(CANVAS_HEIGHT - 20, drag.original.y + dy)
            ),
          };

          drag.current = item;
          setDragText(item);
        }

        return;
      }

      if (!isDrawingRef.current) return;

      if (tool === "eraser") {
        if (
          Math.hypot(
            pos.x - lastErasePosRef.current.x,
            pos.y - lastErasePosRef.current.y
          ) < 3
        ) {
          return;
        }

        lastErasePosRef.current = pos;
        currentPointsRef.current.push(pos);
        eraseAt(pos);
        return;
      }

      // Pen.
      const pts = currentPointsRef.current;
      const from = pts[pts.length - 1] || pos;

      pts.push(pos);

      const ctx = canvasRef.current?.getContext("2d");

      if (ctx) {
        drawSegment(
          ctx,
          from,
          pos,
          penOpts.current.penColor,
          penOpts.current.penWidth
        );
      }

      broadcast({
        type: "draw",
        x: pos.x,
        y: pos.y,
        color: penOpts.current.penColor,
        width: penOpts.current.penWidth,
      });
    },
    [isTrainer, getPos, eraseAt, broadcast, broadcastCursor]
  );

  // ---------------- Finalize drawing / text movement ----------------

  const finalizeStroke = useCallback(() => {
    if (!isDrawingRef.current) {
      const drag = dragRef.current;
      dragRef.current = null;

      if (drag) {
        setDragText(null);

        if (drag.moved) {
          // Persist the final position using the original label ID.
          onTextAdd?.(drag.current);

          broadcast({
            type: "text-add",
            x: drag.current.x,
            y: drag.current.y,
            textItem: drag.current,
          });
        } else {
          // A tap on an existing label opens it for editing.
          activeTextInputRef.current = { ...drag.original };
          setActiveTextInput({ ...drag.original });
        }
      }

      return;
    }

    isDrawingRef.current = false;

    const pts = currentPointsRef.current;
    currentPointsRef.current = [];

    if (!pts.length) return;

    if (activeToolRef.current === "eraser") {
      onStrokeEnd?.(
        pts,
        "eraser",
        undefined,
        penOpts.current.eraserSize
      );
    } else {
      onStrokeEnd?.(
        pts,
        "pen",
        penOpts.current.penColor,
        penOpts.current.penWidth
      );
    }

    broadcast({
      type: "stop",
      x: pts[pts.length - 1].x,
      y: pts[pts.length - 1].y,
    });
  }, [broadcast, onStrokeEnd, onTextAdd]);

  const handlePointerUp = useCallback(() => {
    if (isTrainer) {
      finalizeStroke();
    }
  }, [isTrainer, finalizeStroke]);

  const handlePointerLeave = useCallback(() => {
    if (isTrainer) {
      // Pointer capture normally keeps movement active outside the canvas.
      // This also safely finalizes if capture is unavailable.
      if (!isDrawingRef.current && !dragRef.current) {
        setCursorPos(null);
        return;
      }

      finalizeStroke();
      setCursorPos(null);
    }
  }, [isTrainer, finalizeStroke]);

  // ---------------- Text editor ----------------

  const handleTextInput = useCallback(
    (e: ChangeEvent<HTMLTextAreaElement>) => {
      const value = e.target.value;

      setActiveTextInput((prev) =>
        prev ? { ...prev, text: value } : prev
      );

      const current = activeTextInputRef.current;

      if (current) {
        activeTextInputRef.current = {
          ...current,
          text: value,
        };
      }
    },
    []
  );

  // ---------------- Cursor presentation ----------------

  const cursorStyle: CSSProperties["cursor"] = !isTrainer
    ? "default"
    : activeTool === "eraser"
    ? "none"
    : activeTool === "text"
    ? "text"
    : "crosshair";

  const cursorOverlay =
    isTrainer && activeTool === "eraser" && cursorPos
      ? overlayPct(cursorPos)
      : null;

  const editorOverlay =
    isTrainer && activeTextInput
      ? overlayPct(activeTextInput)
      : null;

  const remoteCursorOverlay =
    !isTrainer && remoteCursor
      ? overlayPct(remoteCursor)
      : null;

  return (
    <div
      style={{
        width: "100%",
        height: "100%",
        position: "relative",
        display: "flex",
        flexDirection: "column",
        background: "#1A1A1A",
        overflow: "hidden",
        userSelect: "none",
        WebkitUserSelect: "none",
        WebkitTouchCallout: "none",
      }}
    >
      <style>
        {`
          @keyframes blackboardHandMove {
            0% { transform: rotate(-4deg) translateY(0); }
            100% { transform: rotate(3deg) translateY(2px); }
          }

          @keyframes blackboardCursorPulse {
            0% { opacity: 0.65; }
            50% { opacity: 1; }
            100% { opacity: 0.65; }
          }
        `}
      </style>

      <div
        style={{
          flex: 1,
          display: "flex",
          justifyContent: "center",
          alignItems: "center",
          overflow: "hidden",
          position: "relative",
        }}
      >
        <canvas
          ref={canvasRef}
          width={CANVAS_WIDTH}
          height={CANVAS_HEIGHT}
          style={{
            width: "100%",
            height: "100%",
            objectFit: "contain",
            touchAction: "none",
            cursor: cursorStyle,
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onPointerLeave={handlePointerLeave}
        />

        {/* Trainer's local duster cursor. */}
        {cursorOverlay && (
          <div
            style={{
              position: "absolute",
              left: cursorOverlay.left,
              top: cursorOverlay.top,
              transform: "translate(-50%, -50%)",
              pointerEvents: "none",
              zIndex: 20,
            }}
          >
            <svg
              width={76 * cursorOverlay.scale}
              height={58 * cursorOverlay.scale}
              viewBox="0 0 100 76"
              fill="none"
            >
              <rect
                x="12"
                y="8"
                width="76"
                height="43"
                rx="8"
                fill="#D7A65A"
                stroke="#9B6B2F"
                strokeWidth="3"
              />
              <path
                d="M18 18 Q50 10 82 18"
                stroke="#F4D49A"
                strokeWidth="5"
                strokeLinecap="round"
              />
              <rect
                x="10"
                y="45"
                width="80"
                height="13"
                rx="3"
                fill="#5B3424"
                stroke="#332016"
                strokeWidth="2"
              />
              <path
                d="M17 49 V55 M27 49 V55 M37 49 V55 M47 49 V55 M57 49 V55 M67 49 V55 M77 49 V55"
                stroke="#C9B39A"
                strokeWidth="2"
              />
              <path
                d="M18 62 Q50 70 82 62"
                stroke="#B7A28A"
                strokeWidth="5"
                strokeLinecap="round"
              />
            </svg>

            <div
              style={{
                position: "absolute",
                left: "50%",
                top: "50%",
                transform: "translate(-50%, -50%)",
                width: eraserSize * cursorOverlay.scale,
                height: eraserSize * cursorOverlay.scale,
                borderRadius: "50%",
                border: "2px dashed rgba(255,255,255,0.55)",
              }}
            />
          </div>
        )}

        {/* Trainee's live view of the trainer's hand holding a pen. */}
        {remoteCursorOverlay && remoteCursor?.tool !== "eraser" && (
          <div
            aria-label="Trainer writing on the blackboard"
            style={{
              position: "absolute",
              left: remoteCursorOverlay.left,
              top: remoteCursorOverlay.top,
              transform: "translate(-12%, -82%)",
              pointerEvents: "none",
              zIndex: 25,
              width: 78 * remoteCursorOverlay.scale,
              height: 88 * remoteCursorOverlay.scale,
              animation: "blackboardHandMove 0.16s ease-in-out infinite alternate",
              transformOrigin: "65% 75%",
              filter: "drop-shadow(2px 3px 3px rgba(0,0,0,0.55))",
            }}
          >
            <svg
              width="100%"
              height="100%"
              viewBox="0 0 100 112"
              fill="none"
            >
              {/* Pen barrel */}
              <path
                d="M69 7 L84 15 L49 72 L38 66 Z"
                fill="#F2C94C"
                stroke="#9B7415"
                strokeWidth="2"
              />
              <path
                d="M69 7 L75 2 L90 11 L84 15 Z"
                fill="#D9D9D9"
                stroke="#777"
                strokeWidth="1.5"
              />
              <path
                d="M38 66 L49 72 L33 82 Z"
                fill="#D7D7D7"
                stroke="#777"
                strokeWidth="1.5"
              />
              <path
                d="M33 82 L38 66"
                stroke="#333"
                strokeWidth="2"
              />

              {/* Hand and fingers */}
              <path
                d="M18 78
                   C12 72 12 64 17 59
                   L29 47
                   C33 43 38 45 39 50
                   L42 55
                   L51 43
                   C54 39 60 41 60 46
                   L57 55
                   L65 47
                   C69 43 75 47 72 52
                   L66 63
                   L74 57
                   C79 54 83 60 79 65
                   L62 89
                   C54 101 38 103 26 94
                   Z"
                fill="#E7B18B"
                stroke="#9B6348"
                strokeWidth="2.5"
                strokeLinejoin="round"
              />

              {/* Fingers gripping the pen */}
              <path
                d="M29 68 L43 54"
                stroke="#F5C6A5"
                strokeWidth="5"
                strokeLinecap="round"
              />
              <path
                d="M40 73 L54 57"
                stroke="#F5C6A5"
                strokeWidth="5"
                strokeLinecap="round"
              />

              {/* Wrist cuff */}
              <path
                d="M20 88 L31 98 L23 107 L11 96 Z"
                fill="#007AFF"
                stroke="#0055B3"
                strokeWidth="2"
              />
            </svg>
          </div>
        )}

        {/* Trainee sees the duster when the trainer is erasing. */}
        {remoteCursorOverlay && remoteCursor?.tool === "eraser" && (
          <div
            aria-label="Trainer erasing the blackboard"
            style={{
              position: "absolute",
              left: remoteCursorOverlay.left,
              top: remoteCursorOverlay.top,
              transform: "translate(-50%, -50%)",
              pointerEvents: "none",
              zIndex: 25,
              animation: "blackboardCursorPulse 0.5s ease-in-out infinite",
            }}
          >
            <svg
              width={76 * remoteCursorOverlay.scale}
              height={58 * remoteCursorOverlay.scale}
              viewBox="0 0 100 76"
              fill="none"
            >
              <rect
                x="12"
                y="8"
                width="76"
                height="43"
                rx="8"
                fill="#D7A65A"
                stroke="#9B6B2F"
                strokeWidth="3"
              />
              <path
                d="M18 18 Q50 10 82 18"
                stroke="#F4D49A"
                strokeWidth="5"
                strokeLinecap="round"
              />
              <rect
                x="10"
                y="45"
                width="80"
                height="13"
                rx="3"
                fill="#5B3424"
                stroke="#332016"
                strokeWidth="2"
              />
              <path
                d="M18 62 Q50 70 82 62"
                stroke="#B7A28A"
                strokeWidth="5"
                strokeLinecap="round"
              />
            </svg>
          </div>
        )}

        {/* Text editor. */}
        {editorOverlay && activeTextInput && (
          <textarea
            ref={inputRef}
            value={activeTextInput.text}
            onChange={handleTextInput}
            onBlur={commitText}
            onKeyDown={(e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                commitText();
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancelText();
              }
            }}
            placeholder="Name this part…"
            style={{
              position: "absolute",
              left: editorOverlay.left,
              top: editorOverlay.top,
              background: "rgba(0,0,0,0.35)",
              border: "2px dashed rgba(255,255,255,0.5)",
              borderRadius: 6,
              color: activeTextInput.fontColor,
              fontFamily: activeTextInput.fontFamily,
              fontSize: `${Math.max(
                10,
                activeTextInput.fontSize * editorOverlay.scale
              )}px`,
              fontWeight: activeTextInput.fontWeight as CSSProperties["fontWeight"],
              fontStyle: activeTextInput.fontStyle,
              padding: "2px 4px",
              resize: "none",
              outline: "none",
              minWidth: 120,
              maxWidth: 320,
              minHeight: 30,
              zIndex: 30,
              lineHeight: 1.2,
              overflow: "hidden",
            }}
          />
        )}
      </div>
    </div>
  );
}
