import { Switch, Route, Router, useLocation } from "wouter";
import { planVersionChecks, askDataVersion } from "@/lib/version-check-plan";
import { touchOwnsHorizontalDrag } from "@/lib/swipe-guard";
import { useAppHashLocation } from "@/lib/hash-location";
import "@/lib/leave-deleted"; // starts the route trail a delete returns along
import { parse as parseRoutePattern } from "regexparam";
import { seedDashboardCaches } from "@/lib/bootstrap-seed";
import { queryClient, apiRequest, BROWSER_TIMEZONE } from "./lib/queryClient";
import { getUserCurrentMonth } from "@shared/timezone";
import { pageTitleFor } from "@shared/domain/route-metadata";
import { getProfileFilter, needsDefaultScope } from "@/lib/profileFilter";
import { resolveDefaultScope } from "@/lib/scope-ready";
import { warmup } from "@/lib/warmup";
import { hashNavigate } from "./lib/hashNavigate";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/app-sidebar";
import { MobileBottomNav } from "@/components/mobile-nav";
import { ThemeProvider, useTheme } from "@/components/theme-provider";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { initErrorReporter } from "@/lib/errorReporter";

// Initialize error reporter immediately
initErrorReporter();
import { AuthProvider, useAuth, installAuthInterceptor } from "@/lib/auth";
import { PullToRefresh } from "@/components/PullToRefresh";
import { perfMark, perfMeasure } from "@/lib/perf-marks";
import { Button } from "@/components/ui/button";
import { Sun, Moon, Settings, Calendar, Lock, LogOut } from "lucide-react";
import { Loader2 } from "lucide-react";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  CommandSearch,
  CommandSearchProvider,
  CommandSearchTrigger,
} from "@/components/CommandSearch";
import { NotificationBell } from "@/components/NotificationBell";
import { HubShell } from "@/components/hub/HubShell";
import { HubChromeContext } from "@/components/hub/hub-context";
import { isHubRoute, isHubLocationForNav } from "@/components/hub/hub-routes";

import { OfflineIndicator } from "@/components/OfflineIndicator";
import { PendingWritesGuard } from "@/components/PendingWritesGuard";
import { InstallPrompt } from "@/components/InstallPrompt";
import { KeyboardShortcuts } from "@/components/KeyboardShortcuts";
import { Suspense, useEffect, useRef, useCallback, useState } from "react";
import { lazyWithRetry } from "@/lib/lazy-retry";
import { SectionErrorBoundary } from "@/components/ErrorBoundary";

// Keep lightweight pages as direct imports
import NotFound from "@/pages/not-found";

// Lazy load heavy pages
// PERF Phase 1.5 (2026-07-16): ChatPage was a static import — 3.7k lines of
// page code riding in the entry bundle for every user on every route. It now
// lazy-loads like every other page and is FIRST in the idle-time preload list
// (it's the "/" route), so signed-in users still get an instant chat tab.
const _chatImport = () => import("@/pages/chat");
const _dashImport = () => import("@/pages/dashboard");
const _trackImport = () => import("@/pages/trackers");
const _profDispatchImport = () => import("@/pages/profile-route-dispatch");
const _profInfoImport = () => import("@/pages/profile-info");
const _profListImport = () => import("@/pages/profiles-list");
const _docDImport  = () => import("@/pages/document-detail");
const _docRImport  = () => import("@/pages/document-review");
const _authImport  = () => import("@/pages/auth");
const _resetImport = () => import("@/pages/reset-password");
const _settImport  = () => import("@/pages/settings");
const _calImport   = () => import("@/pages/calendar-page");
const _artImport   = () => import("@/pages/artifacts");
const _finImport   = () => import("@/pages/finance");
const _wellImport  = () => import("@/pages/wellness");
const _habImport   = () => import("@/pages/habits");
const _jourImport  = () => import("@/pages/journal");
const _oblImport   = () => import("@/pages/obligations");
const _taskImport  = () => import("@/pages/tasks");
const _goalsImport = () => import("@/pages/goals");
const _privImport  = () => import("@/pages/privacy");
const _termsImport = () => import("@/pages/terms");
const _editImport  = () => import("@/pages/editor");
const _wsNotesImport = () => import("@/pages/workspace-notes");
const _wsJournalImport = () => import("@/pages/workspace-journal");
const _wsFillImport = () => import("@/pages/workspace-fill");
const _wsWordImport = () => import("@/pages/workspace-word");
const _wsModesImport = () => import("@/pages/workspace-modes");
const _wsModeImport = () => import("@/pages/workspace-mode");
const _insightsImport = () => import("@/pages/insights");
const _shareViewImport = () => import("@/pages/share-view");
const _oauthAuthorizeImport = () => import("@/pages/oauth-authorize");
const _integrationsImport = () => import("@/pages/integrations");
const _detailsImport = () => import("@/pages/details");

const ChatPage         = lazyWithRetry(_chatImport);
const DashboardPage    = lazyWithRetry(_dashImport);
const TrackersPage     = lazyWithRetry(_trackImport);
const ProfileRouteDispatch = lazyWithRetry(_profDispatchImport);
const ProfileInfoPage  = lazyWithRetry(_profInfoImport);
const ProfilesListPage = lazyWithRetry(_profListImport);
const DocumentDetailPage = lazyWithRetry(_docDImport);
const DocumentReviewPage = lazyWithRetry(_docRImport);
const AuthPage         = lazyWithRetry(_authImport);
const ResetPasswordPage = lazyWithRetry(_resetImport);
const SettingsPage     = lazyWithRetry(_settImport);
const CalendarPage     = lazyWithRetry(_calImport);
const ArtifactsPage    = lazyWithRetry(_artImport);
const FinancePage      = lazyWithRetry(_finImport);
const WellnessPage     = lazyWithRetry(_wellImport);
const HabitsPage       = lazyWithRetry(_habImport);
const JournalPage      = lazyWithRetry(_jourImport);
const ObligationsPage  = lazyWithRetry(_oblImport);
const TasksPage        = lazyWithRetry(_taskImport);
const GoalsPage        = lazyWithRetry(_goalsImport);
const PrivacyPage      = lazyWithRetry(_privImport);
const TermsPage        = lazyWithRetry(_termsImport);
const EditorPage       = lazyWithRetry(_editImport);
const NotesWorkspacePage = lazyWithRetry(_wsNotesImport);
const ModesWorkspacePage = lazyWithRetry(_wsModesImport);
const ModeWorkspacePage = lazyWithRetry(_wsModeImport);
const JournalWorkspacePage = lazyWithRetry(_wsJournalImport);
const FillWorkspacePage = lazyWithRetry(_wsFillImport);
const WordWorkspacePage = lazyWithRetry(_wsWordImport);
const InsightsPage     = lazyWithRetry(_insightsImport);
const ShareViewPage    = lazyWithRetry(_shareViewImport);
const OAuthAuthorizePage = lazyWithRetry(_oauthAuthorizeImport);
const IntegrationsPage = lazyWithRetry(_integrationsImport);
/** The Connect to Portol screen lives at a PATH (an OAuth client is sent to it), not a hash route. */
const OAUTH_AUTHORIZE_PATH = "/oauth/authorize";
const OAUTH_RETURN_KEY = "portol_oauth_return";
const onOAuthAuthorize = () => window.location.pathname === OAUTH_AUTHORIZE_PATH;
const onIntegrations = () => /^\/integrations\/?$/.test(window.location.pathname) || window.location.hash.startsWith("#/integrations");
const DetailsPage      = lazyWithRetry(_detailsImport);

// PERF-2 (2026-06-10): main-tab chunk preloads used to fire at module load,
// before auth — logged-out users downloaded megabytes of route chunks they
// never used. They now run from <RoutePreloader /> below, only once the user
// is authenticated, and during browser idle time.
const MAIN_TAB_IMPORTS = [
  _chatImport,
  _dashImport,
  _trackImport,
  _profInfoImport,
  _settImport,
  _calImport,
  _artImport,
  _finImport,
  _habImport,
  _jourImport,
  _oblImport,
  _taskImport,
];

// Install auth interceptor to add JWT to all API requests
installAuthInterceptor();

function PageLoader() {
  return (
    <div className="flex items-center justify-center h-full">
      <Loader2 className="w-6 h-6 animate-spin text-primary" />
    </div>
  );
}

function ThemeToggle() {
  const { resolvedMode, toggle } = useTheme();
  return (
    <Button variant="ghost" size="icon" onClick={toggle} className="h-8 w-8" aria-label={resolvedMode === "dark" ? "Switch to light mode" : "Switch to dark mode"} title={resolvedMode === "dark" ? "Switch to light mode" : "Switch to dark mode"} data-testid="button-theme-toggle">
      {resolvedMode === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
    </Button>
  );
}

function CalendarButton() {
  const [, navigate] = useLocation();
  return (
    <Button variant="ghost" size="icon" onClick={() => navigate("/calendar")} className="h-9 w-9" title="Calendar" aria-label="Open calendar" data-testid="button-calendar-header">
      <Calendar className="h-4 w-4" />
    </Button>
  );
}

function SettingsButton() {
  const [, navigate] = useLocation();
  return (
    <Button variant="ghost" size="icon" onClick={() => navigate("/settings")} className="h-9 w-9" title="Settings" aria-label="Open settings" data-testid="button-settings-header">
      <Settings className="h-4 w-4" />
    </Button>
  );
}

function ProfileButton() {
  const { user, signOut } = useAuth();
  const [, navigate] = useLocation();
  const initial = user?.email?.charAt(0).toUpperCase() || "?";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="h-9 w-9 rounded-full p-0.5" title="Account" aria-label="Account menu" data-testid="button-profile-avatar" style={{ background: 'linear-gradient(135deg, hsl(188 55% 50%), hsl(262 65% 62%))' }}>
          <div className="h-full w-full rounded-full bg-background flex items-center justify-center text-xs font-bold text-primary">
            {initial}
          </div>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <div className="px-2 py-1.5 text-xs text-muted-foreground truncate">{user?.email}</div>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => navigate("/settings")} data-testid="menu-settings">
          <Settings className="h-3.5 w-3.5 mr-2" /> Settings
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => navigate("/settings?changePassword=1")} data-testid="menu-change-password">
          <Lock className="h-3.5 w-3.5 mr-2" /> Change Password
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={signOut} className="text-red-500" data-testid="menu-signout">
          <LogOut className="h-3.5 w-3.5 mr-2" /> Sign Out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// Progressively preload main pages after first paint. Importing every chunk in
// one idle callback used to create a burst of downloads + parse work that could
// make buttons and filters feel stuck on slower phones. One chunk is now loaded
// per idle slice; persistent navigation also preloads the exact destination on
// hover/focus/pointer-down (lib/navigation-prefetch.ts).
function RoutePreloader() {
  const { user } = useAuth();
  const fired = useRef(false);
  useEffect(() => {
    if (!user || fired.current) return;
    fired.current = true;
    let cancelled = false;
    let index = 0;
    let idleHandle: number | null = null;
    let timerHandle: ReturnType<typeof setTimeout> | null = null;

    const schedule = () => {
      if (cancelled || index >= MAIN_TAB_IMPORTS.length) return;
      if (typeof window.requestIdleCallback === "function") {
        idleHandle = window.requestIdleCallback(runOne, { timeout: 5000 });
      } else {
        timerHandle = setTimeout(runOne, index === 0 ? 1500 : 250);
      }
    };
    const runOne = () => {
      if (cancelled || index >= MAIN_TAB_IMPORTS.length) return;
      const load = MAIN_TAB_IMPORTS[index++];
      // Wait for this chunk to finish before scheduling another idle slice.
      // This bounds concurrent downloads and main-thread module evaluation.
      void load()
        .catch(() => {/* best-effort; route lazy() retries on demand */})
        .finally(schedule);
    };

    // Idle preloading is for AFTER the first screen is up. While the scope is
    // still being settled the page is idle only because its own screen has not
    // been asked for yet (lib/scope-ready.ts): starting here put twenty chunks
    // of other tabs ahead of the one the user is waiting for.
    void resolveDefaultScope(user.id).then(() => { if (!cancelled) schedule(); });
    return () => {
      cancelled = true;
      if (idleHandle !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleHandle);
      }
      if (timerHandle !== null) clearTimeout(timerHandle);
    };
  }, [user]);
  return null;
}

// A-3 deep-link: key where the intended route is stashed while an
// unauthenticated user is parked on AuthPage, restored right after login.
const AUTH_RETURN_TO_KEY = "portol_auth_return_to";

function AuthGate({ children }: { children: React.ReactNode }) {
  const { user, loading, authRequired } = useAuth();
  const [, navigate] = useLocation();
  const restoredReturnTo = useRef(false);

  // Stash the intended route (hash-router path incl. query) while AuthPage is
  // shown, so login lands the user where they meant to go.
  useEffect(() => {
    if (loading || !authRequired || user) return;
    // useHashLocation: the route lives in the hash — "#/dashboard?x=1".
    const target = window.location.hash.replace(/^#/, "");
    if (!target || target === "/") return;
    // Never stash auth/public pages.
    if (/^\/(auth|reset-password|privacy|terms|share)(\/|\?|$)/.test(target)) return;
    try {
      sessionStorage.setItem(AUTH_RETURN_TO_KEY, target);
    } catch { /* storage unavailable — skip */ }
  }, [user, loading, authRequired]);

  // Once authenticated, navigate to the stashed route exactly once.
  useEffect(() => {
    if (!user || restoredReturnTo.current) return;
    restoredReturnTo.current = true;
    let target: string | null = null;
    try {
      target = sessionStorage.getItem(AUTH_RETURN_TO_KEY);
      sessionStorage.removeItem(AUTH_RETURN_TO_KEY);
    } catch { /* storage unavailable — skip */ }
    if (target && target !== "/" && !target.startsWith("/auth")) {
      navigate(target, { replace: true });
    }
  }, [user, navigate]);

  // Connect to Portol (/oauth/authorize): a sign-in that leaves the page
  // (Google) comes back to the app's root, so the request is kept for the
  // return — the address only, which holds no credential.
  useEffect(() => {
    if (loading) return;
    try {
      if (onOAuthAuthorize()) {
        if (!user && authRequired) sessionStorage.setItem(OAUTH_RETURN_KEY, window.location.pathname + window.location.search);
        else sessionStorage.removeItem(OAUTH_RETURN_KEY);
        return;
      }
      if (!user) return;
      const back = sessionStorage.getItem(OAUTH_RETURN_KEY);
      if (back) {
        sessionStorage.removeItem(OAUTH_RETURN_KEY);
        if (back.startsWith(`${OAUTH_AUTHORIZE_PATH}?`)) window.location.replace(back);
      }
    } catch { /* storage unavailable */ }
  }, [user, loading, authRequired]);

  // Allow public pages through without auth
  if (onIntegrations()) {
    return <Suspense fallback={<PageLoader />}><IntegrationsPage /></Suspense>;
  }
  if (window.location.hash.startsWith("#/reset-password")) {
    return <Suspense fallback={<PageLoader />}><ResetPasswordPage /></Suspense>;
  }
  if (window.location.hash.startsWith("#/privacy")) {
    return <Suspense fallback={<PageLoader />}><PrivacyPage /></Suspense>;
  }
  if (window.location.hash.startsWith("#/terms")) {
    return <Suspense fallback={<PageLoader />}><TermsPage /></Suspense>;
  }
  // Public share viewer — read-only, no sidebar/header chrome, no auth required.
  if (window.location.hash.startsWith("#/share/")) {
    return <Suspense fallback={<PageLoader />}><ShareViewPage /></Suspense>;
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-dvh bg-background">
        <div className="flex flex-col items-center gap-3">
          <Loader2 className="w-8 h-8 animate-spin text-primary" />
          <p className="text-sm text-muted-foreground">Loading Portol...</p>
        </div>
      </div>
    );
  }

  // If auth not required (SQLite mode), show app directly
  if (!authRequired) return onOAuthAuthorize() ? <Suspense fallback={<PageLoader />}><OAuthAuthorizePage /></Suspense> : <>{children}</>;

  // Auth required but not signed in — show login
  if (!user) return <Suspense fallback={<PageLoader />}><AuthPage /></Suspense>;

  // An outside app sent the person here to connect: the consent screen, not the app.
  if (onOAuthAuthorize()) return <Suspense fallback={<PageLoader />}><OAuthAuthorizePage /></Suspense>;

  // Authenticated — show app
  return <>{children}</>;
}

function SwipeNav() {
  const [location, navigate] = useLocation();
  const startX = useRef<number | null>(null);
  const startY = useRef<number | null>(null);
  const startTime = useRef<number>(0);
  const didMove = useRef(false);

  // Hub consolidation (2026-07): 4 tabs — any hub route (dashboard, linked,
  // trackers, profiles, finance, ...) counts as the /dashboard swipe slot.
  const TAB_ORDER = ['/', '/dashboard', '/calendar', '/artifacts'];

  const handleTouchStart = useCallback((e: TouchEvent) => {
    // A touch on a control, a slider or a row that scrolls sideways is that
    // thing's own drag, never a page swipe. Forget any earlier start too, or a
    // stale one would be finished by this touch's end.
    if (touchOwnsHorizontalDrag(e.target, e.currentTarget as Element | null)) { startX.current = null; return; }
    startX.current = e.touches[0].clientX;
    startY.current = e.touches[0].clientY;
    startTime.current = Date.now();
    didMove.current = false;
  }, []);

  const handleTouchMove = useCallback((e: TouchEvent) => {
    if (startX.current === null) return;
    const dx = e.touches[0].clientX - startX.current;
    const dy = e.touches[0].clientY - startY.current!;
    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) didMove.current = true;
  }, []);

  const handleTouchEnd = useCallback((e: TouchEvent) => {
    if (startX.current === null || !didMove.current) { startX.current = null; return; }
    const dx = e.changedTouches[0].clientX - startX.current;
    const dy = e.changedTouches[0].clientY - startY.current!;
    const elapsed = Date.now() - startTime.current;
    startX.current = null;
    startY.current = null;
    // Require: horizontal > 80px, clearly horizontal (3:1 ratio), completed in < 600ms
    if (Math.abs(dx) < 80 || Math.abs(dx) < Math.abs(dy) * 3 || elapsed > 600) return;
    const currentTab = isHubLocationForNav(location)
      ? '/dashboard'
      : TAB_ORDER.find(t => t === location || (t !== '/' && location.startsWith(t))) || '/';
    const idx = TAB_ORDER.indexOf(currentTab);
    if (dx < 0 && idx < TAB_ORDER.length - 1) navigate(TAB_ORDER[idx + 1]);
    if (dx > 0 && idx > 0) navigate(TAB_ORDER[idx - 1]);
  }, [location, navigate]);

  useEffect(() => {
    const main = document.getElementById('main-content');
    if (!main) return;
    main.addEventListener('touchstart', handleTouchStart, { passive: true });
    main.addEventListener('touchmove', handleTouchMove, { passive: true });
    main.addEventListener('touchend', handleTouchEnd, { passive: true });
    return () => {
      main.removeEventListener('touchstart', handleTouchStart);
      main.removeEventListener('touchmove', handleTouchMove);
      main.removeEventListener('touchend', handleTouchEnd);
    };
  }, [handleTouchStart, handleTouchMove, handleTouchEnd]);

  return null;
}

function ScrollToTop() {
  const [location] = useLocation();
  useEffect(() => {
    // Use requestAnimationFrame to avoid blocking the navigation render
    requestAnimationFrame(() => { window.scrollTo({ top: 0, behavior: "instant" }); });
  }, [location]);
  return null;
}

// Sets the browser tab title immediately on every route change, BEFORE the
// lazy-loaded page mounts and runs its own useEffect. This kills the QA bug
// where landing on /dashboard/habits briefly (or persistently) shows the
// previous page's title — e.g. "Page not found — Portol" — because the Suspense
// fallback paints first and the previous title hangs on. (QA BUG-001.)
function RouteTitle() {
  const [location] = useLocation();
  useEffect(() => {
    // ONE route metadata map (shared/domain/route-metadata): the title, the
    // navigation label and the canonical path for every section come from
    // the same table, so /linked?tab=assets is "Assets — Portol" and never
    // "Linked — Portol". A page may refine the title once its record loads
    // (a profile's name); it never invents a different string.
    document.title = pageTitleFor(location);
  }, [location]);
  return null;
}

// Keep the Vercel serverless function warm so there's never a cold-start delay.
// Ping every 90 seconds — Vercel keeps functions alive for ~5 min after last request.
function KeepAlive() {
  const { user } = useAuth();
  const { getAuthHeader } = useAuth();
  useEffect(() => {
    if (!user) return;
    const ping = () => {
      warmup(getAuthHeader());
    };
    ping(); // Immediate ping to pre-warm cache on mount (deduped — the boot-time
            // authed warmup from auth.tsx already covers the first ~15s, so this
            // mount ping collapses into it instead of stacking a 4th request).
    const id = setInterval(ping, 90_000); // Then every 90 seconds

    // ── Visibility recovery: when the user returns after ≥15s absence, re-warm
    // the (possibly cold-started) serverless function. Data refresh is NOT forced
    // here — React Query's refetchOnWindowFocus + staleTime already refetch stale
    // on-screen queries once on return, and queryClient's recoverWedgedQueries
    // handles genuinely stuck in-flight requests. The old forced invalidate of
    // stats/dashboard-enhanced stacked a second refetch wave on top of both,
    // which is the redundant load this collapses to a single strategy.
    let hiddenAt = 0;
    const onVisChange = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
      } else {
        const awayMs = Date.now() - hiddenAt;
        if (hiddenAt > 0 && awayMs >= 15_000) {
          ping(); // Re-warm Vercel cold-started function immediately
        }
        hiddenAt = 0;
      }
    };
    document.addEventListener('visibilitychange', onVisChange);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisChange);
    };
  }, [user]);
  return null;
}

// Another device (or the Auto Pay cron) may have written. The answer to this
// one tiny request carries the account's version map; lib/server-versions.ts
// turns "a counter rose that I did not raise" into re-reading just that
// domain. Asked on every in-app navigation (so a page opened from the menu is
// current within a moment), when the tab is returned to, and twice a minute
// while it is in view. A list is still trusted for three minutes when nothing
// has changed — this only shortens the wait when something has.
const VERSION_CHECK_MIN_GAP_MS = 3_000;
const VERSION_CHECK_EVERY_MS = 30_000;
function VersionWatch() {
  const { user } = useAuth();
  const lastAt = useRef(0);
  const pending = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const ask = useCallback(() => {
    lastAt.current = Date.now();
    void askDataVersion(apiRequest);
  }, []);
  // A navigation inside the gap is not dropped: it is asked as soon as the gap
  // is over (two taps in a row used to leave the second screen unchecked until
  // the half-minute timer — integrity run, 2026-11-27). And the server's own
  // view of the versions is a couple of seconds old at worst, so each
  // navigation is followed by one more look a moment later.
  // Every navigation keeps a follow-up a full gap after its first ask, even
  // when it came inside the gap (lib/version-check-plan.ts: that path used to
  // drop the follow-up, leaving a stale answer unchecked for 30 s).
  const check = useCallback(() => {
    if (!user || document.visibilityState === "hidden") return;
    for (const p of pending.current) clearTimeout(p);
    pending.current = planVersionChecks(Date.now() - lastAt.current, VERSION_CHECK_MIN_GAP_MS).map((delay) =>
      delay === 0 ? (ask(), undefined) : setTimeout(ask, delay)).filter((x): x is ReturnType<typeof setTimeout> => x !== undefined);
  }, [user, ask]);
  useEffect(() => {
    if (!user) return;
    const id = setInterval(check, VERSION_CHECK_EVERY_MS);
    const onVisible = () => { if (document.visibilityState === "visible") check(); };
    // The app routes by the hash: every in-app navigation is a hashchange.
    window.addEventListener("hashchange", check);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    // And once as the app starts: after a reload the screens paint from the
    // restored snapshot, much of it as fresh, so nothing else may ask for a
    // while. The answer is compared with the map that snapshot was read under
    // (lib/server-versions.ts restoreServerVersions), so a write another
    // device made while this tab was closed is read again at once.
    check();
    return () => {
      clearInterval(id);
      for (const p of pending.current) clearTimeout(p);
      pending.current = [];
      window.removeEventListener("hashchange", check);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [user, check]);
  return null;
}

// Prefetch shared data immediately after login.
//
// PERF (2026-05-31): rewritten. Was firing 9 unfiltered, parallel useQuery
// prefetches on every login (/api/trackers, /api/profiles, /api/events,
// /api/stats, /api/dashboard-enhanced, /api/habits, /api/goals,
// /api/expenses, /api/obligations). Each unfiltered call took ~6 s cold on
// the worst path and they all ran in parallel, saturating the serverless
// instance and producing a ~7 s skeleton on cold app open.
//
// New strategy: a single /api/dashboard-bootstrap call scoped to the user's
// saved profile filter. The bootstrap endpoint already aggregates
// stats + enhanced + profiles + incomes + budget summary in ~300 ms warm
// and ~600 ms cold (verified at portol.me, see perf wave 2026-05-31). The
// individual pages still own their own list fetches when mounted; we just
// stop the upfront 9-call broadside.
function DataPrefetch() {
  const { user } = useAuth();
  const prefetched = useRef(false);
  useEffect(() => {
    if (!user || prefetched.current) return;
    prefetched.current = true;
    // With no saved scope the default is settled first (lib/scope-ready.ts),
    // so this is the bootstrap for the scope the screen will actually show.
    void resolveDefaultScope(user.id).then(() => {
    const { mode, selectedIds: ids } = getProfileFilter();
    // The user's month (not UTC's): the budget hooks key on the browser-zone
    // month, so a UTC key seeded the wrong slot on the last evening of a month.
    const month = getUserCurrentMonth(BROWSER_TIMEZONE);
    const qs = (mode === 'selected' && ids.length > 0)
      ? `?profileIds=${ids.join(',')}&month=${month}`
      : `?month=${month}`;
    // Use prefetchQuery so the response also lands in the cache under the
    // bootstrap key the dashboard hook reads, AND so the side-effect inside
    // bootstrap's queryFn (setQueryData for stats/enhanced/profiles/incomes/
    // budgetSummary) runs once instead of being duplicated by the dashboard.
    perfMark('bootstrap-prefetch-start');
    queryClient.prefetchQuery({
      queryKey: ['/api/dashboard-bootstrap', mode, ...ids, month],
      queryFn: async () => {
        const startedAt = Date.now();
        const r = await apiRequest('GET', `/api/dashboard-bootstrap${qs}`);
        const b = await r.json();
        // One round trip seeds EVERY dashboard mount-time query key
        // (see lib/bootstrap-seed.ts) — the page paints without firing
        // its ~12 individual GETs.
        seedDashboardCaches(b, mode, ids, month, startedAt);
        perfMeasure('boot:bootstrap-landed', 'bootstrap-prefetch-start');
        return b ?? null;
      },
    }).catch(() => { /* best-effort */ });
    });

    // Do not automatically fetch the full "Everyone" scope when the user
    // saved a narrower scope. That bootstrap is the broadest server fan-out
    // and used to duplicate nearly all startup data during the first idle
    // window. Scope-prefetch warms it on actual filter intent instead.
  }, [user]);
  return null;
}

// Global safety net for a well-known Radix UI bug: when a Dialog/Popover/Menu
// is open it sets `pointer-events: none` on <body> to enforce modality. If that
// overlay unmounts WITHOUT running its close cleanup — most commonly because the
// app navigates to a new route while the dialog is still open (every Net Worth /
// Cash Flow popup row does `navigate(...)` mid-open) — the stuck style is never
// removed and the ENTIRE app becomes unclickable until a manual reload. This is
// exactly the "I pressed something and now none of the buttons work" symptom.
//
// This guard clears the stuck style after navigations and whenever <body>'s
// style changes, but ONLY when no Radix overlay is actually open, so it never
// breaks a legitimately-open modal.
function isAnyOverlayOpen(): boolean {
  return !!document.querySelector(
    '[data-radix-popper-content-wrapper],' +
    '[role="dialog"][data-state="open"],' +
    '[role="alertdialog"][data-state="open"],' +
    '[role="menu"][data-state="open"],' +
    '[data-state="open"][data-radix-menu-content],' +
    '[data-radix-dialog-overlay],' +
    '[data-radix-alert-dialog-overlay],' +
    '[vaul-overlay],[vaul-drawer][data-state="open"]'
  );
}
function clearStuckBodyPointerEvents() {
  try {
    const body = document.body;
    if (!body || body.style.pointerEvents !== "none") return;
    if (!isAnyOverlayOpen()) body.style.pointerEvents = "";
  } catch { /* ignore */ }
}
function PointerEventsGuard() {
  const [location] = useLocation();
  // After every route change, give the DOM a tick to unmount any open overlay,
  // then clear the stuck style if nothing modal remains.
  useEffect(() => {
    const raf = requestAnimationFrame(clearStuckBodyPointerEvents);
    const t = setTimeout(clearStuckBodyPointerEvents, 200);
    return () => { cancelAnimationFrame(raf); clearTimeout(t); };
  }, [location]);
  // Belt-and-suspenders: watch <body> directly for the stuck style, since some
  // dismissals (external nav, unmount races) don't change the wouter location.
  useEffect(() => {
    if (typeof MutationObserver === "undefined" || !document.body) return;
    let scheduled = false;
    const obs = new MutationObserver(() => {
      if (scheduled) return;
      scheduled = true;
      // Delay so we don't race Radix's own open-time setup (it sets the style
      // and mounts the overlay in the same frame).
      setTimeout(() => { scheduled = false; clearStuckBodyPointerEvents(); }, 150);
    });
    obs.observe(document.body, { attributes: true, attributeFilter: ["style"] });
    return () => obs.disconnect();
  }, []);
  return null;
}

// Hub consolidation (2026-07): the unified hub chrome (KPI strip + profile
// switcher + tab chips) mounts ONCE here — outside AppRouter's <Suspense> —
// so it persists across tab switches while lazy page chunks stream in. Pages
// under a hub route read HubChromeContext to hide their duplicate headers.
/** False only while a signed-in user has no scope yet (lib/scope-ready.ts):
 *  the screens wait for it so they load their data once, not twice. */
function useScopeReady(): boolean {
  const { user } = useAuth();
  const uid = user?.id || "";
  const [readyFor, setReadyFor] = useState<string>(() => (uid && !needsDefaultScope(uid) ? uid : ""));
  useEffect(() => {
    if (!uid || readyFor === uid) return;
    let live = true;
    // The wait is for data, not for code: fetch the landing screen's chunk
    // meanwhile, so it is ready to mount the moment the scope is.
    const at = window.location.hash.replace(/^#/, "").split("?")[0];
    if (at === "" || at === "/" || at.startsWith("/dashboard")) void _dashImport().catch(() => undefined);
    void resolveDefaultScope(uid).then(() => { if (live) setReadyFor(uid); });
    return () => { live = false; };
  }, [uid, readyFor]);
  return !!uid && readyFor === uid;
}

function HubArea() {
  const [location] = useLocation();
  const isHub = isHubRoute(location);
  const scopeReady = useScopeReady();
  if (!scopeReady) return <div className="flex-1 min-h-0" data-testid="scope-resolving"><PageLoader /></div>;
  return (
    <>
      {isHub && <HubShell />}
      <div className="flex-1 min-h-0">
        <HubChromeContext.Provider value={isHub}>
          <AppRouter />
        </HubChromeContext.Provider>
      </div>
    </>
  );
}

// wouter has no <Redirect> in this setup — a mount-time replace keeps the bare
// root out of history so Back from the dashboard leaves the app instead of
// bouncing through "/".
function RootRedirect() {
  const [, navigate] = useLocation();
  useEffect(() => { navigate("/dashboard", { replace: true }); }, []);
  return <PageLoader />;
}

function AppRouter() {
  return (
    <SectionErrorBoundary name="app">
    <Suspense fallback={<PageLoader />}>
      <Switch>
        {/* Chat lives at /chat so it is bookmarkable and deep-linkable; the
            bare root redirects to the dashboard, which is the home surface. */}
        <Route path="/chat" component={ChatPage} />
        <Route path="/" component={RootRedirect} />
        <Route path="/dashboard" component={DashboardPage} />
        {/* The dashboard's focus modes are addressable, so a link to the
            Executive tab lands on it instead of "Page not found". */}
        <Route path="/dashboard/executive" component={DashboardPage} />
        <Route path="/dashboard/daily" component={DashboardPage} />
        <Route path="/trackers" component={TrackersPage} />
        <Route path="/linked" component={TrackersPage} />
        <Route path="/liabilities" component={TrackersPage} />
        {/* Info tab. No id → the combined "everyone" Info view (replaces the
            retired profiles grid). */}
        <Route path="/profiles" component={ProfileInfoPage} />
        {/* Profiles index. MUST precede /profiles/:id — "list" is a literal
            segment, not an id. */}
        <Route path="/profiles/list" component={ProfilesListPage} />
        {/* Single-profile Info — MUST precede /profiles/:id so the more
            specific pattern wins under the query-tolerant matcher. */}
        <Route path="/profiles/:id/info" component={ProfileInfoPage} />
        {/* Tab deep-links: /profiles/:id/overview|finance|trackers|documents|
            productivity|history. The dispatcher hands them to the detail page
            with that tab preselected. */}
        <Route path="/profiles/:id/:tab" component={ProfileRouteDispatch} />
        {/* Dispatcher: people redirect to their dashboard + Info; every other
            profile type still renders the per-type detail page. */}
        <Route path="/profiles/:id" component={ProfileRouteDispatch} />
        {/* Review must precede /documents/:id — this matcher takes the first
            pattern that fits, and the less specific one fits both. */}
        <Route path="/documents/:id/review" component={DocumentReviewPage} />
        <Route path="/documents/:id" component={DocumentDetailPage} />
        <Route path="/calendar" component={CalendarPage} />
        <Route path="/settings" component={SettingsPage} />
        <Route path="/reset-password" component={ResetPasswordPage} />
        <Route path="/privacy" component={PrivacyPage} />
        <Route path="/terms" component={TermsPage} />
        <Route path="/artifacts" component={ArtifactsPage} />
        <Route path="/dashboard/documents" component={ArtifactsPage} />
        {/* Legacy alias: QuickCreateFab + trackers page navigate to /dashboard/artifacts. */}
        <Route path="/dashboard/artifacts" component={ArtifactsPage} />
        {/* Legacy singular alias: anywhere /profile/:id was bookmarked, route it
            through the dispatcher (normalizes to /profiles/:id) so we never 404. */}
        <Route path="/profile/:id" component={ProfileRouteDispatch} />
        {/* Full-screen AI workspaces, opened from the chat box. */}
        <Route path="/workspace/notes" component={NotesWorkspacePage} />
        <Route path="/workspace/journal" component={JournalWorkspacePage} />
        <Route path="/workspace/fill" component={FillWorkspacePage} />
        <Route path="/workspace/word" component={WordWorkspacePage} />
        {/* Custom AI Modes: the list and builder, and each mode as its own app. */}
        <Route path="/workspace/modes" component={ModesWorkspacePage} />
        <Route path="/workspace/mode/:id" component={ModeWorkspacePage} />
        <Route path="/editor/new/:type" component={EditorPage} />
        <Route path="/editor/:id" component={EditorPage} />
        <Route path="/insights" component={InsightsPage} />
        {/* Record details: user-defined characteristics on any record — report, catalog, flags. */}
        <Route path="/details" component={DetailsPage} />
        <Route path="/share/:token" component={ShareViewPage} />
        <Route path="/dashboard/finance" component={FinancePage} />
        <Route path="/dashboard/habits" component={HabitsPage} />
        <Route path="/dashboard/journal" component={JournalPage} />
        <Route path="/dashboard/obligations" component={ObligationsPage} />
        <Route path="/dashboard/tasks" component={TasksPage} />
        {/* Top-level aliases so the AI assistant's confirmation phrases
            ("added to Tasks page", "saved to Finance page") and any external
            deeplinks resolve instead of 404'ing. Each aliases the canonical
            /dashboard/* route above. */}
        <Route path="/tasks" component={TasksPage} />
        <Route path="/goals" component={GoalsPage} />
        <Route path="/dashboard/goals" component={GoalsPage} />
        <Route path="/finance" component={FinancePage} />
        <Route path="/obligations" component={ObligationsPage} />
        <Route path="/journal" component={JournalPage} />
        <Route path="/habits" component={HabitsPage} />
        <Route path="/bills" component={ObligationsPage} />
        {/* Wellness tab (Health→Wellness redesign): a health command center that
            reads the same tracker/habit/stats data as everything else. The deep
            tracker grid still lives under /trackers. /health + /dashboard/health
            stay as aliases so old links land on the new overview. */}
        <Route path="/wellness" component={WellnessPage} />
        <Route path="/dashboard/health" component={WellnessPage} />
        <Route path="/health" component={WellnessPage} />
        <Route component={NotFound} />
      </Switch>
    </Suspense>
    </SectionErrorBoundary>
  );
}

const sidebarStyle = {
  "--sidebar-width": "14rem",
  "--sidebar-width-icon": "3rem",
};

// ── Query-tolerant route matching (BUG 2026-07-08: hub tabs 404) ─────────────
// With useHashLocation the query string lives INSIDE the hash, so wouter's
// location is e.g. "/linked?tab=assets". The default regexparam patterns are
// anchored ("^\/linked\/?$") and therefore DON'T match once a query is
// present — every query-carrying link (hub Assets/Documents chips,
// /tasks?new=1, /finance?new=expense, /dashboard/journal?new=1) fell through
// the Switch to the "Page not found" route, and "/profiles/:id?x=1" captured
// the query INTO the id param. This parser keeps regexparam's semantics but
// lets an optional "?..." suffix ride along, and stops param captures at "?".
// Verified: "/linked" matches "/linked?tab=assets"; "/profiles/:id" on
// "/profiles/abc?x=1" captures "abc"; "/linkedextra" still does NOT match.
function queryTolerantParser(route: string, loose?: boolean) {
  const { pattern, keys } = parseRoutePattern(route, loose);
  let src = pattern.source;
  if (src.endsWith("\\/?$")) src = src.slice(0, -4) + "\\/?(?:\\?.*)?$";
  src = src.replace("(?=$|\\/)", "(?=$|\\/|\\?)"); // loose (nested) form
  return { pattern: new RegExp(src, pattern.flags), keys };
}

// Detect new deploys and force reload — prevents stale UI after deployments
// Version check REMOVED — was causing 30-second freeze on iOS.
// BUILD_VERSION changed on every Vercel cold start, triggering window.location.reload()
// in a loop that iOS Safari couldn't handle, freezing all tabs.

function App() {
  return (
    <ThemeProvider>
      <a href="#main-content" className="sr-only focus:not-sr-only focus:absolute focus:z-[100] focus:top-2 focus:left-2 focus:bg-primary focus:text-primary-foreground focus:px-4 focus:py-2 focus:rounded">
        Skip to content
      </a>
      {/* Screen reader announcements for dynamic content */}
      <div aria-live="polite" aria-atomic="true" className="sr-only" id="sr-announcements" />
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
        <TooltipProvider>
          <ErrorBoundary>
          <Router hook={useAppHashLocation} parser={queryTolerantParser}>
            <ScrollToTop />
            <PointerEventsGuard />
            <RouteTitle />
            <KeepAlive />
            <VersionWatch />
            <DataPrefetch />
            <RoutePreloader />
            <SwipeNav />
            <PullToRefresh />
            <AuthGate>
            <CommandSearchProvider>
              <KeyboardShortcuts />
              <SidebarProvider style={sidebarStyle as React.CSSProperties}>
                {/* h-dvh (dynamic viewport) instead of h-screen so iOS Safari's URL bar
                    doesn't push content off-screen. Falls back to 100vh on browsers
                    that don't support dvh. */}
                <div className="flex h-dvh w-full max-w-[90rem] mx-auto overflow-x-hidden" data-app-shell>
                  {/* Sidebar hidden on mobile */}
                  <div className="hidden md:block">
                    <AppSidebar />
                  </div>
                  <div className="flex flex-col flex-1 min-w-0">
                    {/* SAFE AREA (2026-11-23): installed to the iOS home screen the page
                        draws under the status bar (viewport-fit=cover +
                        black-translucent), and iOS keeps every tap in that strip.
                        Without this padding the bell, theme and account buttons sat
                        under the clock and battery and did nothing when tapped.
                        Guard: tests/dashboard-header-and-menu.test.ts. */}
                    <header className="flex items-center justify-between px-3 py-2.5 border-b border-border/50 shrink-0" data-testid="app-header" style={{ paddingTop: 'calc(0.625rem + env(safe-area-inset-top, 0px))', background: 'linear-gradient(180deg, hsl(var(--background) / 0.55) 0%, hsl(var(--background) / 0.35) 100%)', backdropFilter: 'blur(20px)', WebkitBackdropFilter: 'blur(20px)' }}>
                      <div className="hidden md:block">
                        <SidebarTrigger data-testid="button-sidebar-toggle" />
                      </div>
                      <div className="md:hidden flex items-center gap-2">
                        <img src="/portol-logo-clean.png" alt="" aria-hidden="true" className="w-12 h-12 object-contain" style={{ filter: 'drop-shadow(0 0 6px rgba(0,200,220,0.45))' }} />
                        <span className="text-base font-bold tracking-tight text-foreground">Portol</span>
                      </div>
                      {/* Search trigger — centre-right in header */}
                      <div className="flex items-center gap-1 sm:gap-2 flex-1 justify-end mr-1">
                        <CommandSearchTrigger />
                        <NotificationBell />
                        {/* Top-right dark/light toggle — always visible on every screen size. */}
                        <ThemeToggle />
                        {/* Calendar + Settings are in the sidebar on desktop — removed redundant header icons (fix #28) */}
                        <ProfileButton />
                      </div>
                    </header>
                    <main id="main-content" className="flex-1 min-w-0 overflow-hidden pb-[var(--mobile-nav-height)] md:pb-0 flex flex-col">
                      <HubArea />
                    </main>
                  </div>
                </div>
                <MobileBottomNav />
              </SidebarProvider>
              {/* Global command palette — renders its own Dialog portal */}
              <CommandSearch />
            </CommandSearchProvider>
            </AuthGate>
          </Router>
          </ErrorBoundary>
          <Toaster />
          <OfflineIndicator />
          <PendingWritesGuard />
          <InstallPrompt />
        </TooltipProvider>
        </AuthProvider>
      </QueryClientProvider>
    </ThemeProvider>
  );
}

export default App;
