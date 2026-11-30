// @vitest-environment jsdom
// The Settings control for deleting the account (2026-11-29): two taps open it
// (Rule 8); Delete stays disabled until the exact words are typed; a refusal
// is shown and nothing else happens; success clears every cache and signs out.
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";

const signOut = vi.fn();
vi.mock("../client/src/lib/auth", () => ({ useAuth: () => ({ signOut, getAuthHeader: () => ({}), user: { id: "u1" } }) }));

import { DeleteAccountSection } from "../client/src/components/settings/DeleteAccountSection";
import { queryClient } from "../client/src/lib/queryClient";

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); signOut.mockReset(); });

function open() {
  render(<QueryClientProvider client={queryClient}><DeleteAccountSection /></QueryClientProvider>);
  const btn = screen.getByTestId("button-delete-account");
  fireEvent.click(btn);
  expect(screen.queryByTestId("dialog-delete-account")).toBeNull(); // one tap only arms it
  fireEvent.click(btn);
}

describe("Delete account", () => {
  it("opens on the second tap, and Delete waits for the exact words", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ deleted: true })));
    open();
    expect(await screen.findByTestId("dialog-delete-account")).toBeTruthy();
    const go = screen.getByTestId("button-confirm-delete-account") as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("input-delete-account-confirm"), { target: { value: "delete my account" } });
    expect(go.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("input-delete-account-confirm"), { target: { value: "DELETE MY ACCOUNT" } });
    expect(go.disabled).toBe(false);
  });

  it("a wrong password is shown, and nobody is signed out", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "That password is not correct" }, 401)));
    open();
    fireEvent.change(await screen.findByTestId("input-delete-account-password"), { target: { value: "nope" } });
    fireEvent.change(screen.getByTestId("input-delete-account-confirm"), { target: { value: "DELETE MY ACCOUNT" } });
    fireEvent.click(screen.getByTestId("button-confirm-delete-account"));
    expect((await screen.findByTestId("delete-account-error")).textContent).toMatch(/password is not correct/i);
    expect(signOut).not.toHaveBeenCalled();
  });

  it("success clears the caches and signs out", async () => {
    const fetchMock = vi.fn(async () => json({ deleted: true }));
    vi.stubGlobal("fetch", fetchMock);
    queryClient.setQueryData(["/api/tasks"], [{ id: "t" }]);
    open();
    fireEvent.change(await screen.findByTestId("input-delete-account-password"), { target: { value: "right" } });
    fireEvent.change(screen.getByTestId("input-delete-account-confirm"), { target: { value: "DELETE MY ACCOUNT" } });
    fireEvent.click(screen.getByTestId("button-confirm-delete-account"));
    await waitFor(() => expect(signOut).toHaveBeenCalled());
    expect(queryClient.getQueryData(["/api/tasks"])).toBeUndefined();
    const [, init] = fetchMock.mock.calls[0] as any;
    expect(JSON.parse(init.body)).toEqual({ confirmation: "DELETE MY ACCOUNT", password: "right" });
  });
});
