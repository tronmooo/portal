// The chart behind a figure on the Executive tab (shared/exec-visuals).
//
// Owner, 2026-12-01: "Everything on the executive tab should be pressable
// showing you a visualization". One sheet draws every `VisualSpec`: columns
// per day, lanes on a day axis, a habit heatmap, share bars, a line. It owns
// no data — the caller hands it specs built from the lists the card already
// drew — and writes nothing (Rule 3). "See the list" opens the card's own
// list popup.
import { useLocation } from "wouter";
import { Bar, BarChart, CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { LucideIcon } from "lucide-react";
import { BubbleModal } from "@/components/ui/bubble-modal";
import { shortDate, type VisualSpec } from "@shared/exec-visuals";

const TONE: Record<"accent" | "good" | "bad" | "muted", (accent: string) => string> = {
  accent: (a) => `hsl(${a})`,
  good: () => "hsl(155 65% 45%)",
  bad: () => "hsl(0 72% 58%)",
  muted: () => "hsl(220 10% 55%)",
};

function fmt(v: number, unit?: string): string {
  if (unit === "money") return `$${Math.round(v).toLocaleString("en-US")}`;
  if (unit === "percent") return `${Math.round(v)}%`;
  if (unit === "kcal") return `${Math.round(v).toLocaleString("en-US")} cal`;
  if (unit && unit !== "count") return `${Math.round(v * 10) / 10} ${unit}`;
  return `${Math.round(v * 10) / 10}`;
}

export function VisualBlock({ spec, accent, onOpen }: { spec: VisualSpec; accent: string; onOpen?: (href: string) => void }) {
  const head = <p className="text-[13px] font-bold mb-1.5">{spec.title}</p>;
  if (spec.type === "empty") {
    return <div data-testid="exec-visual-empty">{head}<p className="text-[12px] text-muted-foreground">{spec.reason}</p></div>;
  }

  if (spec.type === "days") {
    const data = spec.days.map((d) => ({ label: d.label, ...d.values }));
    const total = spec.days.reduce((s, d) => s + Object.values(d.values).reduce((a, b) => a + b, 0), 0);
    return (
      <div data-testid="exec-visual-days">
        {head}
        {total === 0 ? <p className="text-[12px] text-muted-foreground">Nothing in these days.</p> : (
          <div className="h-48 -ml-3" data-swipe-ignore>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="hsl(var(--border))" />
                <XAxis dataKey="label" tick={{ fontSize: 11 }} interval="preserveStartEnd" minTickGap={8} />
                <YAxis tick={{ fontSize: 11 }} width={40} allowDecimals={spec.unit !== "count"} tickFormatter={(v) => (spec.unit === "money" ? `$${v}` : String(v))} />
                <Tooltip formatter={(v: any, name: any) => [fmt(Number(v), spec.unit), spec.series.find((s) => s.key === name)?.label ?? name]}
                  contentStyle={{ fontSize: 12, borderRadius: 10 }} />
                {spec.todayIndex != null && spec.days[spec.todayIndex] && (
                  <ReferenceLine x={spec.days[spec.todayIndex].label} stroke="hsl(var(--muted-foreground))" strokeDasharray="4 3" />
                )}
                {spec.series.map((s) => <Bar key={s.key} dataKey={s.key} stackId="a" fill={TONE[s.tone](accent)} radius={[3, 3, 0, 0]} />)}
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
        {spec.series.length > 1 && (
          <div className="flex flex-wrap gap-3 mt-1 text-[11px] text-muted-foreground">
            {spec.series.map((s) => (
              <span key={s.key} className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm" style={{ background: TONE[s.tone](accent) }} aria-hidden="true" />{s.label}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (spec.type === "line") {
    return (
      <div data-testid="exec-visual-line">
        {head}
        {spec.points.length < 2 ? (
          <p className="text-[12px] text-muted-foreground">
            {spec.points.length === 1 ? `One reading so far: ${fmt(spec.points[0].value, spec.unit)} on ${spec.points[0].label}.` : "Nothing logged yet."}
          </p>
        ) : (
          <div className="h-44 -ml-3" data-swipe-ignore>
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={spec.points} margin={{ top: 6, right: 8, bottom: 0, left: 0 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="hsl(var(--border))" />
                <XAxis dataKey="label" tick={{ fontSize: 11 }} interval="preserveStartEnd" minTickGap={12} />
                <YAxis tick={{ fontSize: 11 }} width={40} domain={["auto", "auto"]} />
                <Tooltip formatter={(v: any) => fmt(Number(v), spec.unit)} contentStyle={{ fontSize: 12, borderRadius: 10 }} />
                <Line type="monotone" dataKey="value" stroke={`hsl(${accent})`} strokeWidth={2.5} dot={{ r: 2.5 }} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>
    );
  }

  if (spec.type === "bars") {
    const max = Math.max(...spec.bars.map((b) => b.value), spec.unit === "percent" ? 100 : 0) || 1;
    const sum = spec.bars.reduce((s, b) => s + b.value, 0);
    return (
      <div data-testid="exec-visual-bars">
        {head}
        <div className="space-y-1.5">
          {spec.bars.slice(0, 12).map((b) => (
            <button key={b.key} type="button" disabled={!b.href || !onOpen} onClick={() => b.href && onOpen?.(b.href)}
              className="w-full text-left disabled:cursor-default" data-testid={`exec-visual-bar-${b.key}`}>
              <div className="flex items-baseline justify-between gap-2 text-[12px]">
                <span className="truncate font-medium">{b.label}</span>
                <span className="shrink-0 tabular-nums font-bold">
                  {fmt(b.value, spec.unit)}
                  {spec.unit === "money" && sum > 0 && spec.bars.length > 1 ? <span className="font-normal text-muted-foreground"> · {Math.round((b.value / sum) * 100)}%</span> : null}
                </span>
              </div>
              <div className="mt-0.5 h-2 rounded-full bg-muted overflow-hidden" aria-hidden="true">
                <div className="h-full rounded-full" style={{ width: `${Math.max(2, Math.round((b.value / max) * 100))}%`, background: `hsl(${accent})` }} />
              </div>
            </button>
          ))}
          {spec.bars.length > 12 && <p className="text-[11px] text-muted-foreground">+{spec.bars.length - 12} more</p>}
        </div>
      </div>
    );
  }

  if (spec.type === "grid") {
    const color = (c: string) => (c === "done" ? `hsl(${accent})` : c === "missed" ? "hsl(0 72% 58% / 0.55)" : c === "off" ? "hsl(var(--muted))" : "transparent");
    return (
      <div data-testid="exec-visual-grid">
        {head}
        <div className="space-y-2">
          {spec.rows.map((r) => (
            <button key={r.key} type="button" disabled={!r.href || !onOpen} onClick={() => r.href && onOpen?.(r.href)}
              className="w-full text-left disabled:cursor-default" data-testid={`exec-visual-grid-${r.key}`}>
              <div className="flex items-baseline justify-between text-[12px]">
                <span className="truncate font-medium">{r.label}</span>
                <span className="shrink-0 tabular-nums text-muted-foreground">{r.rate == null ? "—" : `${r.rate}% of scheduled days`}</span>
              </div>
              <div className="mt-1 grid gap-[3px]" style={{ gridTemplateColumns: `repeat(${r.cells.length}, minmax(0, 1fr))` }}>
                {r.cells.map((c, i) => (
                  <span key={i} className="aspect-square rounded-[3px] border border-border/40" style={{ background: color(c) }}
                    title={`${shortDate(spec.days[i])}: ${c === "future" ? "open" : c === "off" ? "not scheduled" : c}`} />
                ))}
              </div>
            </button>
          ))}
          <div className="flex flex-wrap gap-3 text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-sm" style={{ background: `hsl(${accent})` }} />Done</span>
            <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-sm" style={{ background: "hsl(0 72% 58% / 0.55)" }} />Missed</span>
            <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-sm bg-muted" />Not scheduled</span>
            <span>{shortDate(spec.days[0])} → {shortDate(spec.days[spec.days.length - 1])}</span>
          </div>
        </div>
      </div>
    );
  }

  // lanes: a day axis from today to `span`, with an Overdue column before it.
  const pct = (offset: number) => `${Math.min(100, Math.max(0, (offset / Math.max(1, spec.span)) * 100))}%`;
  const ticks = [0, 7, 14, 21, 28, 45, 60, 90].filter((t) => t <= spec.span);
  return (
    <div data-testid="exec-visual-lanes">
      {head}
      <div className="flex gap-2">
        {spec.overdue.length > 0 && (
          <div className="w-[72px] shrink-0 rounded-lg bg-red-500/10 px-1.5 py-1" data-testid="exec-visual-overdue">
            <p className="micro-label text-red-500">Overdue</p>
            <p className="text-[18px] font-extrabold text-red-500 leading-none">{spec.overdue.length}</p>
          </div>
        )}
        <div className="flex-1 min-w-0">
          <div className="relative h-4 text-[11px] text-muted-foreground" aria-hidden="true">
            {ticks.map((t) => (
              <span key={t} className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: pct(t) }}>{t === 0 ? "Today" : `${t}d`}</span>
            ))}
          </div>
          <div className="space-y-2 mt-1">
            {spec.lanes.map((lane) => (
              <div key={lane.label} data-testid={`exec-visual-lane-${lane.label}`}>
                <p className="text-[11px] font-semibold text-muted-foreground">{lane.label} · {lane.points.length}</p>
                <div className="relative h-5 rounded-full bg-muted/60">
                  {ticks.map((t) => <span key={t} className="absolute top-0 bottom-0 w-px bg-border" style={{ left: pct(t) }} aria-hidden="true" />)}
                  {lane.points.map((p) => (
                    <button key={p.key} type="button" title={`${p.title} — ${p.offset === 0 ? "today" : `in ${p.offset}d`}${p.sub ? ` · ${p.sub}` : ""}`}
                      onClick={() => p.href && onOpen?.(p.href)}
                      className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 h-3.5 w-3.5 rounded-full ring-2 ring-background"
                      style={{ left: pct(p.offset), background: `hsl(${accent})` }} aria-label={`${p.title}, ${p.offset === 0 ? "today" : `in ${p.offset} days`}`} />
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
      {/* The dots name nothing on a phone: the next few, in words. */}
      <ul className="mt-3 space-y-1">
        {[...spec.overdue, ...spec.lanes.flatMap((l) => l.points)].sort((a, b) => a.offset - b.offset).slice(0, 8).map((p) => (
          <li key={p.key}>
            <button type="button" disabled={!p.href || !onOpen} onClick={() => p.href && onOpen?.(p.href)}
              className="w-full flex items-baseline gap-2 text-left text-[12px] disabled:cursor-default">
              <span className={`w-16 shrink-0 tabular-nums font-semibold ${p.offset < 0 ? "text-red-500" : ""}`}>
                {p.offset < 0 ? `${-p.offset}d late` : p.offset === 0 ? "Today" : `in ${p.offset}d`}
              </span>
              <span className="truncate flex-1">{p.title}</span>
              {p.sub && <span className="shrink-0 text-muted-foreground">{p.sub}</span>}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ExecVisualSheet({ open, onClose, title, subtitle, icon, accent, specs, note, onSeeList, listLabel = "See the list" }: {
  open: boolean; onClose: () => void;
  title: string; subtitle?: string; icon: LucideIcon; accent: string;
  /** Built by the caller from lists that are LOADED; null while one is not. */
  specs: VisualSpec[] | null;
  /** A line under the charts ("3 tasks have no due date"). */
  note?: string;
  onSeeList?: () => void; listLabel?: string;
}) {
  const [, navigate] = useLocation();
  const go = (href: string) => { onClose(); navigate(href); };
  return (
    <BubbleModal open={open} onClose={onClose} title={title} subtitle={subtitle} icon={icon} accent={accent} width="lg"
      testId="exec-visual-sheet" footerLabel={onSeeList ? listLabel : undefined} onFooter={onSeeList}>
      <div className="space-y-5 pb-2">
        {specs == null
          ? <p className="text-[12px] text-muted-foreground" data-testid="exec-visual-loading">Loading…</p>
          : specs.map((s, i) => <VisualBlock key={i} spec={s} accent={accent} onOpen={go} />)}
        {note && <p className="text-[11px] text-muted-foreground" data-testid="exec-visual-note">{note}</p>}
      </div>
    </BubbleModal>
  );
}
