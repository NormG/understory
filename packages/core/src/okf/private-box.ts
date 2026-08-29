import { createHash, timingSafeEqual } from "node:crypto";
import path from "node:path";

/** Bundle directory the public walk skips. Visible only when unlocked. */
export const PRIVATE_DIR = ".private";
export const PRIVATE_PREFIX = "/.private";
/** Desk answer when the key is missing or wrong. No existence leak beyond this word. */
export const LOCKED_MESSAGE = "Locked.";

export function isPrivatePath(bundlePath: string): boolean {
  const p = bundlePath.replace(/\\/g, "/");
  const withSlash = p.startsWith("/") ? p : `/${p}`;
  return withSlash === PRIVATE_PREFIX || withSlash.startsWith(`${PRIVATE_PREFIX}/`);
}

/** Map a public hint (or none) onto a path under `/.private/`. */
export function remapToPrivatePath(suggested?: string): string {
  if (!suggested || !suggested.trim()) return `${PRIVATE_PREFIX}/notes.md`;
  const cleaned = suggested.trim().replace(/\\/g, "/");
  const p = cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
  if (isPrivatePath(p)) return p;
  return `${PRIVATE_PREFIX}${p}`;
}

export function configuredPrivateKey(env: NodeJS.ProcessEnv = process.env): string {
  return (env.UNDERSTORY_PRIVATE_BOX_KEY ?? "").trim();
}

/**
 * Unlock the private box. Empty configured key means the box is closed
 * (never treat "unset" as open). Compare SHA-256 so length is not leaked.
 */
export function unlockPrivateBox(
  presented: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const expected = configuredPrivateKey(env);
  if (!expected || presented == null) return false;
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export function isPrivateNote(note: { private?: boolean; suggestedPath?: string }): boolean {
  return note.private === true || (note.suggestedPath != null && isPrivatePath(note.suggestedPath));
}

export function privateConceptTitle(bundlePath: string): string {
  return path.posix.basename(bundlePath, ".md");
}
