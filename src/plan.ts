import { closureCost, indexCatalog, sumTokens, toolClosure } from './closure.js';
import {
  byName,
  orderRebuiltBlock,
  prefixTokens,
  sharedPrefixLength,
  toEpoch,
  validateEpoch,
} from './prefix.js';
import {
  LoadoutError,
  type AdmittedTool,
  type BudgetConflictPolicy,
  type Candidate,
  type DeferredTier,
  type EpochEntry,
  type LoadoutInput,
  type LoadoutPlan,
  type NormalizedSpec,
  type PlanKind,
  type RebuildReason,
  type ToolReference,
} from './types.js';

/**
 * The planner.
 *
 * Three constraints meet here and any two of them are easy. All three at once
 * is the whole problem:
 *
 *   1. REACHABILITY. A tool named by a surviving message cannot be dropped.
 *      Not "should not": the model does not read a missing schema as a budget
 *      decision, it reads it as the capability having been withdrawn, and it
 *      re-plans around a tool it just used successfully. That is strictly
 *      worse than never having offered the tool, because the transcript now
 *      contains evidence that the tool worked.
 *
 *   2. MONOTONE GROWTH WITHIN AN EPOCH. The tool block sits in the cached
 *      prefix. It can grow at the tail for free. Any other edit invalidates
 *      the cache from the edit position onward, which means paying to write
 *      the whole block again.
 *
 *   3. THE BUDGET. The block has a ceiling.
 *
 * Constraints 2 and 3 collide the moment the loadout is full and the router
 * asks for something new. Growth is the only free move, growth is what the
 * budget forbids, and so the caller has to choose between paying for a cache
 * write and going without a capability this turn. The obvious implementation
 * never surfaces that choice. It sorts the candidates, takes tools while they
 * fit, and whatever landed past the cut is gone, so the decision gets made by
 * sort order and by the accident of which tool has the larger schema. This
 * module refuses instead, and names both prices.
 */

interface Tier {
  rank: number;
  tools: readonly string[];
}

interface Admission {
  set: Set<string>;
  tokens: number;
  tiersAdmitted: number;
  deferred: DeferredTier[];
}

function requireCount(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new LoadoutError(
      `The ${label} is ${String(value)}, which is not a non-negative integer. Every budget decision in this module is an integer comparison against it, and a fractional or NaN value makes those comparisons quietly meaningless rather than loudly wrong: a NaN budget rejects every tool including the mandatory ones, and a fractional one rounds differently than the provider does.`,
      'badConfig',
    );
  }
  return value;
}

/**
 * Walk the tiers in rank order, admitting each one whole or stopping.
 *
 * Admission is tier-monotone: the first tier that does not fit ends admission,
 * and nothing ranked below it is considered. That is a deliberate refusal to
 * be clever. The alternative, skipping an expensive tier and admitting a
 * cheaper one behind it, makes the contents of the loadout a function of
 * schema sizes rather than of the ranking the caller supplied, so the caller
 * cannot predict which capability they will get and cannot fix it by ranking
 * differently. Stopping at the first miss makes the loadout a prefix of the
 * caller's own ranking, which is the only shape they can reason about. If the
 * cheap tail is worth having, rank it higher.
 *
 * A tier is also all-or-nothing, which is what removes the last place an
 * arbitrary choice could hide. Splitting a tier means picking between two
 * tools the caller declared equally important, and there is no non-arbitrary
 * way to do that: the tool that wins is whichever one the sort happened to
 * place first.
 */
function admitTiers(
  index: ReadonlyMap<string, NormalizedSpec>,
  seeds: ReadonlySet<string>,
  tiers: readonly Tier[],
  budget: number,
  blockOverhead: number,
): Admission {
  let current = closureCost(index, new Set(), seeds, blockOverhead);
  let tiersAdmitted = 0;
  let blocked = false;
  const deferred: DeferredTier[] = [];

  for (const tier of tiers) {
    const probe = closureCost(index, current.set, tier.tools, blockOverhead);
    if (!blocked && probe.tokens <= budget) {
      current = probe;
      tiersAdmitted++;
      continue;
    }
    // Tiers past the cut are still priced and reported. A caller tuning a
    // budget needs to know that rank 4 was 20 tokens away and rank 5 was 900,
    // and a bare list of names does not tell them that.
    deferred.push({
      rank: tier.rank,
      tools: [...tier.tools],
      closureTokens: probe.tokens,
      headroom: budget - current.tokens,
    });
    blocked = true;
  }

  return { set: current.set, tokens: current.tokens, tiersAdmitted, deferred };
}

function normalizeReferences(
  references: readonly ToolReference[] | undefined,
  index: ReadonlyMap<string, NormalizedSpec>,
): Map<string, number> {
  const seeds = new Map<string, number>();
  if (references === undefined) return seeds;
  if (!Array.isArray(references)) {
    throw new LoadoutError(
      'The references must be an array of { tool, messageIndex } objects describing the tool calls still present in the transcript you are about to send.',
      'badConfig',
    );
  }

  for (let i = 0; i < references.length; i++) {
    const ref = references[i];
    if (ref === undefined || typeof ref !== 'object') {
      throw new LoadoutError(
        `Reference at position ${i} is not an object with a tool name and a message index.`,
        'badConfig',
      );
    }
    if (typeof ref.tool !== 'string' || ref.tool.length === 0) {
      throw new LoadoutError(
        `Reference at position ${i} has no tool name. The name is what ties a call in the transcript to a schema in the catalog, and without it the planner cannot tell which capability is load bearing.`,
        'badConfig',
      );
    }
    if (!Number.isInteger(ref.messageIndex) || ref.messageIndex < 0) {
      throw new LoadoutError(
        `Reference to "${ref.tool}" has messageIndex ${String(ref.messageIndex)}, which is not a non-negative integer. The index is quoted back in error messages so that a caller can find the exact message that is pinning a tool, and a placeholder value makes those messages useless.`,
        'badConfig',
      );
    }
    if (!index.has(ref.tool)) {
      throw new LoadoutError(
        `Message ${ref.messageIndex} calls "${ref.tool}", but "${ref.tool}" is not in the catalog. A call in the transcript with no matching schema in the request tells the model that a capability it already used successfully has been withdrawn, and it will re-plan around the absence instead of trusting the result it can still see. Either put the schema for "${ref.tool}" back in the catalog, or compact the transcript so that message ${ref.messageIndex} no longer survives and stop passing its reference.`,
        'orphanedReference',
      );
    }
    // First mention wins for the reported index: the earliest surviving call
    // is the one a caller has to remove to unpin the tool.
    if (!seeds.has(ref.tool)) seeds.set(ref.tool, ref.messageIndex);
  }

  return seeds;
}

function normalizeCandidates(
  candidates: readonly Candidate[] | undefined,
  index: ReadonlyMap<string, NormalizedSpec>,
): Map<string, number> {
  const ranks = new Map<string, number>();
  if (candidates === undefined) return ranks;
  if (!Array.isArray(candidates)) {
    throw new LoadoutError(
      'The candidates must be an array of { name, rank } objects. Rank is required on each one and is not inferred from array position.',
      'badConfig',
    );
  }

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (candidate === undefined || typeof candidate !== 'object') {
      throw new LoadoutError(
        `Candidate at position ${i} is not an object with a name and a rank.`,
        'badConfig',
      );
    }
    if (typeof candidate.name !== 'string' || candidate.name.length === 0) {
      throw new LoadoutError(`Candidate at position ${i} has no name.`, 'badConfig');
    }
    if (!Number.isInteger(candidate.rank)) {
      throw new LoadoutError(
        `Candidate "${candidate.name}" has rank ${String(candidate.rank)}, which is not an integer. Rank is required and is never inferred from array position, because array position is an accident of how the list was assembled and this module will not let an accident decide which capability survives a tight budget. Tiers are formed by exact equality, so raw floating point scores are also refused: two scores that are conceptually the same are often not equal bit for bit, which would split one tier into two on the strength of arithmetic noise. Convert your scores to dense integer ranks first.`,
        'badConfig',
      );
    }
    if (!index.has(candidate.name)) {
      throw new LoadoutError(
        `Candidate "${candidate.name}" at rank ${candidate.rank} is not in the catalog. The planner will not invent a schema or a token cost for it, because a tool admitted with a guessed cost is a tool that pushes the block over the real budget. Add it to the catalog or drop it from the candidate list.`,
        'unknownTool',
      );
    }
    const existing = ranks.get(candidate.name);
    if (existing !== undefined) {
      if (existing !== candidate.rank) {
        throw new LoadoutError(
          `Candidate "${candidate.name}" was given rank ${existing} and also rank ${candidate.rank} in the same turn. Rank decides which tier the tool lives in and therefore whether it is admitted whole with its neighbours or deferred with them, so picking one of the two would be this module choosing your policy for you. Merge the duplicates before planning.`,
          'conflictingRank',
        );
      }
      // An exact duplicate is not ambiguous, so it is simply ignored.
      continue;
    }
    ranks.set(candidate.name, candidate.rank);
  }

  return ranks;
}

function buildTiers(ranks: ReadonlyMap<string, number>): Tier[] {
  const buckets = new Map<number, string[]>();
  for (const [name, rank] of ranks) {
    const bucket = buckets.get(rank);
    if (bucket === undefined) buckets.set(rank, [name]);
    else bucket.push(name);
  }
  // Names inside a tier are sorted so that a caller who shuffles their
  // candidate array gets the identical plan back. Anything less makes the
  // serialized block order depend on list construction, which silently costs
  // a cache write on the next turn.
  return [...buckets.entries()]
    .map(([rank, tools]) => ({ rank, tools: tools.slice().sort(byName) }))
    .sort((a, b) => a.rank - b.rank);
}

function describe(names: Iterable<string>): string {
  const list = [...names];
  if (list.length === 0) return 'none';
  return list.map((n) => `"${n}"`).join(', ');
}

interface Materialized {
  kind: PlanKind;
  order: string[];
  blockTokens: number;
  reusedPrefixTokens: number;
  writtenTokens: number;
  released: string[];
}

function materialize(
  mode: 'keep' | 'rebuild',
  set: ReadonlySet<string>,
  previous: readonly EpochEntry[],
  hadEpoch: boolean,
  mandatory: ReadonlySet<string>,
  index: ReadonlyMap<string, NormalizedSpec>,
  blockOverhead: number,
  ranks: ReadonlyMap<string, number>,
): Materialized {
  const previousOrder = previous.map((entry) => entry.name);
  const previousNames = new Set(previousOrder);
  const survivors = new Set([...previousOrder].filter((name) => set.has(name)));
  const additions = new Set([...set].filter((name) => !previousNames.has(name)));
  const released = previousOrder.filter((name) => !set.has(name));

  const order =
    mode === 'keep'
      ? [...previousOrder, ...orderRebuiltBlock([], new Set(), additions, mandatory, ranks)]
      : orderRebuiltBlock(previousOrder, survivors, additions, mandatory, ranks);

  const blockTokens = blockOverhead + sumTokens(index, order);
  const shared = sharedPrefixLength(previous, order, index);
  const reusedRun = prefixTokens(previous, shared);

  const unchanged =
    mode === 'keep' && additions.size === 0 && shared === previous.length && shared === order.length;

  let kind: PlanKind;
  if (!hadEpoch) kind = 'initial';
  else if (unchanged) kind = 'unchanged';
  else if (mode === 'keep') kind = 'extended';
  else kind = 'rebuilt';

  // An unchanged block is the one case where the framing is cached too: the
  // bytes after the last tool are identical, so there is nothing to write.
  // Every other case charges the framing as written, because the closing half
  // of it sits behind the last tool and moves whenever the block does.
  const reusedPrefixTokens = unchanged ? blockTokens : reusedRun;
  const writtenTokens = blockTokens - reusedPrefixTokens;

  return { kind, order, blockTokens, reusedPrefixTokens, writtenTokens, released };
}

/**
 * Choose this turn's tool block.
 *
 * Throws `LoadoutError` rather than returning a degraded plan whenever the
 * inputs are ambiguous or the constraints cannot all be met. The one case that
 * is a policy question rather than a contradiction, growing the block past the
 * budget inside a live epoch, is controlled by `onBudgetConflict` and refuses
 * by default.
 */
export function planLoadout(input: LoadoutInput): LoadoutPlan {
  if (typeof input !== 'object' || input === null) {
    throw new LoadoutError(
      'planLoadout takes a single object with at least a catalog and a budget.',
      'badConfig',
    );
  }

  const index = indexCatalog(input.catalog);
  const budget = requireCount(input.budget, 'budget');
  const blockOverhead =
    input.blockOverhead === undefined ? 0 : requireCount(input.blockOverhead, 'blockOverhead');

  const policy: BudgetConflictPolicy = input.onBudgetConflict ?? 'refuse';
  if (policy !== 'refuse' && policy !== 'rebuild' && policy !== 'keepEpoch') {
    throw new LoadoutError(
      `onBudgetConflict is "${String(policy)}", which is not one of "refuse", "rebuild", or "keepEpoch". The value decides what happens when the only way to offer another capability is to pay for a full cache write, so an unrecognised setting is treated as a configuration mistake rather than as a request for the default.`,
      'badConfig',
    );
  }

  if (blockOverhead > budget) {
    throw new LoadoutError(
      `The tool block framing costs ${blockOverhead} tokens on its own, which is more than the whole budget of ${budget}. No loadout exists at this budget, not even an empty one. Raise the budget above ${blockOverhead} or move the framing cost out of the tool block accounting.`,
      'badConfig',
    );
  }

  const referenceSeeds = normalizeReferences(input.references, index);
  const candidateRanks = normalizeCandidates(input.candidates, index);
  const tiers = buildTiers(candidateRanks);

  const pinnedClosure = toolClosure(index, referenceSeeds.keys());
  const pinnedSet = new Set(pinnedClosure.keys());
  const pinnedTokens = blockOverhead + sumTokens(index, pinnedSet);

  if (pinnedTokens > budget) {
    const cited = [...referenceSeeds.entries()]
      .slice(0, 3)
      .map(([tool, msg]) => `"${tool}" at message ${msg}`)
      .join(', ');
    const dragged = [...pinnedSet].filter((n) => !referenceSeeds.has(n));
    const draggedNote =
      dragged.length === 0
        ? ''
        : ` ${dragged.length} of those tokens belong to tools nothing called directly (${describe(dragged)}), pulled in by requires edges.`;
    throw new LoadoutError(
      `The tools the surviving transcript already calls cost ${pinnedTokens} tokens with the block framing included, which is more than the budget of ${budget}. There is no legal loadout at this budget, because dropping any of them would tell the model that a capability it already used has been withdrawn.${draggedNote} Either raise the budget to at least ${pinnedTokens}, or compact the transcript so those calls stop surviving and pass the reduced reference list (${cited}).`,
      'pinnedTooLarge',
    );
  }

  const epoch = input.epoch ?? null;
  if (epoch !== null) validateEpoch(epoch);
  const previous: readonly EpochEntry[] = epoch === null ? [] : epoch.entries;

  // Work out whether the epoch can be carried at all before pricing anything.
  // A tool that left the catalog or changed its schema breaks the prefix at
  // its own position, so a pure append cannot repair it no matter how much
  // headroom is left.
  const removed: string[] = [];
  const drifted: string[] = [];
  for (const entry of previous) {
    const spec = index.get(entry.name);
    if (spec === undefined) {
      removed.push(entry.name);
      continue;
    }
    if (spec.revision !== entry.revision) {
      drifted.push(entry.name);
      continue;
    }
    if (spec.tokens !== entry.tokens) {
      throw new LoadoutError(
        `Tool "${entry.name}" is at revision "${entry.revision}" in both the active epoch and the catalog, but its token count changed from ${entry.tokens} to ${spec.tokens}. One of those two statements is false: either the schema was edited without bumping the revision, in which case the cached prefix no longer matches the bytes being sent, or the token counter is not deterministic, in which case no budget in this module means anything. Bump the revision when the schema changes, and count tokens with a pinned tokenizer version.`,
        'schemaDrift',
      );
    }
  }

  const driftedPinned = drifted.filter((name) => pinnedSet.has(name));
  if (driftedPinned.length > 0 && input.allowPinnedRevisionDrift !== true) {
    const first = driftedPinned[0] ?? '';
    const at = referenceSeeds.get(first);
    const where = at === undefined ? 'a surviving message' : `message ${at}`;
    throw new LoadoutError(
      `The schema for ${describe(driftedPinned)} changed while the transcript still contains calls to it (${where} calls "${first}"). The arguments in that call were produced against the old schema, and the model reading the new one will treat it as the description of the call it already made, so a renamed parameter or a narrowed enum turns a successful call into one that looks invalid in hindsight. Roll the change to the next conversation, or set allowPinnedRevisionDrift to true if you have checked that the recorded arguments still make sense under the new schema.`,
      'revisionDrift',
    );
  }

  let keepPossible = epoch !== null;
  let forcedReason: RebuildReason | undefined;
  if (epoch === null) {
    forcedReason = 'noActiveEpoch';
  } else if (removed.length > 0) {
    keepPossible = false;
    forcedReason = 'catalogRemoval';
  } else if (drifted.length > 0) {
    keepPossible = false;
    forcedReason = 'revisionDrift';
  }

  const carried = new Set(previous.map((entry) => entry.name));

  let keepAdmission: Admission | null = null;
  if (keepPossible) {
    const epochOnly = closureCost(index, new Set(), carried, blockOverhead);
    if (epochOnly.tokens > budget) {
      // The epoch was legal when it was built and is not legal now, which
      // happens when the budget shrinks or a requires edge is added. Appending
      // cannot help, so the epoch has to be abandoned.
      keepPossible = false;
      forcedReason = 'epochOverBudget';
    } else {
      const withPinned = closureCost(index, new Set(), [...carried, ...pinnedSet], blockOverhead);
      if (withPinned.tokens > budget) {
        // This is constraint 1 beating constraint 2 outright. The mandatory
        // tools are not optional and the stale ones cannot be removed inside
        // the epoch, so the epoch ends. There is no choice to offer here.
        keepPossible = false;
        forcedReason = 'pinnedDidNotFit';
      } else {
        keepAdmission = admitTiers(
          index,
          new Set([...carried, ...pinnedSet]),
          tiers,
          budget,
          blockOverhead,
        );
      }
    }
  }

  const rebuildAdmission = admitTiers(index, pinnedSet, tiers, budget, blockOverhead);

  let chosen: Admission;
  let mode: 'keep' | 'rebuild';
  let rebuildReason: RebuildReason | undefined;

  if (!keepPossible || keepAdmission === null) {
    chosen = rebuildAdmission;
    mode = 'rebuild';
    rebuildReason = forcedReason ?? 'noActiveEpoch';
  } else if (rebuildAdmission.tiersAdmitted > keepAdmission.tiersAdmitted) {
    // The fork. Both branches are legal and neither is cheaper in a unit this
    // module can see.
    if (policy === 'refuse') {
      const blockedTier = keepAdmission.deferred[0];
      // The right set to name is not "stale tools" but "tools a rebuilt block
      // would not include". They overlap most of the time and differ in the
      // case that matters: a tool the epoch is holding which this turn ranks
      // too low to survive a fresh build is exactly what the caller is being
      // asked to trade away, and calling it unwanted would be wrong.
      const wouldRelease = [...carried].filter((name) => !rebuildAdmission.set.has(name));
      const heldTokens = sumTokens(index, wouldRelease);
      const rebuildShape = materialize(
        'rebuild',
        rebuildAdmission.set,
        previous,
        true,
        pinnedSet,
        index,
        blockOverhead,
        candidateRanks,
      );
      const keepShape = materialize(
        'keep',
        keepAdmission.set,
        previous,
        true,
        pinnedSet,
        index,
        blockOverhead,
        candidateRanks,
      );
      const tierText =
        blockedTier === undefined
          ? 'the next tier'
          : `rank ${blockedTier.rank} (${describe(blockedTier.tools)})`;
      const gain = rebuildAdmission.tiersAdmitted - keepAdmission.tiersAdmitted;
      throw new LoadoutError(
        `Admitting ${tierText} needs ${blockedTier === undefined ? 'more' : String(blockedTier.closureTokens)} tokens against a budget of ${budget}, and epoch ${epoch === null ? 0 : epoch.id} is holding ${heldTokens} tokens of tools that a rebuilt block would not include (${describe(wouldRelease)}). Those tools cannot be dropped inside the epoch, because removing one rewrites the block from its position onward and the cached prefix stops matching there. Staying in the epoch writes ${keepShape.writtenTokens} tokens and offers ${gain} fewer ${gain === 1 ? 'tier' : 'tiers'}; rebuilding writes ${rebuildShape.writtenTokens} tokens and offers ${tierText}. There is no default because the two costs are in different units: one is cache spend you can price, the other is a capability the model will not have and a worse answer you cannot. Set onBudgetConflict to "rebuild" to pay for the write, to "keepEpoch" to accept the narrower loadout, or raise the budget to at least ${blockedTier === undefined ? budget + 1 : blockedTier.closureTokens}.`,
        'budgetConflict',
      );
    }
    if (policy === 'rebuild') {
      chosen = rebuildAdmission;
      mode = 'rebuild';
      rebuildReason = 'budgetConflict';
    } else {
      chosen = keepAdmission;
      mode = 'keep';
    }
  } else {
    // Rebuilding would not admit anything the epoch cannot already hold, so
    // paying for a cache write here would buy nothing this turn. The naive
    // implementation rebuilds whenever the ideal loadout differs from the
    // current one, which is most turns, and pays for it every time.
    chosen = keepAdmission;
    mode = 'keep';
  }

  const shape = materialize(
    mode,
    chosen.set,
    previous,
    epoch !== null,
    pinnedSet,
    index,
    blockOverhead,
    candidateRanks,
  );

  // Provenance for anything that is in the block without having been asked
  // for. Reading it out of the closure map would be wrong here, because every
  // member of the final set was a seed of that walk and would report itself as
  // requested. The honest answer is the first tool in block order that
  // declares the edge.
  const requiredByOf = new Map<string, string>();
  for (const name of shape.order) {
    const spec = index.get(name);
    if (spec === undefined) continue;
    for (const dep of spec.requires) {
      if (!requiredByOf.has(dep)) requiredByOf.set(dep, name);
    }
  }

  const admitted: AdmittedTool[] = shape.order.map((name) => {
    const spec = index.get(name);
    const tokens = spec === undefined ? 0 : spec.tokens;
    if (referenceSeeds.has(name)) return { name, tokens, reason: 'pinned' as const };
    const rank = candidateRanks.get(name);
    if (rank !== undefined) return { name, tokens, reason: 'candidate' as const, rank };
    if (mode === 'keep' && carried.has(name)) return { name, tokens, reason: 'carried' as const };
    const requiredBy = requiredByOf.get(name);
    return {
      name,
      tokens,
      reason: 'dependency' as const,
      ...(requiredBy === undefined ? {} : { requiredBy }),
    };
  });

  const nextEpochId = epoch === null ? 1 : mode === 'keep' ? epoch.id : epoch.id + 1;

  return {
    kind: shape.kind,
    epoch: toEpoch(nextEpochId, shape.order, index),
    order: shape.order,
    blockTokens: shape.blockTokens,
    reusedPrefixTokens: shape.reusedPrefixTokens,
    writtenTokens: shape.writtenTokens,
    headroom: budget - shape.blockTokens,
    pinned: [...pinnedSet].sort(byName),
    admitted,
    released: shape.released,
    deferred: chosen.deferred,
    ...(mode === 'rebuild' && rebuildReason !== undefined ? { rebuildReason } : {}),
  };
}
