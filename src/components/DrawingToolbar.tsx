
/* ============================================================================
 * src/components/DrawingToolbar.tsx
 * Trainer tool panel for the canvas blackboard.
 *
 * Tools:
 * - Pen (P)
 * - Duster eraser (E)
 * - Text labels (T)
 *
 * Keyboard shortcuts are ignored while typing in form fields.
 * ========================================================================== */

import { useEffect } from "react";
import type { FC, ReactNode, CSSProperties } from "react";
import { FONT_FAMILIES } from "./DrawingBlackboard";
import type { ToolType, FontOptions } from "./DrawingBlackboard";

interface DrawingToolbarProps {
  activeTool: ToolType;
  onToolChange: (tool: ToolType) => void;
  penColor: string;
  onPenColorChange: (color: string) => void;
  penWidth: number;
  onPenWidthChange: (width: number) => void;
  eraserSize: number;
  onEraserSizeChange: (size: number) => void;
  fontOptions: FontOptions;
  onFontOptionsChange: (options: Partial<FontOptions>) => void;
  onClear: () => void;
  isTrainer: boolean;
  compact?: boolean;
}

const PEN_COLORS = [
  "#FFFFFF",
  "#FF0000",
  "#00FF00",
  "#0000FF",
  "#FFFF00",
  "#FF00FF",
  "#00FFFF",
  "#FF8800",
  "#888888",
  "#000000",
];

const FONT_SIZES = [12, 16, 20, 24, 32, 40, 48, 64];

const FONT_WEIGHTS = [
  { label: "Normal", value: "normal" },
  { label: "Bold", value: "bold" },
  { label: "Light", value: "300" },
];

const FONT_STYLES = [
  { label: "Normal", value: "normal" },
  { label: "Italic", value: "italic" },
];

// ==================== SMALL COMPONENTS ====================

const ToolButton: FC<{
  active: boolean;
  onClick: () => void;
  title: string;
  children: ReactNode;
}> = ({ active, onClick, title, children }) => (
  <button
    type="button"
    onClick={onClick}
    title={title}
    aria-label={title}
    aria-pressed={active}
    style={{
      width: "40px",
      height: "40px",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      background: active ? "#007AFF" : "#1A1A1A",
      color: "#fff",
      border: active ? "none" : "1px solid #444",
      borderRadius: "8px",
      cursor: "pointer",
      transition: "all 0.2s ease",
      flexShrink: 0,
    }}
  >
    {children}
  </button>
);

const SectionLabel: FC<{ children: ReactNode }> = ({ children }) => (
  <span
    style={{
      color: "#888",
      fontSize: "11px",
      textTransform: "uppercase",
      letterSpacing: "1px",
    }}
  >
    {children}
  </span>
);

const ColorPicker: FC<{
  colors: string[];
  value: string;
  onChange: (color: string) => void;
}> = ({ colors, value, onChange }) => (
  <div style={{ display: "flex", flexWrap: "wrap", gap: "4px" }}>
    {colors.map((color) => (
      <button
        key={color}
        type="button"
        onClick={() => onChange(color)}
        title={`Select ${color}`}
        aria-label={`Select ${color}`}
        aria-pressed={value.toLowerCase() === color.toLowerCase()}
        style={{
          width: "24px",
          height: "24px",
          borderRadius: "50%",
          background: color,
          border:
            value.toLowerCase() === color.toLowerCase()
              ? "2px solid #007AFF"
              : "2px solid #444",
          cursor: "pointer",
          padding: 0,
        }}
      />
    ))}

    <label
      title="Custom color"
      style={{
        width: "24px",
        height: "24px",
        borderRadius: "50%",
        background:
          "conic-gradient(red, yellow, lime, aqua, blue, magenta, red)",
        border: "2px solid #444",
        cursor: "pointer",
        position: "relative",
        overflow: "hidden",
      }}
    >
      <input
        type="color"
        value={value}
        aria-label="Choose custom color"
        onChange={(e) => onChange(e.target.value)}
        style={{
          position: "absolute",
          opacity: 0,
          width: "100%",
          height: "100%",
          cursor: "pointer",
        }}
      />
    </label>
  </div>
);

const SelectInput: FC<{
  value: string | number;
  onChange: (value: string) => void;
  children: ReactNode;
}> = ({ value, onChange, children }) => (
  <select
    value={value}
    onChange={(e) => onChange(e.target.value)}
    style={{
      background: "#1A1A1A",
      color: "#fff",
      border: "1px solid #444",
      borderRadius: "6px",
      padding: "6px 8px",
      fontSize: "13px",
      cursor: "pointer",
      width: "100%",
    }}
  >
    {children}
  </select>
);

// ==================== MAIN TOOLBAR ====================

export const DrawingToolbar: FC<DrawingToolbarProps> = ({
  activeTool,
  onToolChange,
  penColor,
  onPenColorChange,
  penWidth,
  onPenWidthChange,
  eraserSize,
  onEraserSizeChange,
  fontOptions,
  onFontOptionsChange,
  onClear,
  isTrainer,
  compact = false,
}) => {
  // Keyboard shortcuts: P / E / T.
  useEffect(() => {
    if (!isTrainer) return;

    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const target = e.target as HTMLElement | null;

      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }

      const key = e.key.toLowerCase();

      if (key === "p") onToolChange("pen");
      else if (key === "e") onToolChange("eraser");
      else if (key === "t") onToolChange("text");
    };

    window.addEventListener("keydown", onKey);

    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [isTrainer, onToolChange]);

  if (!isTrainer) return null;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: compact ? "8px" : "12px",
        padding: compact ? "8px" : "12px",
        background: "#2A2A2A",
        borderRadius: "12px",
        boxShadow: "0 4px 12px rgba(0,0,0,0.3)",
        maxHeight: "90vh",
        overflowY: "auto",
      }}
    >
      {/* Tools */}
      <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
        <SectionLabel>Tools</SectionLabel>

        <div style={{ display: "flex", gap: "4px" }}>
          {/* Pen */}
          <ToolButton
            active={activeTool === "pen"}
            onClick={() => onToolChange("pen")}
            title="Pen (P)"
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
              <path d="m15 5 4 4" />
            </svg>
          </ToolButton>

          {/* Duster eraser */}
          <ToolButton
            active={activeTool === "eraser"}
            onClick={() => onToolChange("eraser")}
            title="Duster Eraser (E)"
          >
            <svg
              width="25"
              height="25"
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
                stroke="#F4D49A"
                strokeWidth="4"
              />

              <path
                d="M18 18 Q50 10 82 18"
                stroke="#FFE0A5"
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
                stroke="#B38B6A"
                strokeWidth="2"
              />

              <path
                d="M18 49 V55 M28 49 V55 M38 49 V55 M48 49 V55 M58 49 V55 M68 49 V55 M78 49 V55"
                stroke="#E5D4C0"
                strokeWidth="2"
              />

              <path
                d="M18 62 Q50 70 82 62"
                stroke="#B7A28A"
                strokeWidth="5"
                strokeLinecap="round"
              />
            </svg>
          </ToolButton>

          {/* Text */}
          <ToolButton
            active={activeTool === "text"}
            onClick={() => onToolChange("text")}
            title="Text — add or move labels (T)"
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points="4 7 4 4 20 4 20 7" />
              <line x1="9" y1="20" x2="15" y2="20" />
              <line x1="12" y1="4" x2="12" y2="20" />
            </svg>
          </ToolButton>
        </div>
      </div>

      {/* Pen Options */}
      {activeTool === "pen" && (
        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          <SectionLabel>Pen Color</SectionLabel>

          <ColorPicker
            colors={PEN_COLORS}
            value={penColor}
            onChange={onPenColorChange}
          />

          <SectionLabel>Pen Size: {penWidth}px</SectionLabel>

          <input
            type="range"
            min="1"
            max="20"
            value={penWidth}
            onChange={(e) => onPenWidthChange(Number(e.target.value))}
            style={{ width: "100%", accentColor: "#007AFF" }}
          />
        </div>
      )}

      {/* Duster Options */}
      {activeTool === "eraser" && (
        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          <SectionLabel>Duster Size: {eraserSize}px</SectionLabel>

          <input
            type="range"
            min="10"
            max="100"
            value={eraserSize}
            onChange={(e) => onEraserSizeChange(Number(e.target.value))}
            style={{ width: "100%", accentColor: "#007AFF" }}
          />

          <div
            style={{
              display: "flex",
              justifyContent: "center",
              alignItems: "center",
              height: eraserSize + 20,
            }}
          >
            <div
              style={{
                width: eraserSize,
                height: eraserSize,
                borderRadius: "50%",
                border: "2px dashed rgba(255,255,255,0.5)",
              }}
            />
          </div>

          <p
            style={{
              margin: 0,
              color: "#888",
              fontSize: "11px",
              lineHeight: 1.4,
              textAlign: "center",
            }}
          >
            Move the duster over the board to erase.
          </p>
        </div>
      )}

      {/* Text Options */}
      {activeTool === "text" && (
        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          <SectionLabel>Font Family</SectionLabel>

          <SelectInput
            value={fontOptions.fontFamily}
            onChange={(value) =>
              onFontOptionsChange({ fontFamily: value })
            }
          >
            {FONT_FAMILIES.map((family) => (
              <option
                key={family}
                value={family}
                style={{ fontFamily: family }}
              >
                {family}
              </option>
            ))}
          </SelectInput>

          <SectionLabel>Font Size: {fontOptions.fontSize}px</SectionLabel>

          <SelectInput
            value={fontOptions.fontSize}
            onChange={(value) =>
              onFontOptionsChange({ fontSize: Number(value) })
            }
          >
            {FONT_SIZES.map((size) => (
              <option key={size} value={size}>
                {size}px
              </option>
            ))}
          </SelectInput>

          <SectionLabel>Weight</SectionLabel>

          <div style={{ display: "flex", gap: "4px" }}>
            {FONT_WEIGHTS.map((weight) => (
              <button
                key={weight.value}
                type="button"
                onClick={() =>
                  onFontOptionsChange({ fontWeight: weight.value })
                }
                style={{
                  flex: 1,
                  padding: "6px",
                  background:
                    fontOptions.fontWeight === weight.value
                      ? "#007AFF"
                      : "#1A1A1A",
                  color: "#fff",
                  border: "1px solid #444",
                  borderRadius: "6px",
                  cursor: "pointer",
                  fontSize: "12px",
                  fontWeight: weight.value as CSSProperties["fontWeight"],
                }}
              >
                {weight.label}
              </button>
            ))}
          </div>

          <SectionLabel>Style</SectionLabel>

          <div style={{ display: "flex", gap: "4px" }}>
            {FONT_STYLES.map((style) => (
              <button
                key={style.value}
                type="button"
                onClick={() =>
                  onFontOptionsChange({ fontStyle: style.value })
                }
                style={{
                  flex: 1,
                  padding: "6px",
                  background:
                    fontOptions.fontStyle === style.value
                      ? "#007AFF"
                      : "#1A1A1A",
                  color: "#fff",
                  border: "1px solid #444",
                  borderRadius: "6px",
                  cursor: "pointer",
                  fontSize: "12px",
                  fontStyle: style.value as CSSProperties["fontStyle"],
                }}
              >
                {style.label}
              </button>
            ))}
          </div>

          <SectionLabel>Text Color</SectionLabel>

          <ColorPicker
            colors={PEN_COLORS.slice(0, 6)}
            value={fontOptions.fontColor}
            onChange={(color) =>
              onFontOptionsChange({ fontColor: color })
            }
          />

          {/* Text preview */}
          <div
            style={{
              padding: "12px",
              background: "#1A1A1A",
              borderRadius: "8px",
              border: "1px solid #444",
              overflow: "hidden",
            }}
          >
            <span
              style={{
                fontFamily: fontOptions.fontFamily,
                fontSize: Math.min(fontOptions.fontSize, 24),
                fontWeight:
                  fontOptions.fontWeight as CSSProperties["fontWeight"],
                fontStyle:
                  fontOptions.fontStyle as CSSProperties["fontStyle"],
                color: fontOptions.fontColor,
                overflowWrap: "anywhere",
              }}
            >
              Sample Text
            </span>
          </div>

          <p
            style={{
              margin: 0,
              color: "#888",
              fontSize: "11px",
              lineHeight: 1.5,
            }}
          >
            Tap the board to place a label, type, then press Enter. Tap an
            existing label to edit it; drag it to move. Draw with mouse,
            finger or stylus.
          </p>
        </div>
      )}

      {/* Clear */}
      <button
        type="button"
        onClick={onClear}
        style={{
          padding: "10px",
          background: "#FF4444",
          color: "#fff",
          border: "none",
          borderRadius: "8px",
          cursor: "pointer",
          fontSize: "13px",
          fontWeight: "bold",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: "6px",
          marginTop: "8px",
        }}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="3 6 5 6 21 6" />
          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
        </svg>

        Clear All
      </button>
    </div>
  );
};

export default DrawingToolbar;
