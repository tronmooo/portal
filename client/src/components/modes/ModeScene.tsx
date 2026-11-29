// The background behind an AI Mode (shared/ai-modes.ts `ModeTheme`).
//
// A scene is one of a FIXED set, drawn here from the mode's two colors
// (`--m1`, `--m2`): gradients and a few shapes, never a stored picture, a URL
// or markup from a model (AM1). It is decoration only — `aria-hidden`, no
// pointer events, no layout: whatever sits on it lays itself out.
//
// A scene is always dark, like a photograph, in both app themes: what is
// written on it is white. Motion is transform / opacity (index.css
// `.mode-scene`), off when the theme says "still" and collapsed by the
// reduced-motion rule.
import type { CSSProperties } from "react";
import { defaultModeTheme, type AiMode, type ModeColor, type ModeTheme } from "@shared/ai-modes";
import { modeHsl } from "./ModeIcon";

const TREES = [4, 11, 17, 25, 31, 40, 47, 55, 61, 70, 78, 85, 93];
const EMBERS = [8, 19, 27, 38, 46, 57, 66, 74, 83, 92];
const ORBS: Array<[number, number, number]> = [[8, 20, 56], [30, 62, 34], [52, 12, 44], [70, 55, 70], [88, 18, 30], [94, 70, 46]];

function Shapes({ scene }: { scene: ModeTheme["scene"] }) {
  switch (scene) {
    case "aurora":
      return <><span className="ms-a" /><span className="ms-b" /><span className="ms-c" /></>;
    case "sunset":
      return (
        <>
          <span className="ms-a" /><span className="ms-b" />
          <svg className="ms-stones" viewBox="0 0 60 80" aria-hidden="true">
            <ellipse cx="30" cy="70" rx="26" ry="9" /><ellipse cx="31" cy="54" rx="19" ry="8" /><ellipse cx="29" cy="40" rx="14" ry="6.5" />
            <ellipse cx="31" cy="28" rx="10" ry="5.5" /><ellipse cx="30" cy="18" rx="6.5" ry="4.5" />
          </svg>
        </>
      );
    case "starfield":
      return <><span className="ms-a" /><span className="ms-b" /><span className="ms-c" /></>;
    case "grid":
      return <><span className="ms-c" /><span className="ms-a" /><span className="ms-b" /></>;
    case "mist":
      return (
        <>
          <svg className="ms-fill" viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true">
            {TREES.map((x, i) => <polygon key={`b${x}`} className="ms-far" points={`${x - 5},40 ${x},${10 + (i % 4) * 4} ${x + 5},40`} />)}
            {TREES.map((x, i) => <polygon key={`f${x}`} className="ms-near" points={`${x - 1},40 ${x + 4},${20 + (i % 3) * 5} ${x + 9},40`} />)}
          </svg>
          <span className="ms-a" /><span className="ms-b" />
        </>
      );
    case "peaks":
      return (
        <>
          <span className="ms-a" />
          <svg className="ms-fill" viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true">
            <polygon className="ms-far" points="0,40 0,26 14,14 24,24 38,8 52,25 64,15 78,27 90,12 100,22 100,40" />
            <polygon className="ms-mid" points="0,40 0,32 10,24 22,33 36,20 48,32 60,22 74,34 86,23 100,31 100,40" />
            <polygon className="ms-near" points="0,40 0,37 16,30 30,38 46,31 62,38 80,31 100,37 100,40" />
          </svg>
        </>
      );
    case "waves":
      return (
        <>
          {(["ms-far", "ms-mid", "ms-near"] as const).map((cls, i) => (
            <svg key={cls} className={`ms-wave ${cls}`} viewBox="0 0 400 40" preserveAspectRatio="none" aria-hidden="true">
              <path d={`M0 ${14 + i * 6} Q 25 ${4 + i * 6} 50 ${14 + i * 6} T 100 ${14 + i * 6} T 150 ${14 + i * 6} T 200 ${14 + i * 6} T 250 ${14 + i * 6} T 300 ${14 + i * 6} T 350 ${14 + i * 6} T 400 ${14 + i * 6} V40 H0 Z`} />
            </svg>
          ))}
        </>
      );
    case "orbs":
      return <>{ORBS.map(([x, y, d], i) => <span key={i} className="ms-orb" style={{ left: `${x}%`, top: `${y}%`, width: d, height: d, animationDelay: `${-i * 1.7}s` } as CSSProperties} />)}</>;
    case "dawn":
      return <><span className="ms-b" /><span className="ms-a" /></>;
    case "ember":
      return <><span className="ms-a" />{EMBERS.map((x, i) => <span key={x} className="ms-spark" style={{ left: `${x}%`, animationDelay: `${-i * 0.9}s` } as CSSProperties} />)}</>;
    case "prism":
      return <><span className="ms-a" /><span className="ms-b" /><span className="ms-c" /></>;
    default:
      return null;
  }
}

export function ModeScene({ color, theme, className = "", fade = true }: {
  color: ModeColor; theme?: ModeTheme; className?: string;
  /** Darken the reading side so text on the scene stays legible (off for a small swatch). */
  fade?: boolean;
}) {
  const t = theme ?? defaultModeTheme(color);
  return (
    <div className={`mode-scene ${className}`} data-scene={t.scene} data-motion={t.motion} data-fade={fade ? "1" : undefined} aria-hidden="true" data-testid="mode-scene"
      style={{ ["--m1" as any]: modeHsl(color), ["--m2" as any]: modeHsl(t.accent2) }}>
      <Shapes scene={t.scene} />
    </div>
  );
}

/** A card-sized strip of a mode's scene with its icon on it: the mode's "cover" in a list. */
export function ModeCover({ mode, className = "", children }: { mode: Pick<AiMode, "color" | "theme">; className?: string; children?: React.ReactNode }) {
  return (
    <span className={`relative block overflow-hidden text-white ${className}`}>
      <ModeScene color={mode.color} theme={mode.theme} fade={false} />
      <span className="relative block">{children}</span>
    </span>
  );
}
