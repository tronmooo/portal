// The icon and color of a custom AI Mode: a fixed set (shared/ai-modes.ts),
// so a mode can never ask for markup or a picture from elsewhere.
import type { CSSProperties } from "react";
import {
  Activity, Apple, Baby, BarChart3, Bed, Bike, Book, Brain, Briefcase, CalendarDays, Camera, Car, CheckCircle2, Clock, Code, Coffee, Compass,
  Droplet, Dumbbell, Film, Flame, Flower2, Gamepad2, Gift, Globe, GraduationCap, Hammer, Heart, Home, Leaf, Lightbulb, Mic, Moon, Mountain,
  Music, Palette, PawPrint, PenTool, PiggyBank, Pill, Plane, Rocket, Scale, Search, Shield, ShoppingCart, Smile, Sparkles, Sprout, Star,
  Stethoscope, Sun, Target, TreePine, TrendingUp, Trophy, Users, Utensils, Wallet, Zap, type LucideIcon,
} from "lucide-react";
import { MODE_COLORS, defaultModeTheme, type AiMode, type ModeColor, type ModeIcon, type ModeTheme } from "@shared/ai-modes";

export const MODE_ICON_COMPONENTS: Record<ModeIcon, LucideIcon> = {
  sparkles: Sparkles, heart: Heart, dumbbell: Dumbbell, apple: Apple, wallet: Wallet, briefcase: Briefcase, car: Car,
  graduation: GraduationCap, plane: Plane, search: Search, brain: Brain, target: Target, book: Book, home: Home,
  paw: PawPrint, leaf: Leaf, moon: Moon, chart: BarChart3, calendar: CalendarDays, compass: Compass,
  flame: Flame, trophy: Trophy, zap: Zap, star: Star, sun: Sun, music: Music, palette: Palette, camera: Camera, code: Code, pen: PenTool,
  lightbulb: Lightbulb, rocket: Rocket, shield: Shield, smile: Smile, users: Users, baby: Baby, stethoscope: Stethoscope, pill: Pill,
  bike: Bike, mountain: Mountain, utensils: Utensils, coffee: Coffee, cart: ShoppingCart, piggy: PiggyBank, trending: TrendingUp,
  clock: Clock, check: CheckCircle2, globe: Globe, gamepad: Gamepad2, hammer: Hammer, flower: Flower2, tree: TreePine, bed: Bed,
  droplet: Droplet, activity: Activity, scale: Scale, mic: Mic, film: Film, gift: Gift, sprout: Sprout,
};

export const modeHsl = (color: ModeColor) => MODE_COLORS[color] ?? MODE_COLORS.violet;

/** Colors whose own shade is light: text on them is dark. */
const LIGHT_COLORS = new Set<ModeColor>(["amber", "gold", "lime", "cyan", "teal", "green", "orange", "sky"]);

/**
 * The CSS variables that carry a mode's look to everything inside its screen:
 * `--m1` / `--m2` (its two colors), `--accent-hsl` (cards tint themselves with
 * it), and the primary color, so buttons, links and the person's own chat
 * bubbles take the mode's color. Color only — no size or layout.
 */
export function modeLookVars(mode: Pick<AiMode, "color" | "theme">): CSSProperties {
  const m1 = modeHsl(mode.color);
  const m2 = modeHsl((mode.theme ?? defaultModeTheme(mode.color)).accent2);
  return {
    ["--m1" as any]: m1, ["--m2" as any]: m2, ["--accent-hsl" as any]: m1,
    ["--primary" as any]: m1, ["--ring" as any]: m1,
    ["--primary-foreground" as any]: LIGHT_COLORS.has(mode.color) ? "230 50% 8%" : "0 0% 100%",
  };
}

const SIZES = {
  sm: { box: "h-7 w-7 rounded-lg", glyph: "h-4 w-4" },
  md: { box: "h-9 w-9 rounded-xl", glyph: "h-5 w-5" },
  lg: { box: "h-11 w-11 rounded-2xl", glyph: "h-6 w-6" },
  xl: { box: "h-16 w-16 rounded-full", glyph: "h-8 w-8" },
} as const;

/**
 * A mode's icon. With its `theme`, the tile is filled with the mode's
 * gradient, and glows when the theme says so (the ring pulses unless the
 * theme is still).
 */
export function ModeGlyph({ icon, color, size = "md", theme }: { icon: ModeIcon; color: ModeColor; size?: keyof typeof SIZES; theme?: ModeTheme }) {
  const Icon = MODE_ICON_COMPONENTS[icon] ?? Sparkles;
  const { box, glyph } = SIZES[size];
  const hsl = modeHsl(color);
  if (!theme) {
    return (
      <span className={`${box} shrink-0 flex items-center justify-center`} style={{ background: `hsl(${hsl} / 0.16)`, color: `hsl(${hsl})`, boxShadow: `inset 0 0 0 1px hsl(${hsl} / 0.35)` }} aria-hidden="true">
        <Icon className={glyph} />
      </span>
    );
  }
  const hsl2 = modeHsl(theme.accent2);
  return (
    <span className={`mode-glyph ${box} shrink-0 flex items-center justify-center`} data-glow={theme.glow ? "1" : undefined} data-motion={theme.motion} data-ink={LIGHT_COLORS.has(color) ? "dark" : undefined}
      style={{ ["--m1" as any]: hsl, ["--m2" as any]: hsl2 }} aria-hidden="true">
      <Icon className={glyph} />
    </span>
  );
}
