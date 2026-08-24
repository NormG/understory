import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import { Agent, fetch as undiciFetch } from "undici";

type ResolvedLanguageModel = Extract<LanguageModel, { doGenerate: unknown }>;

export type ApiFormat = "openai" | "anthropic";

export interface ModelConfig {
  baseURL: string;
  apiKey: string;
  format: ApiFormat;
  model: string;
}

/** OpenAI `reasoning_effort` values Ollama maps onto `think`. */
const REASONING_EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "max",
  "xhigh",
  "ultra",
]);

/**
 * Ollama does not accept Modelfile `PARAMETER think`. Thinking is per-request
 * OpenAI `reasoning_effort` (`none` → think false). Default is `none`.
 * `LLM_REASONING_EFFORT=default` omits the field (model default).
 * @param env Process env (LLM_REASONING_EFFORT)
 */
export function resolveReasoningEffort(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.LLM_REASONING_EFFORT;
  if (raw === undefined || raw === "") return "none";
  if (raw === "default") return undefined;
  if (!REASONING_EFFORTS.has(raw)) {
    throw new Error(
      `LLM_REASONING_EFFORT must be one of ${[...REASONING_EFFORTS].join(", ")}, or "default" to omit`
    );
  }
  return raw;
}

/**
 * Inject `reasoning_effort` unless the request already set it.
 * @param body OpenAI chat-completions JSON body
 * @param env Process env for LLM_REASONING_EFFORT
 */
export function applyReasoningEffort(
  body: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env
): Record<string, unknown> {
  if (body.reasoning_effort != null) return body;
  const effort = resolveReasoningEffort(env);
  if (effort === undefined) return body;
  return { ...body, reasoning_effort: effort };
}

/**
 * Pin the Ollama model in RAM. Cold loads can trip client MCP timeouts
 * and dream `Headers Timeout Error`. Default `-1` (never unload).
 * Set `LLM_KEEP_ALIVE=0` to omit; otherwise pass Ollama's keep_alive
 * (`-1`, seconds, or a duration string like `24h`).
 * @param body OpenAI chat-completions JSON body
 * @param env Process env for LLM_KEEP_ALIVE
 */
export function applyOllamaKeepAlive(
  body: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env
): Record<string, unknown> {
  if (body.keep_alive != null) return body;
  const raw = env.LLM_KEEP_ALIVE;
  if (raw === "0" || raw === "false") return body;
  const keepAlive = raw === undefined || raw === "" ? -1 : parseOllamaKeepAlive(raw);
  return { ...body, keep_alive: keepAlive };
}

function parseOllamaKeepAlive(raw: string): number | string {
  if (raw === "-1") return -1;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw;
}

/**
 * OpenAI-compat body tweaks for Ollama (think + keep_alive).
 * @param body OpenAI chat-completions JSON body
 * @param env Process env for LLM_REASONING_EFFORT and LLM_KEEP_ALIVE
 * @returns body with those fields filled when unset
 */
export function applyOpenAiRequestBody(
  body: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env
): Record<string, unknown> {
  return applyOllamaKeepAlive(applyReasoningEffort(body, env), env);
}

const WARMUP_TIMEOUT_MS = 600_000;

/**
 * Undici's default `headersTimeout` is 300s. Some OpenAI-compat endpoints
 * (Ollama included) do not send response headers until the full completion
 * is done, so a slow local turn still decoding dies at 5m with
 * `UND_ERR_HEADERS_TIMEOUT`. 20 minutes covers prefill + a long tool call.
 */
export const DEFAULT_LLM_FETCH_TIMEOUT_MS = 20 * 60_000;
const MIN_LLM_FETCH_TIMEOUT_MS = 60_000;

/**
 * LLM HTTP timeout (headers and body). Override with `LLM_FETCH_TIMEOUT_MS`.
 * @param env Process env
 * @returns Timeout in milliseconds
 */
export function resolveLlmFetchTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LLM_FETCH_TIMEOUT_MS;
  if (raw === undefined || raw === "") return DEFAULT_LLM_FETCH_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < MIN_LLM_FETCH_TIMEOUT_MS) {
    throw new Error(`LLM_FETCH_TIMEOUT_MS must be a number >= ${MIN_LLM_FETCH_TIMEOUT_MS}`);
  }
  return n;
}

/**
 * Fetch for OpenAI-compat LLM calls with an undici Agent whose timeouts
 * match `LLM_FETCH_TIMEOUT_MS`.
 * @param env Process env for the timeout
 * @returns fetch implementation for the AI SDK provider
 */
export function createLlmFetch(env: NodeJS.ProcessEnv = process.env): typeof fetch {
  const timeout = resolveLlmFetchTimeoutMs(env);
  const agent = new Agent({
    connectTimeout: 60_000,
    headersTimeout: timeout,
    bodyTimeout: timeout,
  });
  return ((input, init) =>
    undiciFetch(input as string | URL, { ...(init ?? {}), dispatcher: agent } as never)) as typeof fetch;
}

/**
 * Load the Ollama model with no token decode so the next generate is not a
 * cold 10 GiB load. Stacks calls this immediately before each dream.
 * Skips unless `LLM_API_BASE_URL` uses port 11434, or `OLLAMA_WARMUP=1`.
 * @param env LLM_API_BASE_URL, LLM_MODEL, optional LLM_KEEP_ALIVE / OLLAMA_WARMUP
 * @returns true when Ollama accepted the pin; false when warmup is skipped
 */
export async function warmupOllamaModel(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const baseURL = env.LLM_API_BASE_URL?.trim();
  const model = env.LLM_MODEL?.trim();
  if (!baseURL || !model) return false;
  if (!isOllamaBaseUrl(baseURL) && env.OLLAMA_WARMUP !== "1" && env.OLLAMA_WARMUP !== "true") {
    return false;
  }
  const origin = ollamaApiOrigin(baseURL);
  const body: Record<string, unknown> = {
    model,
    prompt: "",
    stream: false,
    options: { num_predict: 0 },
    ...applyOllamaKeepAlive({}, env),
  };
  const res = await fetch(`${origin}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(WARMUP_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Ollama warmup failed: ${res.status}`);
  }
  return true;
}

/** Strip a trailing `/v1` so native Ollama `/api/*` URLs resolve. */
function ollamaApiOrigin(baseURL: string): string {
  return baseURL.replace(/\/+$/, "").replace(/\/v1$/i, "");
}

function isOllamaBaseUrl(baseURL: string): boolean {
  try {
    return new URL(baseURL).port === "11434";
  } catch {
    return false;
  }
}

const LEGACY_NOTICE =
  "[understory] using legacy env vars. Migrate to LLM_API_BASE_URL + LLM_API_KEY + LLM_API_FORMAT.";

/** Ensure the URL ends in /v1 — llama-server serves the OpenAI API there. */
function normalizeV1(baseURL: string): string {
  const trimmed = baseURL.replace(/\/+$/, "");
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

function parseFormat(value: string | undefined, fallback: ApiFormat, envName: string): ApiFormat {
  const format = value ?? fallback;
  if (format !== "openai" && format !== "anthropic") {
    throw new Error(`${envName} must be "openai" or "anthropic"`);
  }
  return format;
}

let legacyNoticed = false;

function legacyNotice(): void {
  if (legacyNoticed) return;
  legacyNoticed = true;
  console.error(LEGACY_NOTICE);
}

function legacyConfig(env: NodeJS.ProcessEnv): ModelConfig | null {
  const provider = env.LLM_PROVIDER;
  if (provider) {
    switch (provider) {
      case "anthropic":
        if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is required for legacy anthropic provider");
        legacyNotice();
        return {
          baseURL: "https://api.anthropic.com/v1",
          apiKey: env.ANTHROPIC_API_KEY,
          format: "anthropic",
          model: env.LLM_MODEL ?? "claude-sonnet-5",
        };
      case "openrouter":
        if (!env.OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY is required for legacy openrouter provider");
        legacyNotice();
        return {
          baseURL: "https://openrouter.ai/api/v1",
          apiKey: env.OPENROUTER_API_KEY,
          format: "openai",
          model: env.LLM_MODEL ?? "anthropic/claude-sonnet-5",
        };
      case "llamacpp":
        if (!env.LLAMACPP_BASE_URL) throw new Error("LLAMACPP_BASE_URL is required for legacy llamacpp provider");
        legacyNotice();
        return {
          baseURL: env.LLAMACPP_BASE_URL,
          apiKey: env.LLAMACPP_API_KEY ?? "not-needed",
          format: "openai",
          model: env.LLM_MODEL ?? "",
        };
      case "deepseek":
        if (!env.DEEPSEEK_API_KEY) throw new Error("DEEPSEEK_API_KEY is required for legacy deepseek provider");
        legacyNotice();
        return {
          baseURL: "https://api.deepseek.com/v1",
          apiKey: env.DEEPSEEK_API_KEY,
          format: "openai",
          model: env.LLM_MODEL ?? "deepseek-chat",
        };
      case "local":
        if (!env.LOCAL_BASE_URL) throw new Error("LOCAL_BASE_URL is required for legacy local provider");
        legacyNotice();
        return {
          baseURL: env.LOCAL_BASE_URL,
          apiKey: env.LOCAL_API_KEY ?? "not-needed",
          format: "openai",
          model: env.LLM_MODEL ?? "local-model",
        };
      default:
        throw new Error(`Unknown legacy LLM_PROVIDER "${provider}" (anthropic|openrouter|llamacpp|deepseek|local)`);
    }
  }

  const configured = [
    env.ANTHROPIC_API_KEY ? "ANTHROPIC_API_KEY" : null,
    env.OPENROUTER_API_KEY ? "OPENROUTER_API_KEY" : null,
    env.LLAMACPP_BASE_URL ? "LLAMACPP_BASE_URL" : null,
    env.DEEPSEEK_API_KEY ? "DEEPSEEK_API_KEY" : null,
    env.LOCAL_BASE_URL ? "LOCAL_BASE_URL" : null,
  ].filter(Boolean) as string[];

  if (configured.length === 0) return null;
  if (configured.length === 1 && configured[0] === "ANTHROPIC_API_KEY") {
    legacyNotice();
    return {
      baseURL: "https://api.anthropic.com/v1",
      apiKey: env.ANTHROPIC_API_KEY!,
      format: "anthropic",
      model: env.LLM_MODEL ?? "claude-sonnet-5",
    };
  }

  throw new Error(
    `Ambiguous legacy LLM configuration (${configured.join(", ")}). Set LLM_API_BASE_URL + LLM_API_KEY + LLM_API_FORMAT, or set LLM_PROVIDER explicitly.`
  );
}

export function resolveModelConfig(env: NodeJS.ProcessEnv = process.env): ModelConfig {
  if (env.LLM_API_BASE_URL) {
    return {
      baseURL: env.LLM_API_BASE_URL,
      apiKey: env.LLM_API_KEY ?? "not-needed",
      format: parseFormat(env.LLM_API_FORMAT, "openai", "LLM_API_FORMAT"),
      model: env.LLM_MODEL ?? "",
    };
  }

  const legacy = legacyConfig(env);
  if (legacy) return legacy;

  throw new Error(
    "No LLM configured. Set LLM_API_BASE_URL + LLM_API_KEY + LLM_API_FORMAT + LLM_MODEL."
  );
}

export function resolveFallbackConfig(env: NodeJS.ProcessEnv = process.env): ModelConfig | null {
  if (!env.LLM_FALLBACK_API_BASE_URL) return null;
  return {
    baseURL: env.LLM_FALLBACK_API_BASE_URL,
    apiKey: env.LLM_FALLBACK_API_KEY ?? "not-needed",
    format: parseFormat(env.LLM_FALLBACK_API_FORMAT, "openai", "LLM_FALLBACK_API_FORMAT"),
    model: env.LLM_FALLBACK_MODEL ?? "",
  };
}

// Any OpenAI-compatible endpoint exposes GET /v1/models.
// Cache discovery per base URL for a short TTL — avoids a discovery
// round-trip on every single agent turn, while still noticing within a
// session that the user swapped which model (e.g. via llama-swap) has
// loaded (a process-lifetime cache would never see that again).
const DISCOVERY_TTL_MS = 60_000;
const discoveryCache = new Map<string, { promise: Promise<string>; expiresAt: number }>();

/**
 * Auto-discover the model id from an OpenAI-compatible /v1/models endpoint.
 * Prefers a model reported as "loaded" (e.g. by llama-swap); falls back to
 * the first listed. Results are cached per URL with a 60s TTL so model
 * swaps are noticed within a session.
 */
export async function discoverLlamaCppModel(baseURL: string): Promise<string> {
  const url = normalizeV1(baseURL);
  const cached = discoveryCache.get(url);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.promise;
  }
  const promise = (async () => {
    const res = await fetch(`${url}/models`);
    if (!res.ok) {
      throw new Error(`Model discovery failed: ${res.status} at ${url}/models`);
    }
    const body = (await res.json()) as {
      data?: { id: string; status?: { value?: string } }[];
    };
    const models = body.data ?? [];
    if (models.length === 0) {
      throw new Error(`No models listed at ${url}/models`);
    }
    const loaded = models.find((m) => m.status?.value === "loaded");
    return (loaded ?? models[0]).id;
  })();
  discoveryCache.set(url, { promise, expiresAt: Date.now() + DISCOVERY_TTL_MS });
  // Don't cache failures — the server may just be starting up.
  promise.catch(() => discoveryCache.delete(url));
  return promise;
}

export async function createModel(cfg: ModelConfig): Promise<ResolvedLanguageModel> {
  let model = cfg.model;
  if (!model) {
    if (cfg.format === "openai") {
      try {
        model = await discoverLlamaCppModel(cfg.baseURL);
      } catch {
        throw new Error("LLM_MODEL is required for this endpoint.");
      }
    } else {
      throw new Error("LLM_MODEL is required for this endpoint.");
    }
  }

  switch (cfg.format) {
    case "anthropic":
      return createAnthropic({ baseURL: cfg.baseURL, apiKey: cfg.apiKey })(model) as ResolvedLanguageModel;
    case "openai":
      return createOpenAICompatible({
        name: "custom",
        baseURL: normalizeV1(cfg.baseURL),
        apiKey: cfg.apiKey,
        fetch: createLlmFetch(),
        transformRequestBody: (args) => applyOpenAiRequestBody(args),
      })(model) as ResolvedLanguageModel;
  }
}
