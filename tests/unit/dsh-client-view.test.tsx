import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { apply } from "../../packages/dsh-investigation/src/client.jsx";
import { ResultSummary } from "../../packages/dsh-investigation/src/result.jsx";
import { selectedQuestion } from "../../packages/dsh-investigation/src/controls.jsx";

describe("DSH native dock", () => {
  it("reads only the user's selected text from the same conversation's message area", () => {
    const area = { dataset: { conversationSession: "chat-one" } };
    const textNode = {
      parentElement: {
        closest: (selector: string) =>
          selector.includes("composer") ? null : area,
      },
    };
    const stringify = vi.fn(() => " chosen question ");
    const selection = {
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: textNode,
      focusNode: textNode,
      toString: stringify,
    };
    vi.stubGlobal("window", { getSelection: () => selection });
    try {
      expect(selectedQuestion("chat-two")).toBe("");
      expect(stringify).not.toHaveBeenCalled();
      expect(selectedQuestion("chat-one")).toBe("chosen question");
      selection.focusNode = { parentElement: { closest: () => area } };
      expect(selectedQuestion("chat-one")).toBe("");
      expect(stringify).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("injects a session-bound panel without contacting a model or opening a session", () => {
    const register = vi.fn(),
      rpc = vi.fn();
    const ctx = {
      connection: { rpc: { call: rpc } },
      on: vi.fn(),
      effect: vi.fn(),
      slots: { inject: (name: string, cb: () => void) => cb(), register },
    };
    apply(ctx);
    const [slot, component] = register.mock.calls[0];
    expect(slot.name).toBe("conversation.input.dock");
    const first = slot.inject("chat-one"),
      second = slot.inject("chat-two");
    expect(first.investigationSession).toBe("chat-one");
    expect(second.investigationSession).toBe("chat-two");
    const html = renderToStaticMarkup(createElement(component, first));
    expect(html).toContain("调查助手");
    expect(rpc).not.toHaveBeenCalled();
  });
  it("revokes the disconnected handle without letting its delayed acknowledgement clear a new login", async () => {
    const register = vi.fn(),
      on = vi.fn(),
      effect = vi.fn();
    let acknowledge!: () => void;
    const rpc = vi.fn(async (_path, name, { args: { input } }) => {
      if (name.endsWith("/login"))
        return {
          ok: true,
          value: { handle: input.username, origin: "http://127.0.0.1:4330" },
        };
      if (name.endsWith("/request"))
        return { ok: true, value: { user: { id: input.handle } } };
      if (input.handle === "old")
        await new Promise<void>((resolve) => {
          acknowledge = resolve;
        });
      return { ok: true, value: {} };
    });
    apply({
      on,
      effect,
      connection: { rpc: { call: rpc } },
      slots: { register, inject: (_: string, fn: () => void) => fn() },
    });
    const client = register.mock.calls[0][0].inject("session").workbenchClient;
    await client.login("old", "fixture");
    on.mock.calls.find(([event]) => event === "connection/reset")![1]();
    expect(client.snapshot()).toBeNull();
    expect(rpc.mock.calls.at(-1)?.[2].args.input).toEqual({ handle: "old" });
    await client.login("new", "fixture");
    acknowledge();
    await Promise.resolve();
    expect(client.snapshot()?.identity.user.id).toBe("new");
    const cleanup = effect.mock.calls[0][0]();
    cleanup();
    expect(client.snapshot()).toBeNull();
    expect(rpc.mock.calls.at(-1)?.[2].args.input).toEqual({ handle: "new" });
  });
  it("shows only supported facts with material id, revision and exact lines, and a genuine evidence gap", () => {
    const ref = {
      materialId: "00000000-0000-4000-a000-000000000004",
      revision: 7,
      startLine: 2,
      endLine: 6,
      hash: "f".repeat(64),
    };
    const run = {
      scope: { revision: 3 },
      status: "partial",
      report: {
        facts: [
          { text: "uncited speculation", evidence: [] },
          { text: "fact supported", evidence: [{}, ref] },
        ],
        hypotheses: [{ text: "guess", evidence: [ref] }],
        missing: ["server log missing"],
      },
    };
    const html = renderToStaticMarkup(
      <ResultSummary
        run={run}
        recordUrl="http://127.0.0.1:4388/#investigation/p/i/r"
      />,
    );
    for (const value of [
      "fact supported",
      ref.materialId,
      "r7",
      "L2–L6",
      "server log missing",
      "scope=3&amp;fact=1&amp;ref=1",
    ])
      expect(html).toContain(value);
    expect(html).not.toContain("uncited speculation");
    expect(html).not.toContain("guess");
  });
});
