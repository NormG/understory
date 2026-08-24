import { describe, expect, it } from "vitest";
import { MUTATION_NO_WRITE, finalizeMutationOutcome } from "../src/agent/agent.js";

describe("finalizeMutationOutcome", () => {
  it("fails when the model returned text and no write tool ran", () => {
    const outcome = finalizeMutationOutcome(
      new Set(),
      "LOG SUMMARY: Added [/infra/deploy.md] covering the setup.",
      1,
      "t1"
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain(MUTATION_NO_WRITE);
    expect(outcome.error).toContain("LOG SUMMARY");
  });

  it("succeeds when a write tool recorded a path", () => {
    const outcome = finalizeMutationOutcome(
      new Set(["/infra/deploy.md"]),
      "Added the librarian concept.",
      2,
      "t2"
    );
    expect(outcome).toEqual({
      ok: true,
      result: {
        summary: "Added the librarian concept.",
        filesChanged: ["/infra/deploy.md"],
        steps: 2,
        traceId: "t2",
      },
    });
  });
});
