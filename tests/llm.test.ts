import { ApiError } from "@google/genai";
import { describe, expect, it } from "vitest";
import { GeminiSupportModel, type SupportTool } from "../src/modules/support/llm.js";

/** Replace the real Google client with a stub (the real API is not reachable from CI). */
function withStub(m: GeminiSupportModel, stub: { generateContent: (req: { model: string }) => Promise<unknown>; list?: () => Promise<AsyncIterable<{ name: string; supportedActions?: string[] }>> }) {
  (m as unknown as { client: { models: unknown } }).client = { models: stub };
}

const tools: SupportTool[] = [{ name: "get_order_status", description: "status", run: async () => ({ status: "READY" }) }];
const notFound = (model: string) => new ApiError({ message: `models/${model} is not found for API version v1beta`, status: 404 });

describe("Gemini model resolution", () => {
  it("when the configured model is not found, discovers an available model and retries with it", async () => {
    const m = new GeminiSupportModel("test-key", "gemini-does-not-exist");
    const calledWith: string[] = [];
    let round = 0;
    withStub(m, {
      generateContent: async (req) => {
        calledWith.push(req.model);
        if (req.model === "gemini-does-not-exist") throw notFound(req.model);
        round++;
        // round 1: model asks for a tool; round 2: model answers
        return round === 1
          ? { functionCalls: [{ id: "1", name: "get_order_status", args: {} }], candidates: [{ content: { role: "model", parts: [] } }] }
          : { functionCalls: [], text: "Your order is ready at the restaurant." };
      },
      list: async () =>
        (async function* () {
          yield { name: "models/gemini-3.8-flash-tts", supportedActions: ["generateContent"] };
          yield { name: "models/gemini-3.5-flash-lite", supportedActions: ["generateContent"] };
          yield { name: "models/gemini-3.8-flash", supportedActions: ["generateContent"] };
          yield { name: "models/gemini-embedding-2", supportedActions: ["embedContent"] };
        })(),
    });

    const out = await m.answer("where is my order?", tools, new AbortController().signal);
    expect(out.text).toMatch(/ready/);
    expect(out.model).toBe("gemini-3.8-flash"); // first preferred model that this key can use (tts/embedding skipped)
    expect(out.toolsUsed).toEqual(["get_order_status"]);
    expect(calledWith[0]).toBe("gemini-does-not-exist");
    expect(m.status).toMatchObject({ model: "gemini-3.8-flash", resolved_by: "discovery" });
    expect(m.status.last_ok_at).toBeTruthy();
  });

  it("other errors (e.g. rate limit) are not hidden by discovery and are recorded", async () => {
    const m = new GeminiSupportModel("test-key", "gemini-3.5-flash-lite");
    let listed = false;
    withStub(m, {
      generateContent: async () => {
        throw new ApiError({ message: "429 RESOURCE_EXHAUSTED", status: 429 });
      },
      list: async () => {
        listed = true;
        return (async function* () {})();
      },
    });
    await expect(m.answer("where?", tools, new AbortController().signal)).rejects.toThrow(/429/);
    expect(listed).toBe(false);
    expect(m.status.last_error).toMatch(/429/);
  });

  it("probe reports success with the model in use", async () => {
    const m = new GeminiSupportModel("test-key", "gemini-3.5-flash-lite");
    withStub(m, { generateContent: async () => ({ text: "OK" }) });
    expect(await m.probe()).toEqual({ ok: true, model: "gemini-3.5-flash-lite", reply: "OK" });
  });
});
