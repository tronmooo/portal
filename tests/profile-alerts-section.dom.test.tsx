// @vitest-environment jsdom
/**
 * "Clear document alerts" on a person, pet or account page dismisses into the
 * SERVER's list (Rule 8: a dismissal has one store), never the browser-only
 * snooze it used until 2026-11-30 (cleared here, still ringing on the phone).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import React from "react";

const hook = vi.hoisted(() => ({
  alerts: [] as Array<{ id: string; cleared: boolean }>,
  isError: false,
  dismiss: vi.fn(), restore: vi.fn(),
}));
vi.mock("@/components/asset/AssetOverviewLayout", () => ({
  useRecordAlerts: () => ({
    alerts: hook.alerts, documents: [], documentsQuery: { isError: hook.isError },
    dismiss: { mutate: hook.dismiss, isPending: false }, restore: { mutate: hook.restore, isPending: false },
  }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

import { ProfileAlertsSection } from "../client/src/components/ProfileAlertsSection";

beforeEach(() => { cleanup(); hook.dismiss.mockReset(); hook.restore.mockReset(); hook.isError = false; localStorage.clear(); });

describe("ProfileAlertsSection", () => {
  it("clears the live alerts through the server list and writes nothing to the browser", () => {
    hook.alerts = [{ id: "a1", cleared: false }, { id: "a2", cleared: false }, { id: "a3", cleared: true }];
    render(<ProfileAlertsSection profileId="p1" profileType="person" onDelete={() => {}} />);
    fireEvent.click(screen.getByTestId("button-clear-document-alerts"));
    expect(hook.dismiss).toHaveBeenCalledTimes(1);
    expect(hook.dismiss.mock.calls[0][0]).toEqual(["a1", "a2"]);
    expect(localStorage.length).toBe(0);
  });

  it("restores what was cleared, from the same list", () => {
    hook.alerts = [{ id: "a3", cleared: true }];
    render(<ProfileAlertsSection profileId="p1" profileType="pet" onDelete={() => {}} />);
    expect((screen.getByTestId("button-clear-document-alerts") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("button-restore-document-alerts"));
    expect(hook.restore.mock.calls[0][0]).toEqual(["a3"]);
  });

  it("a failed document list is said, not shown as no alerts (Rule 7)", () => {
    hook.alerts = []; hook.isError = true;
    render(<ProfileAlertsSection profileId="p1" profileType="account" onDelete={() => {}} />);
    expect(screen.getByTestId("profile-alerts-section").textContent).toMatch(/Couldn't load/);
    expect(screen.queryByTestId("button-restore-document-alerts")).toBeNull();
  });

  it("never deletes by itself: the button only opens the page's confirmation", () => {
    hook.alerts = [];
    const onDelete = vi.fn();
    render(<ProfileAlertsSection profileId="p1" profileType="person" onDelete={onDelete} />);
    fireEvent.click(screen.getByTestId("button-delete-profile-info-tab"));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });
});
