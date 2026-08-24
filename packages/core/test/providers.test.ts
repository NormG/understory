import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { discoverLlamaCppModel, resolveFallbackConfig, resolveModelConfig, resolveReasoningEffort, applyReasoningEffort, applyOllamaKeepAlive, applyOpenAiRequestBody, warmupOllamaModel, resolveLlmFetchTimeoutMs, DEFAULT_LLM_FETCH_TIMEOUT_MS } from "../src/providers/index.js";
import { isRetryableError, withFallback } from "../src/providers/fallback.js";

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200 });
}

function env(values: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return values as NodeJS.ProcessEnv;
}

// Each test uses its own base URL — discovery is cached per URL, and the
// cache is module-level state shared across tests in this file.
let counter = 0;
function freshBaseURL() {
  return `http://localhost:${8080 + counter++}`;
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Model discovery (PR #4: 60s TTL on discovery cache) ──────────

describe("discoverLlamaCppModel", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("prefers the model llama-swap reports as loaded", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        data: [
          { id: "model-a", status: { value: "unloaded" } },
          { id: "model-b", status: { value: "loaded" } },
        ],
      })
    );
    await expect(discoverLlamaCppModel(freshBaseURL())).resolves.toBe("model-b");
  });

  it("does not re-fetch within the TTL window", async () => {
    const url = freshBaseURL();
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ data: [{ id: "model-a" }] }));
    await discoverLlamaCppModel(url);
    await discoverLlamaCppModel(url);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("re-checks the loaded model again after the TTL expires", async () => {
    const url = freshBaseURL();
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: "model-a" }] }))
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: "model-b" }] }));

    await expect(discoverLlamaCppModel(url)).resolves.toBe("model-a");
    vi.advanceTimersByTime(61_000);
    await expect(discoverLlamaCppModel(url)).resolves.toBe("model-b");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not cache a failed discovery", async () => {
    const url = freshBaseURL();
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: "model-a" }] }));

    await expect(discoverLlamaCppModel(url)).rejects.toThrow();
    await expect(discoverLlamaCppModel(url)).resolves.toBe("model-a");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

// ── Generic provider config (PR #5) ────────────────────────────────

describe("generic provider config", () => {
  it("logs the legacy notice at most once per process", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // First call should log the deprecation notice.
      resolveModelConfig(env({ LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "a" }));
      // Second call (different legacy provider) should not log it again.
      resolveModelConfig(env({ LLM_PROVIDER: "llamacpp", LLAMACPP_BASE_URL: "http://x:8080" }));
      const legacyCalls = spy.mock.calls.filter(
        (c) => typeof c[0] === "string" && c[0].includes("legacy env vars")
      );
      expect(legacyCalls).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("reads the primary and fallback slots from generic env vars", () => {
    expect(
      resolveModelConfig(
        env({
          LLM_API_BASE_URL: "https://api.deepseek.com/v1",
          LLM_API_KEY: "sk-test",
          LLM_API_FORMAT: "openai",
          LLM_MODEL: "deepseek-chat",
        })
      )
    ).toEqual({
      baseURL: "https://api.deepseek.com/v1",
      apiKey: "sk-test",
      format: "openai",
      model: "deepseek-chat",
    });

    expect(
      resolveFallbackConfig(
        env({
          LLM_FALLBACK_API_BASE_URL: "http://localhost:8080/v1",
          LLM_FALLBACK_API_FORMAT: "openai",
        })
      )
    ).toEqual({
      baseURL: "http://localhost:8080/v1",
      apiKey: "not-needed",
      format: "openai",
      model: "",
    });
  });

  it("maps legacy providers to the generic model config", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(resolveModelConfig(env({ LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "a" }))).toMatchObject({
      baseURL: "https://api.anthropic.com/v1",
      apiKey: "a",
      format: "anthropic",
      model: "claude-sonnet-5",
    });
    expect(resolveModelConfig(env({ LLM_PROVIDER: "openrouter", OPENROUTER_API_KEY: "o" }))).toMatchObject({
      baseURL: "https://openrouter.ai/api/v1",
      apiKey: "o",
      format: "openai",
      model: "anthropic/claude-sonnet-5",
    });
    expect(resolveModelConfig(env({ LLM_PROVIDER: "llamacpp", LLAMACPP_BASE_URL: "http://localhost:8080" }))).toMatchObject({
      baseURL: "http://localhost:8080",
      apiKey: "not-needed",
      format: "openai",
      model: "",
    });
    expect(resolveModelConfig(env({ LLM_PROVIDER: "deepseek", DEEPSEEK_API_KEY: "d" }))).toMatchObject({
      baseURL: "https://api.deepseek.com/v1",
      apiKey: "d",
      format: "openai",
      model: "deepseek-chat",
    });
    expect(resolveModelConfig(env({ LLM_PROVIDER: "local", LOCAL_BASE_URL: "http://local/v1" }))).toMatchObject({
      baseURL: "http://local/v1",
      apiKey: "not-needed",
      format: "openai",
      model: "local-model",
    });
  });

  it("keeps the historical anthropic default but fails closed on ambiguous legacy env", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(resolveModelConfig(env({ ANTHROPIC_API_KEY: "a" }))).toMatchObject({
      format: "anthropic",
      apiKey: "a",
    });
    expect(() =>
      resolveModelConfig(env({ ANTHROPIC_API_KEY: "a", OPENROUTER_API_KEY: "o" }))
    ).toThrow(/Ambiguous legacy LLM configuration/);
  });
});

// ── Fallback middleware (PR #5) ─────────────────────────────────────

describe("fallback middleware", () => {
  it("uses the fallback for retryable doGenerate and doStream setup failures", async () => {
    const primary = fakeModel({
      doGenerate: vi.fn(async () => {
        throw { statusCode: 500 };
      }),
      doStream: vi.fn(async () => {
        throw Object.assign(new TypeError("network"), { code: "ECONNRESET" });
      }),
    });
    const fallback = fakeModel({
      doGenerate: vi.fn(async () => ({ content: [], finishReason: "stop", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, warnings: [] })),
      doStream: vi.fn(async () => ({ stream: new ReadableStream() })),
    });

    const model = withFallback(primary, fallback);
    await expect(model.doGenerate({} as never)).resolves.toMatchObject({ finishReason: "stop" });
    await expect(model.doStream({} as never)).resolves.toHaveProperty("stream");
    expect(fallback.doGenerate).toHaveBeenCalledTimes(1);
    expect(fallback.doStream).toHaveBeenCalledTimes(1);
  });

  it("does not fallback for non-retryable errors", async () => {
    const primary = fakeModel({
      doGenerate: vi.fn(async () => {
        throw { statusCode: 401 };
      }),
    });
    const fallback = fakeModel({ doGenerate: vi.fn() });

    await expect(withFallback(primary, fallback).doGenerate({} as never)).rejects.toMatchObject({ statusCode: 401 });
    expect(fallback.doGenerate).not.toHaveBeenCalled();
  });

  it("preserves prototype getters like supportedUrls through the wrapper", () => {
    const primary = fakeModel({
      supportedUrls: { "image/*": [/.*/] },
      provider: "test-provider",
      modelId: "test-model-id",
    });
    const fallback = fakeModel();
    const model = withFallback(primary, fallback);
    expect(model.supportedUrls).toEqual({ "image/*": [/.*/] });
    expect(model.provider).toBe("test-provider");
    expect(model.modelId).toBe("test-model-id");
    expect(model.specificationVersion).toBe("v2");
  });

  it("respects the retry429 option for fallback behavior", async () => {
    // With retry429: false (default), a 429 should NOT trigger the fallback.
    const primaryNoRetry = fakeModel({
      doGenerate: vi.fn(async () => {
        throw { statusCode: 429 };
      }),
    });
    const fallbackNoRetry = fakeModel({ doGenerate: vi.fn() });
    await expect(
      withFallback(primaryNoRetry, fallbackNoRetry, { retry429: false }).doGenerate({} as never)
    ).rejects.toMatchObject({ statusCode: 429 });
    expect(fallbackNoRetry.doGenerate).not.toHaveBeenCalled();

    // With retry429: true, a 429 SHOULD trigger the fallback.
    const primaryYesRetry = fakeModel({
      doGenerate: vi.fn(async () => {
        throw { statusCode: 429 };
      }),
    });
    const fallbackYesRetry = fakeModel({
      doGenerate: vi.fn(async () => ({
        content: [],
        finishReason: "stop",
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        warnings: [],
      })),
    });
    const result = await withFallback(primaryYesRetry, fallbackYesRetry, { retry429: true }).doGenerate(
      {} as never
    );
    expect(result).toMatchObject({ finishReason: "stop" });
    expect(fallbackYesRetry.doGenerate).toHaveBeenCalledTimes(1);
  });
});

// ── isRetryableError (PR #5) ────────────────────────────────────────

describe("isRetryableError", () => {
  it("uses a conservative positive allowlist", () => {
    expect(isRetryableError({ statusCode: 408 })).toBe(true);
    expect(isRetryableError({ statusCode: 500 })).toBe(true);
    expect(isRetryableError({ statusCode: 502 })).toBe(true);
    expect(isRetryableError({ statusCode: 503 })).toBe(true);
    expect(isRetryableError({ statusCode: 504 })).toBe(true);
    expect(isRetryableError({ statusCode: 401 })).toBe(false);
    expect(isRetryableError({ statusCode: 403 })).toBe(false);
    expect(isRetryableError({ statusCode: 429 }, false)).toBe(false);
    expect(isRetryableError(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(true);
    expect(isRetryableError(Object.assign(new Error("abort"), { name: "AbortError" }))).toBe(false);
    expect(isRetryableError(new Error("ordinary"))).toBe(false);
  });

  it("respects the retry429 flag", () => {
    expect(isRetryableError({ statusCode: 429 }, true)).toBe(true);
    expect(isRetryableError({ statusCode: 429 }, false)).toBe(false);
    expect(isRetryableError({ statusCode: 429 })).toBe(false); // default: unset → not retryable
  });

  it("checks the status code before the isRetryable flag", () => {
    // 429 + isRetryable: true with retry429: false → NOT retryable (status code wins).
    expect(isRetryableError({ statusCode: 429, isRetryable: true }, false)).toBe(false);
    // 429 + isRetryable: true with retry429: true → IS retryable.
    expect(isRetryableError({ statusCode: 429, isRetryable: true }, true)).toBe(true);
    // 500 + isRetryable: false → IS retryable (500 always is, regardless of the flag).
    expect(isRetryableError({ statusCode: 500, isRetryable: false })).toBe(true);
    // 401 + isRetryable: true → NOT retryable (401 is never retryable).
    expect(isRetryableError({ statusCode: 401, isRetryable: true })).toBe(false);
    // isRetryable: true without a status code → IS retryable (AI SDK RetryError).
    expect(isRetryableError({ isRetryable: true })).toBe(true);
  });

  it("only retries TypeError with a fetch-failed message", () => {
    expect(isRetryableError(new TypeError("fetch failed"))).toBe(true);
    expect(isRetryableError(new TypeError("some other bug"))).toBe(false);
    expect(isRetryableError(new Error("fetch failed"))).toBe(false); // not a TypeError
    expect(isRetryableError(new TypeError(""))).toBe(false); // empty message
  });

  it("recognizes AI SDK RetryError and nested undici transport errors", () => {
    // AI SDK RetryError shape after exhausting internal retries
    expect(isRetryableError({ isRetryable: true, message: "Failed after 3 attempts" })).toBe(true);
    // undici error nested inside cause
    expect(isRetryableError({ cause: { code: "UND_ERR_CONNECT_TIMEOUT" } })).toBe(true);
    // deep nesting
    expect(isRetryableError({ cause: { cause: { code: "ECONNRESET" } } })).toBe(true);
    // isRetryable: false should NOT trigger
    expect(isRetryableError({ isRetryable: false, message: "some error" })).toBe(false);
  });
});

describe("resolveReasoningEffort", () => {
  it("defaults to none so Ollama Qwen3 does not think", () => {
    expect(resolveReasoningEffort(env({}))).toBe("none");
    expect(resolveReasoningEffort(env({ LLM_REASONING_EFFORT: "" }))).toBe("none");
  });

  it("omits the field when set to default", () => {
    expect(resolveReasoningEffort(env({ LLM_REASONING_EFFORT: "default" }))).toBeUndefined();
  });

  it("passes through a valid effort", () => {
    expect(resolveReasoningEffort(env({ LLM_REASONING_EFFORT: "low" }))).toBe("low");
  });

  it("rejects an unknown effort at config time", () => {
    expect(() => resolveReasoningEffort(env({ LLM_REASONING_EFFORT: "think" }))).toThrow(
      /LLM_REASONING_EFFORT/
    );
  });
});

describe("applyReasoningEffort", () => {
  it("injects reasoning_effort when absent", () => {
    expect(applyReasoningEffort({ model: "qwen" }, env({}))).toEqual({
      model: "qwen",
      reasoning_effort: "none",
    });
  });

  it("does not overwrite a per-request effort", () => {
    expect(
      applyReasoningEffort({ reasoning_effort: "high" }, env({ LLM_REASONING_EFFORT: "none" }))
    ).toEqual({ reasoning_effort: "high" });
  });

  it("leaves the body unchanged when effort is omitted", () => {
    expect(applyReasoningEffort({ model: "qwen" }, env({ LLM_REASONING_EFFORT: "default" }))).toEqual({
      model: "qwen",
    });
  });
});

describe("applyOllamaKeepAlive", () => {
  it("pins the model with keep_alive -1 by default", () => {
    expect(applyOllamaKeepAlive({ model: "qwen" }, env({}))).toEqual({
      model: "qwen",
      keep_alive: -1,
    });
  });

  it("omits keep_alive when LLM_KEEP_ALIVE is 0", () => {
    expect(applyOllamaKeepAlive({ model: "qwen" }, env({ LLM_KEEP_ALIVE: "0" }))).toEqual({
      model: "qwen",
    });
  });

  it("does not overwrite a per-request keep_alive", () => {
    expect(applyOllamaKeepAlive({ keep_alive: "5m" }, env({}))).toEqual({ keep_alive: "5m" });
  });
});

describe("applyOpenAiRequestBody", () => {
  it("applies both reasoning_effort and keep_alive", () => {
    expect(applyOpenAiRequestBody({ model: "qwen" }, env({}))).toEqual({
      model: "qwen",
      reasoning_effort: "none",
      keep_alive: -1,
    });
  });
});

describe("warmupOllamaModel", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("pins via /api/generate with num_predict 0 and keep_alive -1", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("{}", { status: 200 }));
    await expect(
      warmupOllamaModel(
        env({
          LLM_API_BASE_URL: "http://127.0.0.1:11434/v1",
          LLM_MODEL: "qwen3-14b-ctx8k",
        })
      )
    ).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:11434/api/generate");
    expect(JSON.parse(String(init.body))).toEqual({
      model: "qwen3-14b-ctx8k",
      prompt: "",
      stream: false,
      options: { num_predict: 0 },
      keep_alive: -1,
    });
  });

  it("skips when the base URL is not Ollama", async () => {
    await expect(
      warmupOllamaModel(env({ LLM_API_BASE_URL: "http://127.0.0.1:8080/v1", LLM_MODEL: "qwen" }))
    ).resolves.toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("throws when Ollama rejects the pin", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("nope", { status: 500 }));
    await expect(
      warmupOllamaModel(
        env({
          LLM_API_BASE_URL: "http://127.0.0.1:11434/v1",
          LLM_MODEL: "qwen3-14b-ctx8k",
        })
      )
    ).rejects.toThrow("Ollama warmup failed: 500");
  });
});

describe("resolveLlmFetchTimeoutMs", () => {
  it("defaults to 20 minutes", () => {
    expect(resolveLlmFetchTimeoutMs(env({}))).toBe(DEFAULT_LLM_FETCH_TIMEOUT_MS);
    expect(resolveLlmFetchTimeoutMs(env({ LLM_FETCH_TIMEOUT_MS: "" }))).toBe(DEFAULT_LLM_FETCH_TIMEOUT_MS);
  });

  it("accepts an override in milliseconds", () => {
    expect(resolveLlmFetchTimeoutMs(env({ LLM_FETCH_TIMEOUT_MS: "900000" }))).toBe(900_000);
  });

  it("rejects values under one minute", () => {
    expect(() => resolveLlmFetchTimeoutMs(env({ LLM_FETCH_TIMEOUT_MS: "5000" }))).toThrow(
      /LLM_FETCH_TIMEOUT_MS/
    );
  });
});

// ── Helpers ─────────────────────────────────────────────────────────

function fakeModel(overrides: Record<string, unknown> = {}) {
  return {
    specificationVersion: "v2",
    provider: "test",
    modelId: "test-model",
    supportedUrls: {},
    doGenerate: async () => ({ content: [], finishReason: "stop", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, warnings: [] }),
    doStream: async () => ({ stream: new ReadableStream() }),
    ...overrides,
  } as any;
}
