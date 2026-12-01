// @vitest-environment jsdom
// The page an e-mailed reset link opens (#/reset-password). It had no test of
// any kind.
//
// What must hold: a password the form can see is wrong (the two boxes differ,
// under eight characters, no token in the link) is refused WITHOUT a request;
// a good one is sent once, to POST /api/auth/reset-password, with the token
// from the link; and a request that fails says so and never shows "reset".
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { Router } from "wouter";
import { useHashLocation } from "wouter/use-hash-location";

import ResetPasswordPage from "../client/src/pages/reset-password";

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

type Sent = { method: string; path: string; body: any };
let sent: Sent[] = [];
let answer: () => Response | Promise<Response>;

/** The link Supabase e-mails lands here: the route, then the session in a second fragment. */
const LINK_WITH_TOKEN = "#/reset-password#access_token=reset-token-from-email&type=recovery";

function open(hash: string) {
  window.location.hash = hash;
  render(<Router hook={useHashLocation}><ResetPasswordPage /></Router>);
}
function fill(password: string, confirm: string) {
  fireEvent.change(screen.getByTestId("input-new-password"), { target: { value: password } });
  fireEvent.change(screen.getByTestId("input-confirm-new-password"), { target: { value: confirm } });
}
/** Submits the form itself: jsdom's submit skips the browser's own required/minLength check, so the page's is what runs. */
const submit = () => fireEvent.submit(screen.getByTestId("button-reset-password").closest("form")!);
const resetRequests = () => sent.filter((s) => s.path === "/api/auth/reset-password");

beforeEach(() => {
  sent = [];
  answer = () => json({ success: true, message: "Password has been reset successfully" });
  vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "").split("?")[0];
    sent.push({ method: String(init?.method || "GET").toUpperCase(), path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return path === "/api/auth/reset-password" ? answer() : json({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); window.location.hash = ""; });

describe("a password the form can see is wrong is refused without a request", () => {
  it("the two boxes differ", async () => {
    open(LINK_WITH_TOKEN);
    fill("correct-horse-1", "correct-horse-2");
    submit();
    expect((await screen.findByTestId("text-reset-error")).textContent).toContain("Passwords don't match");
    expect(resetRequests()).toEqual([]);
    expect(screen.queryByText("Your password has been reset")).toBeNull();
  });

  it("under eight characters", async () => {
    open(LINK_WITH_TOKEN);
    fill("short1!", "short1!");
    submit();
    expect((await screen.findByTestId("text-reset-error")).textContent).toContain("at least 8 characters");
    expect(resetRequests()).toEqual([]);
  });

  it("the box says the length the page enforces", () => {
    open(LINK_WITH_TOKEN);
    const box = screen.getByTestId("input-new-password") as HTMLInputElement;
    expect(box.minLength).toBe(8);
    expect(box.placeholder).toBe("At least 8 characters");
  });

  it("a link with no token: nothing is sent, and the page says to ask for a new link", async () => {
    open("#/reset-password");
    fill("correct-horse-1", "correct-horse-1");
    submit();
    expect((await screen.findByTestId("text-reset-error")).textContent).toContain("Invalid reset link");
    expect(resetRequests()).toEqual([]);
  });

  it("nothing is sent by opening the page or typing", () => {
    open(LINK_WITH_TOKEN);
    fill("correct-horse-1", "correct-horse-1");
    expect(sent.filter((s) => s.method !== "GET")).toEqual([]);
  });
});

describe("a good password is sent once, to the reset endpoint, with the link's token", () => {
  it("posts the token and the password, then says it is reset", async () => {
    open(LINK_WITH_TOKEN);
    fill("correct-horse-1", "correct-horse-1");
    submit();
    await screen.findByText("Your password has been reset");
    expect(resetRequests()).toEqual([
      { method: "POST", path: "/api/auth/reset-password", body: { access_token: "reset-token-from-email", password: "correct-horse-1" } },
    ]);
    expect(screen.queryByTestId("text-reset-error")).toBeNull();
    // The form is gone: the password cannot be submitted a second time.
    expect(screen.queryByTestId("button-reset-password")).toBeNull();
  });

  it("reads the token when the link carries it as a query instead", async () => {
    open("#/reset-password?access_token=query-token&type=recovery");
    fill("correct-horse-1", "correct-horse-1");
    submit();
    await screen.findByText("Your password has been reset");
    expect(resetRequests().map((r) => r.body.access_token)).toEqual(["query-token"]);
  });

  it("cannot be sent twice while the first is on its way", async () => {
    let release: (r: Response) => void = () => {};
    answer = () => new Promise<Response>((resolve) => { release = resolve; });
    open(LINK_WITH_TOKEN);
    fill("correct-horse-1", "correct-horse-1");
    submit();
    await waitFor(() => expect(resetRequests()).toHaveLength(1));
    expect((screen.getByTestId("button-reset-password") as HTMLButtonElement).disabled).toBe(true);
    release(json({ success: true }));
    await screen.findByText("Your password has been reset");
    expect(resetRequests()).toHaveLength(1);
  });

  it("goes back to sign-in a moment after the reset", async () => {
    open(LINK_WITH_TOKEN);
    fill("correct-horse-1", "correct-horse-1");
    submit();
    await screen.findByText("Your password has been reset");
    expect(window.location.hash).toContain("/reset-password");
    await waitFor(() => expect(window.location.hash).toBe("#/"), { timeout: 5000 });
  });
});

describe("a request that fails says so and never claims the password was reset", () => {
  const failed = async () => {
    const box = await screen.findByTestId("text-reset-error");
    expect(box.textContent).toContain("Failed to reset password");
    expect(screen.queryByText("Your password has been reset")).toBeNull();
    // Still the form, with what was typed, ready for another try.
    expect((screen.getByTestId("input-new-password") as HTMLInputElement).value).toBe("correct-horse-1");
    expect((screen.getByTestId("button-reset-password") as HTMLButtonElement).disabled).toBe(false);
  };

  it("the server refuses the link (expired or already used)", async () => {
    answer = () => json({ error: "Invalid or expired reset token" }, 400);
    open(LINK_WITH_TOKEN);
    fill("correct-horse-1", "correct-horse-1");
    submit();
    await failed();
    expect(resetRequests()).toHaveLength(1);
  });

  it("the server is down", async () => {
    answer = () => json({ error: "Internal Server Error" }, 500);
    open(LINK_WITH_TOKEN);
    fill("correct-horse-1", "correct-horse-1");
    submit();
    await failed();
  });

  it("the connection is lost", async () => {
    answer = () => { throw new TypeError("Failed to fetch"); };
    open(LINK_WITH_TOKEN);
    fill("correct-horse-1", "correct-horse-1");
    submit();
    await failed();
  });

  it("an answer that carries an error is shown as that error, not as a success", async () => {
    answer = () => json({ error: "Password must be at least 8 characters" });
    open(LINK_WITH_TOKEN);
    fill("correct-horse-1", "correct-horse-1");
    submit();
    expect((await screen.findByTestId("text-reset-error")).textContent).toContain("Password must be at least 8 characters");
    expect(screen.queryByText("Your password has been reset")).toBeNull();
  });

  it("a second try after a failure sends again and can succeed; the error is cleared", async () => {
    answer = () => json({ error: "Service unavailable" }, 503);
    open(LINK_WITH_TOKEN);
    fill("correct-horse-1", "correct-horse-1");
    submit();
    await failed();
    answer = () => json({ success: true });
    submit();
    await screen.findByText("Your password has been reset");
    expect(resetRequests()).toHaveLength(2);
    expect(screen.queryByTestId("text-reset-error")).toBeNull();
  });
});
