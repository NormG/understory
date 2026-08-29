export * from "./types.js";
export { parseDoc, serializeDoc, hasNonEmptyType } from "./frontmatter.js";
export { Bundle, BundleError, replaceSection, appendParagraph, replaceUnique } from "./bundle.js";
export type { WalkOptions } from "./bundle.js";
export {
  PRIVATE_DIR,
  PRIVATE_PREFIX,
  LOCKED_MESSAGE,
  isPrivatePath,
  remapToPrivatePath,
  configuredPrivateKey,
  unlockPrivateBox,
  isPrivateNote,
  privateConceptTitle,
} from "./private-box.js";
export { regenerateIndex, regenerateIndexChain, pruneEmptyDirs } from "./indexer.js";
export { appendLog, readLog } from "./logger.js";
export { searchBundle, listTypes, type SearchOptions } from "./search.js";
export { validateBundle } from "./validate.js";
export { lintBundle } from "./lint.js";
export type { LintReport, LintFinding, BrokenLink } from "./lint.js";
export { buildGraph, scanGraph } from "./graph.js";
export type { GraphData, GraphNode, GraphEdge } from "./graph.js";
export { withBundleLock } from "./bundle-lock.js";
export { KnowledgeBase, type KnowledgeBaseOptions } from "./knowledge-base.js";
