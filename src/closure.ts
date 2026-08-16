import { LoadoutError, type NormalizedSpec, type ToolSpec } from './types.js';

/**
 * Catalog validation and the reachability closure over `requires`.
 *
 * The closure is the part of the module that has to be right before anything
 * else can be. A budget decision made against a tool's own token count is a
 * decision made against the wrong number whenever that tool has dependencies,
 * and the error does not show up as an overflow. It shows up as a loadout that
 * was admitted on the strength of one number and then costs another.
 */

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Validate the catalog and index it by name.
 *
 * Everything here is rejected eagerly rather than tolerated, because a catalog
 * is usually generated (from decorators, from an OpenAPI document, from an MCP
 * server listing) and a generated catalog with a broken edge in it will
 * otherwise produce a plan that looks fine and is short one tool.
 */
export function indexCatalog(catalog: readonly ToolSpec[]): Map<string, NormalizedSpec> {
  if (!Array.isArray(catalog)) {
    throw new LoadoutError(
      'The catalog must be an array of tool specs. Nothing can be planned without knowing which tools exist and what each one costs, so there is no useful empty-ish fallback to substitute here.',
      'badConfig',
    );
  }

  const index = new Map<string, NormalizedSpec>();

  for (let i = 0; i < catalog.length; i++) {
    const spec = catalog[i];
    if (spec === undefined || typeof spec !== 'object') {
      throw new LoadoutError(
        `Catalog entry at position ${i} is not an object. Every entry needs at least a name and a token count so the planner can decide whether it fits.`,
        'badConfig',
      );
    }
    if (typeof spec.name !== 'string' || spec.name.length === 0) {
      throw new LoadoutError(
        `Catalog entry at position ${i} has no name. The name is the identity the model calls the tool by and the key this module uses to match a transcript reference to a schema, so an unnamed entry cannot be pinned, ranked, or reported on.`,
        'badConfig',
      );
    }
    if (!isCount(spec.tokens)) {
      throw new LoadoutError(
        `Tool "${spec.name}" has tokens set to ${String(spec.tokens)}, which is not a non-negative integer. Token counts feed every budget comparison in this module, and a NaN silently makes every comparison false, so a broken count would present itself as a loadout that never grows. Count the serialized schema with the provider's tokenizer and pass that integer.`,
        'badConfig',
      );
    }
    if (spec.revision !== undefined && typeof spec.revision !== 'string') {
      throw new LoadoutError(
        `Tool "${spec.name}" has a revision that is not a string. The revision is compared for equality against the revision recorded in the active epoch, so it needs to be a stable opaque string such as a hash of the serialized schema.`,
        'badConfig',
      );
    }
    if (index.has(spec.name)) {
      throw new LoadoutError(
        `The catalog lists "${spec.name}" more than once. Two schemas under one name is not something this module can resolve by picking one, because the model has a single name to call and the two entries may differ in cost, in parameters, or in dependencies. Deduplicate the catalog before planning.`,
        'duplicateTool',
      );
    }

    const requires: string[] = [];
    if (spec.requires !== undefined) {
      if (!Array.isArray(spec.requires)) {
        throw new LoadoutError(
          `Tool "${spec.name}" has a requires field that is not an array of tool names.`,
          'badConfig',
        );
      }
      for (const dep of spec.requires) {
        if (typeof dep !== 'string' || dep.length === 0) {
          throw new LoadoutError(
            `Tool "${spec.name}" lists a dependency that is not a non-empty tool name. Each entry in requires must be the name of another tool in the same catalog.`,
            'badConfig',
          );
        }
        // A self edge is a no-op rather than an error. Generated catalogs
        // produce them when a tool's own name leaks into its dependency list,
        // and dropping it changes nothing about the resulting closure.
        if (dep !== spec.name && !requires.includes(dep)) requires.push(dep);
      }
    }

    index.set(spec.name, {
      name: spec.name,
      tokens: spec.tokens,
      revision: spec.revision ?? '',
      requires,
    });
  }

  // Edges are checked in a second pass so that forward references are legal.
  // A catalog is often written in dependency order, but it is just as often
  // written in alphabetical order, and neither should be a validation failure.
  for (const spec of index.values()) {
    for (const dep of spec.requires) {
      if (!index.has(dep)) {
        throw new LoadoutError(
          `Tool "${spec.name}" requires "${dep}", which is not in the catalog. Admitting "${spec.name}" would offer the model a tool whose stated prerequisite it can never call, which is the same broken half-a-capability the requires edge was declared to prevent. Add "${dep}" to the catalog or remove the edge.`,
          'unknownTool',
        );
      }
    }
  }

  return index;
}

/**
 * Every tool that must be present given `seeds`, mapped to the tool that
 * pulled it in (null for the seeds themselves).
 *
 * Written as a worklist rather than as recursion. `a requires b` and
 * `b requires a` is an ordinary catalog shape for paired operations, and the
 * obvious recursive walk does not terminate on it. A worklist with a visited
 * set reaches the same fixpoint and stops.
 */
export function toolClosure(
  index: ReadonlyMap<string, NormalizedSpec>,
  seeds: Iterable<string>,
): Map<string, string | null> {
  const found = new Map<string, string | null>();
  const queue: string[] = [];

  for (const seed of seeds) {
    if (!index.has(seed)) {
      throw new LoadoutError(
        `Cannot take the closure of "${seed}" because it is not in the catalog. This is an internal invariant of the planner: every name reaching the closure has already been checked against the catalog, so seeing it here means a name was introduced without validation.`,
        'unknownTool',
      );
    }
    // A seed reached earlier as a dependency is promoted to a seed, because
    // "you asked for this" outranks "something else needed it" when the plan
    // explains itself later.
    found.set(seed, null);
    queue.push(seed);
  }

  while (queue.length > 0) {
    const name = queue.pop();
    if (name === undefined) break;
    const spec = index.get(name);
    if (spec === undefined) continue;
    for (const dep of spec.requires) {
      if (found.has(dep)) continue;
      found.set(dep, name);
      queue.push(dep);
    }
  }

  return found;
}

/** Sum of token costs for a set of names, with no framing included. */
export function sumTokens(
  index: ReadonlyMap<string, NormalizedSpec>,
  names: Iterable<string>,
): number {
  let total = 0;
  for (const name of names) {
    const spec = index.get(name);
    if (spec === undefined) {
      throw new LoadoutError(
        `Cannot price "${name}" because it is not in the catalog.`,
        'unknownTool',
      );
    }
    total += spec.tokens;
  }
  return total;
}

/**
 * What the block would cost if `additions` joined `base`, closure included.
 *
 * This is the number the admission loop compares against the budget, and it is
 * the number the naive implementation gets wrong. Checking `spec.tokens`
 * against the remaining headroom prices a tool as if it travelled alone, so a
 * 30 token report tool that requires a 200 token database client is admitted
 * into 50 tokens of headroom and the block ends up 180 tokens over.
 */
export function closureCost(
  index: ReadonlyMap<string, NormalizedSpec>,
  base: ReadonlySet<string>,
  additions: Iterable<string>,
  blockOverhead: number,
): { set: Set<string>; tokens: number } {
  const seeds = new Set<string>(base);
  for (const name of additions) seeds.add(name);
  const closed = toolClosure(index, seeds);
  const set = new Set(closed.keys());
  return { set, tokens: blockOverhead + sumTokens(index, set) };
}
