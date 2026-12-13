/**
 * tool-loadout: choose which tool schemas to send this turn without orphaning
 * a call the transcript already made and without silently throwing away the
 * cached prefix.
 *
 * Selecting tools per turn looks like a ranking problem. Sort the catalog by
 * relevance, take tools until the budget runs out, send them. That is a few
 * lines and it is wrong in two directions at once.
 *
 * THE FIRST DIRECTION IS BACKWARD, INTO THE TRANSCRIPT.
 *
 * The conversation already contains calls. If turn 4 called `db.query` and got
 * a result, and turn 5 drops `db.query` from the tool block because the router
 * ranked it low, the model is now looking at a transcript where a tool it used
 * successfully is no longer offered. It does not read that as a budget
 * decision. It reads it as the capability having been withdrawn, and it
 * re-plans: it apologises for the tool being unavailable, or it retries
 * through a worse route, or it asks the user to do the thing by hand. That is
 * strictly worse than never having offered `db.query` at all, because the
 * transcript now carries evidence that the tool worked, and the model has to
 * reconcile two facts that contradict each other.
 *
 * So the tools named by surviving messages are pinned, and the closure over
 * `requires` is pinned with them. Not preferred: pinned. If the pinned set
 * does not fit the budget, this module refuses rather than picking a victim.
 *
 * THE SECOND DIRECTION IS FORWARD, INTO THE CACHE.
 *
 * The tool block is serialized ahead of the messages, so it is part of the
 * prefix the provider caches. Appending a tool at the tail leaves every
 * earlier byte alone and the cache still matches up to the old tail. Removing
 * a tool, reordering two, or editing one schema invalidates the cache from
 * that position onward, and the whole block has to be written again. Within
 * one epoch, therefore, the block can only grow.
 *
 * THE TWO COLLIDE, AND THAT COLLISION IS THE POINT OF THIS MODULE.
 *
 * Monotone growth plus a fixed ceiling means the loadout eventually fills with
 * tools that were relevant three turns ago and are dead weight now, and they
 * cannot be removed without paying for a full cache write. When the router
 * then asks for something new, there are exactly two legal outcomes:
 *
 *   pay for the write and rebuild the block, or
 *   go without the capability this turn.
 *
 * Those two are priced in different units. A cache write is tokens and
 * latency, and you know what that costs. A missing capability is a worse
 * answer, a retry, or a user who does not get what they asked for, and nothing
 * inside a library knows what that costs. So the obvious implementation does
 * not weigh them at all. It sorts, it takes what fits, and the capability that
 * gets dropped is whichever tool happened to sort last, decided by a
 * comparator that was written to break ties, not to make policy.
 *
 * `planLoadout` refuses. When the fork is real it throws with both prices
 * named: the tokens a rebuild would write, the tier that staying would cost
 * you, and the tools the epoch is holding that a rebuild would release. Set
 * `onBudgetConflict` once you know which side you are on.
 *
 * Everything else follows from those three constraints:
 *
 *   Tiers are admitted whole or not at all, because splitting a tier means
 *   choosing between two tools the caller called equally important.
 *
 *   Admission stops at the first tier that does not fit, rather than skipping
 *   ahead to a cheaper one, because a loadout whose contents depend on schema
 *   sizes is a loadout the caller cannot predict or correct.
 *
 *   A rebuilt block is ordered to preserve the longest leading run of the old
 *   one, because a rebuild is not automatically a total cache loss and sorting
 *   the survivors by name turns it into one.
 *
 *   `rank` is required on every candidate and is never inferred from array
 *   position, for the same reason the comparator is not allowed to make
 *   policy.
 */

export { planLoadout } from './plan.js';
export {
  catalogFromTools,
  referencesFromMessages,
  revisionOf,
  scanTranscript,
  toolName,
} from './adapters.js';
export type {
  CatalogFromToolsOptions,
  ToolCatalog,
  TranscriptScan,
  UnmatchedResult,
} from './adapters.js';
export { indexCatalog, toolClosure, closureCost, sumTokens } from './closure.js';
export {
  byName,
  orderRebuiltBlock,
  prefixTokens,
  sharedPrefixLength,
  toEpoch,
  validateEpoch,
} from './prefix.js';
export { LoadoutError } from './types.js';
export type {
  AdmissionReason,
  AdmittedTool,
  BudgetConflictPolicy,
  Candidate,
  DeferredTier,
  EpochEntry,
  LoadoutEpoch,
  LoadoutErrorCode,
  LoadoutInput,
  LoadoutPlan,
  NormalizedSpec,
  PlanKind,
  RebuildReason,
  ToolReference,
  ToolSpec,
} from './types.js';
