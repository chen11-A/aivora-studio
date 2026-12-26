import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, X } from "lucide-react";
import { solveOrthogonalPerspective, type LineSegment2D } from "@shared/spatial-perspective-solver";

type Point = { x: number; y: number };

const DEFAULT_SEGMENTS: { x1: LineSegment2D; x2: LineSegment2D; z1: LineSegment2D; z2: LineSegment2D } = {
  x1: { a: { x: 0.14, y: 0.78 }, b: { x: 0.42, y: 0.56 } },
  x2: { a: { x: 0.16, y: 0.34 }, b: { x: 0.44, y: 0.46 } },
  z1: { a: { x: 0.86, y: 0.78 }, b: { x: 0.56, y: 0.55 } },
  z2: { a: { x: 0.84, y: 0.34 }, b: { x: 0.55, y: 0.46 } },
};

/**
 * Interactive fSpy-style orthogonal 2-VP perspective calibration overlay.
 * Drag the red (X-axis) and green (Z-axis) line endpoints onto background structural edges
 * (doorframes, tiles, beams) to solve real camera FOV, pitch, and roll.
 */
export function SpatialPerspectiveOverlay(props: {
  widthPx: number;
  heightPx: number;
  onApply: (solved: { vFovDeg: number; pitchDeg: number; rollDeg: number }) => void;
  onClose: () => void;
}) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [segs, setSegs] = useState(DEFAULT_SEGMENTS);
  const [edited, setEdited] = useState<Set<string>>(() => new Set());
  const [viewport, setViewport] = useState<React.CSSProperties | null>(null);
  // The canvas is letterboxed inside the flexible stage. Solve on its rendered rectangle only.
  useLayoutEffect(() => {
    const svg = svgRef.current;
    const wrapper = svg?.parentElement;
    const canvas = wrapper?.parentElement?.querySelector("canvas");
    if (!canvas || !wrapper) return;
    function measure() {
      const outer = wrapper!.getBoundingClientRect(), inner = canvas!.getBoundingClientRect();
      setViewport(inner.width && inner.height ? {
        left: inner.left - outer.left, top: inner.top - outer.top,
        width: inner.width, height: inner.height,
      } : null);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(wrapper);
    observer.observe(canvas);
    measure();
    return () => observer.disconnect();
  }, []);
  const [dragTarget, setDragTarget] = useState<{ key: keyof typeof DEFAULT_SEGMENTS; end: "a" | "b" } | null>(null);

  const scaleSeg = (s: LineSegment2D): LineSegment2D => ({
    a: { x: s.a.x * props.widthPx, y: s.a.y * props.heightPx },
    b: { x: s.b.x * props.widthPx, y: s.b.y * props.heightPx },
  });

  const result = useMemo(
    () =>
      solveOrthogonalPerspective({
        width: props.widthPx,
        height: props.heightPx,
        xAxisLines: [scaleSeg(segs.x1), scaleSeg(segs.x2)],
        zAxisLines: [scaleSeg(segs.z1), scaleSeg(segs.z2)],
      }),
    [segs, props.widthPx, props.heightPx],
  );
  const solved = result.ok ? result.calibration : null;
  const complete = Boolean(viewport && edited.size === 8 && solved && solved.vFovDeg <= 95 && solved.vFovDeg > 12 &&
    Object.values(segs).every(({ a, b }) => Math.hypot(b.x - a.x, b.y - a.y) > 0.03));

  function toNorm(e: React.PointerEvent): Point {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0.5, y: 0.5 };
    return {
      x: Math.max(0.01, Math.min(0.99, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0.01, Math.min(0.99, (e.clientY - rect.top) / rect.height)),
    };
  }

  return (
    <div className="absolute inset-0 z-20 pointer-events-auto select-none">
      <svg
        ref={svgRef}
        viewBox="0 0 1 1"
        preserveAspectRatio="none"
        className="absolute cursor-crosshair touch-none" style={viewport ?? { visibility: "hidden" }}
        onPointerMove={(e) => {
          if (!dragTarget) return;
          const pt = toNorm(e);
          const point = dragTarget.key + dragTarget.end;
          setEdited(prev => new Set(prev).add(point));
          setSegs((prev) => ({
            ...prev,
            [dragTarget.key]: { ...prev[dragTarget.key], [dragTarget.end]: pt },
          }));
        }}
        onPointerUp={() => setDragTarget(null)}
        onPointerLeave={() => setDragTarget(null)}
      >
        {(["x1", "x2", "z1", "z2"] as const).map((key) => {
          const s = segs[key];
          const color = key.startsWith("x") ? "#ef4444" : "#22c55e";
          return (
            <g key={key}>
              <line x1={s.a.x} y1={s.a.y} x2={s.b.x} y2={s.b.y} stroke={color} strokeWidth={0.004} />
              {(["a", "b"] as const).map((end) => (
                <circle
                  key={end}
                  cx={s[end].x}
                  cy={s[end].y}
                  r={0.014}
                  fill={color}
                  stroke="#fff"
                  strokeWidth={0.003}
                  className="cursor-grab"
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    setDragTarget({ key, end });
                  }}
                />
              ))}
            </g>
          );
        })}
      </svg>
      <div className="absolute top-2 left-1/2 -translate-x-1/2 rounded-lg bg-[var(--bg-overlay-chip)] border border-white/15 px-3 py-1.5 flex flex-wrap items-center w-max max-w-full gap-2 text-[11px] text-white shadow-lg">
        <span>沿结构边拖动红绿线两端 · {edited.size}/8</span>
        <span className="tabular-nums text-emerald-300">
          {edited.size < 8 ? "缺少标点，焦距未知" : solved && !complete ? "估算超出可用镜头范围" : solved
            ? `估计 FOV ${solved.vFovDeg.toFixed(1)}° · 俯仰 ${solved.pitchDeg.toFixed(1)}° · 横滚 ${solved.rollDeg.toFixed(1)}°`
            : result.ok
              ? ""
              : result.message}
        </span>
        <button
          type="button"
          disabled={!complete}
          onClick={() => complete && solved && props.onApply({ vFovDeg: solved.vFovDeg, pitchDeg: solved.pitchDeg, rollDeg: solved.rollDeg })}
          className="h-6 px-2 rounded bg-[var(--accent-primary)] text-white inline-flex items-center gap-1 disabled:opacity-40 cursor-pointer"
        >
          <Check className="w-3 h-3" /> 仅应用估计视角
        </button>
        <button
          type="button"
          onClick={props.onClose}
          className="p-1 rounded hover:bg-white/10 cursor-pointer"
          aria-label="关闭透视标定"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}
