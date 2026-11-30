// The full-screen frame of the AI Modes screens (W1): on <body>, the app
// behind it covered and inert, the header (icon, title, X at the upper
// right — W11) outside the scroll, the frame following the visual viewport so
// the keyboard never hides the input.
//
// With a `look` (a mode's icon, colors and theme) the header is the mode's
// HERO: its scene, the strip of modes to hop between, its glowing icon, name
// and line, the X still at the upper right. Everything inside takes the
// mode's colors (`modeLookVars`). While the keyboard is up the hero folds to
// one row, so the writing keeps the screen.
import { useState, type ReactNode } from "react";
import {
  UnsavedLeaveBar, WorkspaceCloseButton, type WorkspaceCloseResult, WorkspaceKeyboardProvider, WorkspacePortal, leaveWorkspace, useFullScreenWorkspace, useKeyboardOpen, useVisualViewportBox, viewportBoxStyle,
} from "@/components/workspace/WorkspaceShell";

import type { AiMode } from "@shared/ai-modes";
import { ModeGlyph, modeLookVars } from "./ModeIcon";
import { ModeScene } from "./ModeScene";

export type ModeLook = Pick<AiMode, "icon" | "color" | "theme">;

export function ModeFrame({ icon, title, sub, actions, tabs, children, testId, onClose = leaveWorkspace, look, strip }: {
  icon?: ReactNode; title: ReactNode; sub?: ReactNode; actions?: ReactNode; tabs?: ReactNode; children: ReactNode; testId: string;
  /** The mode whose look this screen wears. */
  look?: ModeLook;
  /** With a look: the row of chips above the name (other modes, the way back). */
  strip?: ReactNode;
  /** The X: save what is pending, then leave. Answering false keeps the screen open with a warning (W2). */
  onClose?: () => WorkspaceCloseResult | Promise<WorkspaceCloseResult>;
}) {
  useFullScreenWorkspace();
  const [warn, setWarn] = useState(false);
  const box = useVisualViewportBox();
  const keyboardOpen = useKeyboardOpen(box);
  return (
    <WorkspacePortal>
      <WorkspaceKeyboardProvider value={keyboardOpen}>
        <section className={`workspace-surface fixed inset-0 z-40 flex flex-col bg-background overflow-hidden ${look ? "mode-themed" : ""}`} style={{ ...viewportBoxStyle(box), ...(look ? modeLookVars(look) : {}) }} data-testid={testId}
          data-keyboard={keyboardOpen ? "1" : undefined}>
          {look ? (
            <header className="mode-hero shrink-0 min-w-0" style={{ paddingTop: "env(safe-area-inset-top, 0px)" }} data-testid="workspace-header" data-scene={look.theme.scene}>
              <ModeScene color={look.color} theme={look.theme} />
              {keyboardOpen ? (
                <div className="flex items-center gap-2 px-2 min-w-0" style={{ minHeight: 48 }}>
                  <ModeGlyph icon={look.icon} color={look.color} theme={look.theme} size="sm" />
                  <div className="flex-1 min-w-0 text-sm font-bold truncate mode-hero-title">{title}</div>
                  <WorkspaceCloseButton onClose={onClose} onSaveFailed={() => setWarn(true)} className="mode-hero-x" />
                </div>
              ) : (
                <>
                  <div className="flex items-center gap-2 pl-2 pr-1.5 pt-1.5 min-w-0">
                    <div className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto [scrollbar-width:none] py-1" data-swipe-ignore data-testid="mode-strip">{strip}</div>
                    {actions}
                    <WorkspaceCloseButton onClose={onClose} onSaveFailed={() => setWarn(true)} className="mode-hero-x" />
                  </div>
                  <div className="flex items-center gap-3.5 px-4 pt-2 pb-4 min-w-0">
                    <ModeGlyph icon={look.icon} color={look.color} theme={look.theme} size="xl" />
                    <div className="flex-1 min-w-0">
                      <h1 className="text-xl sm:text-2xl font-extrabold leading-tight truncate mode-hero-title" data-testid="mode-hero-name">{title}</h1>
                      {sub && <p className="text-[13px] leading-snug mt-0.5 line-clamp-2 text-white/90 mode-hero-title max-w-[34rem]">{sub}</p>}
                    </div>
                  </div>
                </>
              )}
            </header>
          ) : (
          <header className="flex items-center gap-2 px-2 border-b border-border bg-card shrink-0 min-w-0" style={{ minHeight: 52, paddingTop: "env(safe-area-inset-top, 0px)" }} data-testid="workspace-header">
            {icon}
            <div className="flex-1 min-w-0 leading-tight">
              <div className="text-sm font-bold truncate">{title}</div>
              {sub && <div className="text-[11px] text-muted-foreground truncate">{sub}</div>}
            </div>
            {actions}
            <WorkspaceCloseButton onClose={onClose} onSaveFailed={() => setWarn(true)} />
          </header>
          )}
          {warn && <UnsavedLeaveBar onStay={() => setWarn(false)} onLeave={() => { setWarn(false); leaveWorkspace(); }} />}
          {tabs}
          <div className="flex-1 min-h-0 min-w-0 flex flex-col">{children}</div>
        </section>
      </WorkspaceKeyboardProvider>
    </WorkspacePortal>
  );
}
