// kRouter-own — fusion combos returned only the judge's answer, so when output
// was inconsistent there was no way to tell which panel member failed, timed
// out, came back empty, or what each one said. Every fusion response now
// carries an explicit per-model record (`fusion` field / SSE chunk / header).
import { describe, expect, it } from "vitest";
import { handleFusionChat } from "../../open-sse/services/combo.js";

const quietLog = { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} };
const body = { messages: [{ role: "user", content: "hi" }] };

const okJson = (text) => new Response(
  JSON.stringify({ id: "x", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text } }] }),
  { status: 200, headers: { "Content-Type": "application/json" } },
);
const errJson = (status, message) => new Response(
  JSON.stringify({ error: { message } }),
  { status, headers: { "Content-Type": "application/json" } },
);
const sse = (parts) => new Response(
  new ReadableStream({
    start(c) { const e = new TextEncoder(); for (const p of parts) c.enqueue(e.encode(p)); c.close(); },
  }),
  { status: 200, headers: { "Content-Type": "text/event-stream" } },
);

describe("fusion per-model results", () => {
  it("reports every panel member and the judge on a fused JSON answer", async () => {
    const res = await handleFusionChat({
      body,
      models: ["p/a", "p/b", "p/c"],
      judgeModel: "p/j",
      comboName: "fuse",
      log: quietLog,
      handleSingleModel: async (b, m) => {
        if (m === "p/a") return okJson("answer A");
        if (m === "p/b") return errJson(429, "rate limited");
        if (m === "p/c") return okJson("");
        return okJson("fused"); // judge
      },
    });
    // Only one panel answer survived → single mode, answered directly by p/a.
    const json = await res.json();
    expect(json.fusion.mode).toBe("single");
    const byModel = Object.fromEntries(json.fusion.panel.map((p) => [p.model, p]));
    expect(byModel["p/a"]).toMatchObject({ status: "ok", httpStatus: 200, content: "answer A", chars: 8 });
    expect(byModel["p/b"]).toMatchObject({ status: "failed", httpStatus: 429, error: "rate limited", content: null });
    expect(byModel["p/c"]).toMatchObject({ status: "empty", httpStatus: 200 });
    expect(json.fusion.judge).toMatchObject({ model: "p/a", role: "direct", status: "ok" });
    expect(JSON.parse(res.headers.get("X-Fusion-Summary")).mode).toBe("single");
  });

  it("fused mode keeps the judge answer and lists all panel contents", async () => {
    const res = await handleFusionChat({
      body,
      models: ["p/a", "p/b"],
      judgeModel: "p/j",
      comboName: "fuse",
      log: quietLog,
      handleSingleModel: async (_b, m) => okJson(m === "p/j" ? "fused" : `from ${m}`),
    });
    const json = await res.json();
    expect(json.choices[0].message.content).toBe("fused");
    expect(json.fusion.mode).toBe("fused");
    expect(json.fusion.panel.map((p) => p.content)).toEqual(["from p/a", "from p/b"]);
    expect(json.fusion.judge).toMatchObject({ model: "p/j", role: "judge", status: "ok", httpStatus: 200 });
  });

  it("a failed judge still returns the panel results", async () => {
    const res = await handleFusionChat({
      body,
      models: ["p/a", "p/b"],
      judgeModel: "p/j",
      comboName: "fuse",
      log: quietLog,
      handleSingleModel: async (_b, m) => (m === "p/j" ? errJson(500, "judge broke") : okJson(`from ${m}`)),
    });
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json.error.message).toBe("judge broke");
    expect(json.fusion.judge).toMatchObject({ status: "failed", httpStatus: 500, error: "judge broke" });
    expect(json.fusion.panel.every((p) => p.status === "ok")).toBe(true);
  });

  it("all-failed 503 explains each member", async () => {
    const res = await handleFusionChat({
      body,
      models: ["p/a", "p/b"],
      comboName: "fuse",
      log: quietLog,
      handleSingleModel: async (_b, m) => {
        if (m === "p/a") throw new Error("boom");
        return errJson(401, "bad key");
      },
    });
    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json.fusion.mode).toBe("none");
    expect(json.fusion.panel).toEqual([
      expect.objectContaining({ model: "p/a", status: "error", error: "boom" }),
      expect.objectContaining({ model: "p/b", status: "failed", httpStatus: 401, error: "bad key" }),
    ]);
  });

  it("marks a member that ran past the hard timeout", async () => {
    const res = await handleFusionChat({
      body,
      models: ["p/a", "p/b", "p/slow"],
      judgeModel: "p/j",
      comboName: "fuse",
      log: quietLog,
      tuning: { panelHardTimeoutMs: 50, stragglerGraceMs: 10 },
      handleSingleModel: (_b, m) => (m === "p/slow"
        ? new Promise(() => {})
        : Promise.resolve(okJson(m === "p/j" ? "fused" : `from ${m}`))),
    });
    const json = await res.json();
    const slow = json.fusion.panel.find((p) => p.model === "p/slow");
    expect(["dropped", "timeout"]).toContain(slow.status);
    expect(slow.content).toBeNull();
  });

  it("injects a fusion chunk before [DONE] in an OpenAI stream, even when the marker is split", async () => {
    const res = await handleFusionChat({
      body: { ...body, stream: true },
      models: ["p/a", "p/b"],
      judgeModel: "p/j",
      comboName: "fuse",
      log: quietLog,
      handleSingleModel: async (b, m) => (m === "p/j"
        ? sse([
          'data: {"choices":[{"index":0,"delta":{"content":"fu"}}]}\n\n',
          'data: {"choices":[{"index":0,"delta":{"content":"sed"}}]}\n\ndata: [DO',
          "NE]\n\n",
        ])
        : okJson(`from ${m}`)),
    });
    const text = await res.text();
    const events = text.split("\n\n").filter(Boolean);
    expect(events.at(-1)).toBe("data: [DONE]");
    const meta = JSON.parse(events.at(-2).slice(6));
    expect(meta.choices).toEqual([]);
    expect(meta.fusion.panel.map((p) => p.model)).toEqual(["p/a", "p/b"]);
    expect(text).toContain('"content":"fu"');
  });

  it("never splits a surrogate pair at the held-back tail boundary", async () => {
    // The tail kept back is 11 code units. This chunk puts the emoji's high
    // surrogate at index length-12 and its low surrogate at length-11, so a naive
    // split separates the pair and both halves become U+FFFD.
    const first = 'data: {"x":"hello 😀 world"}\n\n';
    expect(first.charCodeAt(first.length - 12)).toBe(0xd83d);
    const res = await handleFusionChat({
      body: { ...body, stream: true },
      models: ["p/a", "p/b"],
      judgeModel: "p/j",
      comboName: "fuse",
      log: quietLog,
      handleSingleModel: async (_b, m) => (m === "p/j" ? sse([first, "data: [DONE]\n\n"]) : okJson(`from ${m}`)),
    });
    const text = await res.text();
    expect(text).toContain("hello 😀 world");
    expect(text).not.toContain("�");
  });

  it("leaves a stream without [DONE] (Claude format) untouched apart from the header", async () => {
    const claude = "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
    const res = await handleFusionChat({
      body: { ...body, stream: true },
      models: ["p/a", "p/b"],
      judgeModel: "p/j",
      comboName: "fuse",
      log: quietLog,
      handleSingleModel: async (_b, m) => (m === "p/j" ? sse([claude]) : okJson(`from ${m}`)),
    });
    expect(await res.text()).toBe(claude);
    expect(JSON.parse(res.headers.get("X-Fusion-Summary")).panel).toHaveLength(2);
  });
});
