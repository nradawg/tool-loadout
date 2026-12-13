import {
  LoadoutError,
  type EpochEntry,
  type LoadoutEpoch,
  type NormalizedSpec,
} from './types.js';

/**
 * Prefix arithmetic: what the provider's cache can still match, and how to
 * order a rebuilt block so that as much of it as possible survives.
 *
 * The whole file exists because "the block changed" and "the cache is gone"
 * are not the same statement. A block that changed only at its tail is still
 * cached up to the old tail. A block that dropped its third tool is cached
 * up to its second. Treating a rebuild as a total loss overcharges by exactly
 * the amount that careful ordering would have saved, and reporting a rebuild
 * as free undercharges by the whole block.
 */

/** Deterministic ordering key for names with no other reason to be ordered. */
export function byName(a: string, b: string): number {
  // Code unit order, not localeCompare. The block order has to be identical
  // on every machine that serves this conversation, and localeCompare is
  // locale dependent, so a request served from a differently configured host
  // would reorder the block and miss a cache that was otherwise valid.
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Length of the leading run the cache can still match.
 *
 * Name, revision, and token count all have to agree. Name alone is the
 * comparison the obvious implementation makes, and it reports a hit for a
 * block whose third tool has a rewritten description, which the provider will
 * not honour because the bytes differ.
 */
export function sharedPrefixLength(
  previous: readonly EpochEntry[],
  next: readonly string[],
  index: ReadonlyMap<string, NormalizedSpec>,
): number {
  const limit = Math.min(previous.length, next.length);
  let shared = 0;
  while (shared < limit) {
    const before = previous[shared];
    const afterName = next[shared];
    if (before === undefined || afterName === undefined) break;
    if (before.name !== afterName) break;
    const spec = index.get(afterName);
    if (spec === undefined) break;
    if (spec.revision !== before.revision) break;
    if (spec.tokens !== before.tokens) break;
    shared++;
  }
  return shared;
}

/** Cost of the leading run identified by `sharedPrefixLength`. */
export function prefixTokens(previous: readonly EpochEntry[], shared: number): number {
  let total = 0;
  for (let i = 0; i < shared && i < previous.length; i++) {
    const entry = previous[i];
    if (entry !== undefined) total += entry.tokens;
  }
  return total;
}

/**
 * Order a rebuilt block so the surviving prefix is as long as it can be.
 *
 * The survivors are a set, so their order is ours to choose, and the choice is
 * worth real tokens. Sorting the whole thing by name reads as the tidy option
 * and is the expensive one: it moves the first surviving tool out of position
 * one whenever the alphabet disagrees with the old order, and the cache is
 * then matched to zero.
 *
 * The rule is:
 *   1. Keep the longest leading run of the old order whose members all
 *      survive. That run is matched by the cache for free.
 *   2. Append the remaining survivors in their old relative order. They are
 *      being rewritten either way, and preserving relative order costs
 *      nothing while keeping the diff small for anyone reading it.
 *   3. Append the newly admitted tools last, mandatory ones first, then the
 *      rest by rank when `ranks` is given.
 *
 * Step three is the speculative half and is deliberately weak: a pinned tool
 * is the least likely thing to ever be released, so placing it early makes the
 * next rebuild's surviving run longer. The same guess orders the optional
 * tools: the tier the caller wanted most is the one most likely to be called
 * and pinned, so it goes ahead of the tier that was only just affordable.
 * Sorting them by name instead puts a rank 2 `calendar` in front of a rank 1
 * `search`, and the next rebuild that drops `calendar` then reuses nothing.
 * It is a guess about future turns, so it only ever breaks ties that steps one
 * and two left open. Tools without a rank (dependencies) go last, by name.
 */
export function orderRebuiltBlock(
  previousOrder: readonly string[],
  survivors: ReadonlySet<string>,
  additions: ReadonlySet<string>,
  mandatory: ReadonlySet<string>,
  ranks?: ReadonlyMap<string, number>,
): string[] {
  const order: string[] = [];
  const placed = new Set<string>();

  let runLength = 0;
  while (runLength < previousOrder.length) {
    const name = previousOrder[runLength];
    if (name === undefined || !survivors.has(name)) break;
    runLength++;
  }

  for (let i = 0; i < runLength; i++) {
    const name = previousOrder[i];
    if (name === undefined) continue;
    order.push(name);
    placed.add(name);
  }

  for (let i = runLength; i < previousOrder.length; i++) {
    const name = previousOrder[i];
    if (name === undefined || placed.has(name) || !survivors.has(name)) continue;
    order.push(name);
    placed.add(name);
  }

  const fresh = [...additions].filter((name) => !placed.has(name));
  const pinnedFirst = fresh.filter((name) => mandatory.has(name)).sort(byName);
  const rankOf = (name: string): number => ranks?.get(name) ?? Number.POSITIVE_INFINITY;
  const rest = fresh
    .filter((name) => !mandatory.has(name))
    .sort((a, b) => {
      const left = rankOf(a);
      const right = rankOf(b);
      return left === right ? byName(a, b) : left < right ? -1 : 1;
    });
  order.push(...pinnedFirst, ...rest);

  return order;
}

/**
 * Validate an epoch handed back from a previous turn.
 *
 * An epoch is a serialization order, not a set, and the two most damaging ways
 * to corrupt one are to sort it and to deduplicate it wrongly. Neither is
 * detectable from the resulting plan, so both are checked here.
 */
export function validateEpoch(epoch: LoadoutEpoch): void {
  if (typeof epoch !== 'object' || epoch === null) {
    throw new LoadoutError(
      'The epoch must be the object returned as `plan.epoch` by the previous turn, or null on the first turn.',
      'badConfig',
    );
  }
  if (!Number.isInteger(epoch.id) || epoch.id < 0) {
    throw new LoadoutError(
      `The epoch id is ${String(epoch.id)}, which is not a non-negative integer. The id is how a caller tells one run of cache-compatible turns from the next, so it has to be the value this module produced rather than a reconstructed one.`,
      'badConfig',
    );
  }
  if (!Array.isArray(epoch.entries)) {
    throw new LoadoutError(
      'The epoch entries must be an array in serialization order. It is not a set: the order is the order the tool schemas were written into the request, and rebuilding it from a set throws the cached prefix away.',
      'badConfig',
    );
  }
  const seen = new Set<string>();
  for (let i = 0; i < epoch.entries.length; i++) {
    const entry = epoch.entries[i];
    if (entry === undefined || typeof entry !== 'object') {
      throw new LoadoutError(
        `Epoch entry at position ${i} is not an object with name, revision, and tokens.`,
        'badConfig',
      );
    }
    if (typeof entry.name !== 'string' || entry.name.length === 0) {
      throw new LoadoutError(
        `Epoch entry at position ${i} has no name, so there is no way to tell whether the catalog still offers it.`,
        'badConfig',
      );
    }
    if (typeof entry.revision !== 'string') {
      throw new LoadoutError(
        `Epoch entry "${entry.name}" has a revision that is not a string. It is compared for equality against the catalog revision to decide whether the cached bytes still match.`,
        'badConfig',
      );
    }
    if (!Number.isInteger(entry.tokens) || entry.tokens < 0) {
      throw new LoadoutError(
        `Epoch entry "${entry.name}" has tokens set to ${String(entry.tokens)}, which is not a non-negative integer.`,
        'badConfig',
      );
    }
    if (seen.has(entry.name)) {
      throw new LoadoutError(
        `The epoch lists "${entry.name}" twice. A tool block that serializes the same tool at two positions is already something the provider may reject, and this module cannot tell which of the two positions the cached prefix ran through. Rebuild the epoch from a plan rather than by hand.`,
        'badConfig',
      );
    }
    seen.add(entry.name);
  }
}

/** Turn a finished order into the epoch to hand to the next turn. */
export function toEpoch(
  id: number,
  order: readonly string[],
  index: ReadonlyMap<string, NormalizedSpec>,
): LoadoutEpoch {
  const entries: EpochEntry[] = [];
  for (const name of order) {
    const spec = index.get(name);
    if (spec === undefined) {
      throw new LoadoutError(
        `Cannot record "${name}" in the epoch because it is not in the catalog.`,
        'unknownTool',
      );
    }
    entries.push({ name: spec.name, revision: spec.revision, tokens: spec.tokens });
  }
  return { id, entries };
}
