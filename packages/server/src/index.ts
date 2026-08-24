import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import { KnowledgeBase, resolveFallbackConfig, resolveModelConfig } from "@understory/core";
import { mcpRouter } from "./mcp/http.js";
import { browseRouter } from "./api/browse.js";
import { chatRouter } from "./api/chat.js";
import { bearerAuth } from "./auth.js";
import { startDreamer } from "./dreamer.js";
import { startClerkSweep } from "./clerk-sweep.js";
import { librarianHealth } from "./health.js";

const bundleRoot = process.env.BUNDLE_ROOT;
if (!bundleRoot) {
  console.error("BUNDLE_ROOT env var is required");
  process.exit(1);
}

const role = process.env.UNDERSTORY_ROLE ?? "all";
if (!["all", "desk", "clerk", "stacks"].includes(role)) {
  console.error(`UNDERSTORY_ROLE must be all|desk|clerk|stacks (got "${role}")`);
  process.exit(1);
}

const kb = new KnowledgeBase(bundleRoot, {
  gitAutocommit: process.env.GIT_AUTOCOMMIT === "true",
});

console.log(`[understory] role: ${roleLabel(role)}`);

if (role === "clerk") {
  startClerkSweep(kb, { keepProcessAlive: true });
} else if (role === "stacks") {
  requireLlm();
  startDreamer(kb, { keepProcessAlive: true });
} else {
  requireLlm();
  if (role !== "desk") {
    startClerkSweep(kb, { keepProcessAlive: false });
    startDreamer(kb);
  }
  listenHttp(kb);
}

function roleLabel(r: string): string {
  switch (r) {
    case "desk":
      return "desk (queries; mailbox drops go to the clerk)";
    case "clerk":
      return "mail clerk (clearing mailbox, no LLM)";
    case "stacks":
      return "stacks (putting books away)";
    default:
      return "all (desk + clerk + stacks in one process)";
  }
}

function requireLlm(): void {
  try {
    const primaryConfig = resolveModelConfig();
    console.log(
      `[understory] model: ${primaryConfig.format}:${primaryConfig.model || "auto"} @ ${primaryConfig.baseURL}`
    );
    const fallbackConfig = resolveFallbackConfig();
    if (fallbackConfig) {
      console.log(
        `[understory] fallback: ${fallbackConfig.format}:${fallbackConfig.model || "auto"} @ ${fallbackConfig.baseURL}`
      );
    }
  } catch (err) {
    console.error(`[understory] LLM configuration error: ${(err as Error).message}`);
    console.error("[understory] Set LLM_API_BASE_URL + LLM_API_KEY, or configure legacy env vars.");
    process.exit(1);
  }
}

function listenHttp(kb: KnowledgeBase): void {
  const app = express();
  app.use(
    cors({
      origin: true,
      exposedHeaders: ["Mcp-Session-Id"],
      allowedHeaders: [
        "Content-Type",
        "Accept",
        "Authorization",
        "Mcp-Session-Id",
        "Mcp-Protocol-Version",
        "Last-Event-ID",
      ],
      methods: ["GET", "POST", "DELETE", "OPTIONS"],
    })
  );
  app.use(express.json({ limit: "4mb" }));

  app.get("/health", async (_req, res) => {
    res.json(await librarianHealth());
  });

  const authToken = process.env.AUTH_TOKEN;
  if (authToken) {
    app.use(["/mcp", "/api"], bearerAuth(authToken));
    console.log("[understory] auth: bearer token required for /mcp and /api");
  } else {
    console.log("[understory] auth: disabled (set AUTH_TOKEN to protect /mcp and /api)");
  }

  app.use("/mcp", mcpRouter(kb));
  app.use("/api", browseRouter(kb));
  app.use("/api", chatRouter(kb));

  const webDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web/dist");
  if (existsSync(webDist)) {
    app.use(express.static(webDist));
    app.get(/^(?!\/(api|mcp|health)).*/, (_req, res) => {
      res.sendFile(path.join(webDist, "index.html"));
    });
  }

  const port = Number(process.env.PORT ?? 3800);
  app.listen(port, "0.0.0.0", () => {
    console.log(`understory serving bundle ${process.env.BUNDLE_ROOT} on :${port} (web + /api + /mcp)`);
  });
}
