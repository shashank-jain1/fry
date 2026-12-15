import type { Session, SessionEvent } from "@fry/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchForNotifications } from "../src/notify.js";

function fakeSession() {
  let listener: ((e: SessionEvent) => void) | undefined;
  const session = {
    subscribe(fn: (e: SessionEvent) => void) {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
  } as unknown as Session;
  const emit = (e: Record<string, unknown>) => listener?.({ sessionId: "s", ...e } as unknown as SessionEvent);
  return { session, emit };
}

describe("notifications", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("notifies when a long turn finishes, with the first line of the reply", () => {
    const { session, emit } = fakeSession();
    const sent: [string, string][] = [];
    watchForNotifications(session, { minSeconds: 10 }, (t, b) => sent.push([t, b]));
    emit({ type: "user.message", text: "go" });
    vi.advanceTimersByTime(12_000);
    emit({ type: "assistant.message", parts: [{ type: "text", text: "\nAll tests pass now.\nDetails…" }] });
    emit({ type: "turn.idle" });
    expect(sent).toEqual([["Fry finished", "All tests pass now."]]);
  });

  it("stays quiet for short turns, and can skip approvals", () => {
    const { session, emit } = fakeSession();
    const sent: string[] = [];
    watchForNotifications(session, { minSeconds: 10, approvals: false }, (t) => sent.push(t));
    emit({ type: "user.message", text: "go" });
    vi.advanceTimersByTime(2_000);
    emit({ type: "permission.requested", request: { title: "Run npm test" } });
    emit({ type: "turn.idle" });
    expect(sent).toEqual([]);
  });

  it("notifies about waiting approvals by default", () => {
    const { session, emit } = fakeSession();
    const sent: [string, string][] = [];
    watchForNotifications(session, {}, (t, b) => sent.push([t, b]));
    emit({ type: "permission.requested", request: { title: "Edit src/app.ts" } });
    expect(sent).toEqual([["Fry needs approval", "Edit src/app.ts"]]);
  });
});
