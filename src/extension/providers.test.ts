import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderConfig } from "./types";

const { providerFetch } = vi.hoisted(() => ({ providerFetch: vi.fn() }));
vi.mock("./providerFetch", () => ({ providerFetch }));

import { complete } from "./providers";

const config: ProviderConfig = {
  key: "test-key",
  url: "https://openrouter.ai/api/v1",
  model: "test/model",
  vision: false,
};

describe("OpenRouter server-tool compatibility", () => {
  beforeEach(() => providerFetch.mockReset());

  it("sets an automatic tool choice whenever server tools are included", async () => {
    providerFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
        status: 200,
      }),
    );

    await complete(
      "openrouter",
      config,
      "system",
      "prompt",
      new AbortController().signal,
      [],
      true,
    );

    const body = JSON.parse(providerFetch.mock.calls[0]![1].body as string);
    expect(body.tools).toEqual([
      { type: "openrouter:web_search" },
      { type: "openrouter:web_fetch" },
    ]);
    expect(body.tool_choice).toBe("auto");
  });

  it("retries without web tools when OpenRouter rejects tool compatibility", async () => {
    providerFetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              message:
                "The toolcall model requires a non-empty 'tools' array; it can only respond with a tool choice",
            },
          }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
        }),
      );

    await expect(
      complete("openrouter", config, "system", "prompt", new AbortController().signal, [], true),
    ).resolves.toBe("ok");

    const first = JSON.parse(providerFetch.mock.calls[0]![1].body as string);
    const fallback = JSON.parse(providerFetch.mock.calls[1]![1].body as string);
    expect(first.tools).toHaveLength(2);
    expect(first.tool_choice).toBe("auto");
    expect(fallback.tools).toBeUndefined();
    expect(fallback.tool_choice).toBeUndefined();
  });

  it("retries a generic invalid-request 400 without optional web tools", async () => {
    providerFetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { message: "Model call failed: invalid request (400)" } }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: "proposta pronta" } }] }), {
          status: 200,
        }),
      );

    await expect(
      complete("openrouter", config, "system", "prompt", new AbortController().signal, [], true),
    ).resolves.toBe("proposta pronta");

    const retried = JSON.parse(providerFetch.mock.calls[1]![1].body as string);
    expect(retried.tools).toBeUndefined();
  });

  it("retries with web tools when a free model requires a non-empty tools array", async () => {
    providerFetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              message:
                "The toolcall model requires a non-empty 'tools' array; it can only respond with a tool choice",
            },
          }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: "projeto planejado" } }] }), {
          status: 200,
        }),
      );

    await expect(
      complete("openrouter", config, "system", "prompt", new AbortController().signal),
    ).resolves.toBe("projeto planejado");

    const first = JSON.parse(providerFetch.mock.calls[0]![1].body as string);
    const fallback = JSON.parse(providerFetch.mock.calls[1]![1].body as string);
    expect(first.tools).toBeUndefined();
    expect(fallback.tools).toHaveLength(2);
    expect(fallback.tool_choice).toBe("auto");
  });

  it("limits compatibility fallback to one retry", async () => {
    const incompatible = () =>
      new Response(
        JSON.stringify({
          error: {
            message:
              "The toolcall model requires a non-empty 'tools' array; it can only respond with a tool choice",
          },
        }),
        { status: 400 },
      );
    providerFetch.mockImplementation(incompatible);

    await expect(
      complete("openrouter", config, "system", "prompt", new AbortController().signal),
    ).rejects.toThrow("OpenRouter (400)");
    expect(providerFetch).toHaveBeenCalledTimes(2);
  });
});
