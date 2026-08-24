import { isDreamBusy } from "@understory/core";

export type LibrarianState = "awake" | "napping";

export interface LibrarianHealth {
  ok: true;
  librarian: LibrarianState;
  dreaming: boolean;
}

/**
 * Cheap desk signal. No LLM. Reads the same dream-busy marker stacks writes.
 */
export async function librarianHealth(
  env: NodeJS.ProcessEnv = process.env
): Promise<LibrarianHealth> {
  const dreaming = await isDreamBusy(env);
  return {
    ok: true,
    librarian: dreaming ? "napping" : "awake",
    dreaming,
  };
}
