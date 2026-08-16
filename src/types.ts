/**
 * Shared vocabulary for the planner.
 *
 * Two ideas carry the whole module and both live here as data rather than as
 * behaviour, so that a caller can inspect a plan and see exactly why it looks
 * the way it does.
 *
 * The first is the EPOCH. A tool block sits in front of the messages in a
 * request, so it is part of whatever prefix the provider caches. Appending to
 * the tail of that block leaves the earlier bytes untouched and the cache
 * still matches up to the old tail. Removing a tool, reordering two tools, or
 * changing one tool's schema invalidates the cache from that position onward.
 * An epoch is one run of turns over which the block has only ever grown at
 * the tail, and its id changes exactly when that run is broken.
 *
 * The second is the REASON. Every admitted tool carries why it is present.
 * "pinned" and "dependency" are not preferences, they are constraints, and a
 * caller reading a plan needs to be able to tell a capability they asked for
 * from one that was dragged in by a `requires` edge they forgot about.
 */

export type LoadoutErrorCode =
  /** An input value is missing, malformed, or outside its legal range. */
  | 'badConfig'
  /** The catalog lists the same tool name twice. */
  | 'duplicateTool'
  /** Something names a tool the catalog does not define. */
  | 'unknownTool'
  /** A surviving message calls a tool the catalog no longer defines. */
  | 'orphanedReference'
  /** The same candidate was given two different ranks in one turn. */
  | 'conflictingRank'
  /** The mandatory part of the loadout does not fit the budget at all. */
  | 'pinnedTooLarge'
  /** A tool the transcript already called changed schema mid-conversation. */
  | 'revisionDrift'
  /** A tool kept its revision but changed token cost, so one of them is lying. */
  | 'schemaDrift'
  /** Growing the loadout requires either a cache write or a lost capability. */
  | 'budgetConflict';

export class LoadoutError extends Error {
  constructor(
    message: string,
    readonly code: LoadoutErrorCode,
  ) {
    super(message);
    this.name = 'LoadoutError';
  }
}

/** One tool schema as it will be serialized into the request. */
export interface ToolSpec {
  /** Unique within the catalog. This is the identity the model calls by. */
  name: string;
  /**
   * Cost of this tool's serialized schema, from the provider's tokenizer.
   *
   * There is no estimator here on purpose. A tool block is charged on every
   * single request in the conversation, so an estimate that is 15 percent low
   * is 15 percent low forever, and the first symptom is a rejected request
   * rather than a slightly wrong number.
   */
  tokens: number;
  /**
   * An opaque identity for the schema body. Any change to the description,
   * the parameter shape, or the enum values should change this.
   *
   * Two tools with the same name and different revisions are different bytes
   * in the prefix, so the cache breaks at that position even though the name
   * sequence is unchanged. Comparing names alone is the single easiest way to
   * report a cache hit that the provider will not honour.
   */
  revision?: string;
  /**
   * Tools that must be in the loadout whenever this one is.
   *
   * This is for real coupling, not for grouping: a tool that consumes a handle
   * another tool produces, or a `commit` that is meaningless without its
   * `begin`. Offering half of such a pair is worse than offering neither,
   * because the model plans a two-step sequence and then finds the second step
   * missing.
   *
   * Cycles are legal. A `begin` and `commit` pair that require each other is
   * an ordinary catalog, and the closure treats it as one unit.
   */
  requires?: readonly string[];
}

/** A tool call that still exists in the transcript being sent this turn. */
export interface ToolReference {
  tool: string;
  /** Index of the surviving message holding the call, used in error text. */
  messageIndex: number;
}

/** One entry in this turn's wish list, from whatever router or retriever ranks tools. */
export interface Candidate {
  name: string;
  /**
   * Lower is more wanted. Equal ranks form one tier and are admitted or
   * deferred together.
   *
   * Required, with no fallback to array position. Array position is an
   * accident of how the caller built the list, and letting it decide which
   * capability survives a tight budget is the exact failure this module
   * exists to prevent.
   */
  rank: number;
}

/** One tool as it currently sits in the cached prefix. */
export interface EpochEntry {
  name: string;
  revision: string;
  tokens: number;
}

/**
 * The state handed from one turn to the next.
 *
 * `entries` is ordered, and the order is the serialization order of the tool
 * block. It is not a set and must not be sorted by the caller: sorting it
 * rewrites the prefix and throws away the cache.
 */
export interface LoadoutEpoch {
  id: number;
  entries: readonly EpochEntry[];
}

export type PlanKind =
  /** No previous epoch existed, so the whole block is new. */
  | 'initial'
  /** Byte-identical to the previous block. Nothing to write. */
  | 'unchanged'
  /** Previous block preserved exactly, new tools appended at the tail. */
  | 'extended'
  /** The previous block could not be preserved. The epoch id advances. */
  | 'rebuilt';

export type RebuildReason =
  /** There was no epoch to extend. */
  | 'noActiveEpoch'
  /** A tool in the epoch is no longer in the catalog, so it cannot be carried. */
  | 'catalogRemoval'
  /** A tool in the epoch changed schema, which breaks the prefix at its position. */
  | 'revisionDrift'
  /** A mandatory tool did not fit alongside everything the epoch was holding. */
  | 'pinnedDidNotFit'
  /** The epoch on its own is now over budget, which a pure append cannot fix. */
  | 'epochOverBudget'
  /** The caller chose to pay a cache write in order to admit another tier. */
  | 'budgetConflict';

export type AdmissionReason =
  /** A surviving message already calls this tool. Never droppable. */
  | 'pinned'
  /** This turn's wish list asked for it. */
  | 'candidate'
  /** Already in the epoch, kept because removing it would break the prefix. */
  | 'carried'
  /** Pulled in by a `requires` edge from something else in the loadout. */
  | 'dependency';

export interface AdmittedTool {
  name: string;
  tokens: number;
  reason: AdmissionReason;
  /** Set when `reason` is `candidate`. */
  rank?: number;
  /** Set when `reason` is `dependency`: the tool whose `requires` pulled it in. */
  requiredBy?: string;
}

/** A tier the budget could not take, reported so the loss is visible rather than silent. */
export interface DeferredTier {
  rank: number;
  tools: readonly string[];
  /** What the block would cost with this tier and its closure added. */
  closureTokens: number;
  /** Budget left at the point the tier was considered. */
  headroom: number;
}

export interface LoadoutPlan {
  kind: PlanKind;
  /** Pass this back as `epoch` on the next turn. */
  epoch: LoadoutEpoch;
  /** Serialization order of the tool block. Emit the schemas in exactly this order. */
  order: readonly string[];
  /** Total cost of the block, including `blockOverhead`. */
  blockTokens: number;
  /** Cost of the leading run that the provider's cache can still match. */
  reusedPrefixTokens: number;
  /** Cost that has to be written, which is `blockTokens` minus the reused run. */
  writtenTokens: number;
  /** `budget` minus `blockTokens`. */
  headroom: number;
  /** Tools that could not be dropped because a surviving message calls them. */
  pinned: readonly string[];
  admitted: readonly AdmittedTool[];
  /** Tools that were in the previous epoch and are not in this loadout. */
  released: readonly string[];
  deferred: readonly DeferredTier[];
  rebuildReason?: RebuildReason;
}

/**
 * What to do when growing the loadout would require breaking the epoch.
 *
 * `refuse` is the default because the two outcomes are priced in different
 * units. A cache write is money and latency now; a missing capability is a
 * worse answer, or a retry, or a user who does not get what they asked for.
 * Nothing inside this module knows the exchange rate.
 */
export type BudgetConflictPolicy = 'refuse' | 'rebuild' | 'keepEpoch';

export interface LoadoutInput {
  /** Every tool that could be offered. Order here is ignored. */
  catalog: readonly ToolSpec[];
  /**
   * Tool calls still present in the transcript you are about to send.
   *
   * Derive this from the transcript after your own compaction has run, not
   * before. A reference to a message you already evicted pins a tool for no
   * reason and eats budget that a live capability needed.
   */
  references?: readonly ToolReference[];
  /** This turn's ranked wish list. May be empty. */
  candidates?: readonly Candidate[];
  /** Maximum tokens the tool block may occupy, framing included. */
  budget: number;
  /**
   * Cost of the block framing itself, before any tool.
   *
   * Charged against the budget and never attached to a tool, because
   * attaching it to one would make it disappear the moment that tool was
   * released.
   */
  blockOverhead?: number;
  /** The plan returned last turn, or null on the first turn. */
  epoch?: LoadoutEpoch | null;
  onBudgetConflict?: BudgetConflictPolicy;
  /**
   * Permit a schema change to a tool the transcript already called.
   *
   * Off by default. The transcript contains arguments that validated against
   * the old schema, and the model will read the new schema as the description
   * of the call it already made.
   */
  allowPinnedRevisionDrift?: boolean;
}

/** Internal shape with the optional fields resolved. */
export interface NormalizedSpec {
  name: string;
  tokens: number;
  revision: string;
  requires: readonly string[];
}
