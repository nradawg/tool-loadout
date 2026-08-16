import { describe, expect, it } from 'vitest';
import {
  LoadoutError,
  indexCatalog,
  planLoadout,
  sharedPrefixLength,
  toolClosure,
  validateEpoch,
  type Candidate,
  type LoadoutEpoch,
  type LoadoutPlan,
  type ToolSpec,
} from '../src/index.js';

function tool(name: string, tokens: number, extra: Partial<ToolSpec> = {}): ToolSpec {
  return { name, tokens, ...extra };
}

const basic: ToolSpec[] = [
  tool('alpha', 100),
  tool('bravo', 100),
  tool('charlie', 100),
  tool('delta', 100),
];

function ranks(entries: Array<[string, number]>): Candidate[] {
  return entries.map(([name, rank]) => ({ name, rank }));
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof LoadoutError) return err.code;
    return `not-a-LoadoutError:${String(err)}`;
  }
  return 'no-throw';
}

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return '';
}

/**
 * The implementation this module exists to be different from: rank the
 * candidates, take tools while they fit, ignore everything the transcript
 * already called.
 */
function naiveSelect(catalog: ToolSpec[], candidates: Candidate[], budget: number): string[] {
  const byRank = [...candidates].sort((a, b) => a.rank - b.rank);
  const picked: string[] = [];
  let used = 0;
  for (const candidate of byRank) {
    const spec = catalog.find((c) => c.name === candidate.name);
    if (spec === undefined) continue;
    if (used + spec.tokens <= budget) {
      picked.push(spec.name);
      used += spec.tokens;
    }
  }
  return picked.sort();
}

describe('catalog validation', () => {
  it('rejects a duplicated tool name', () => {
    expect(
      codeOf(() => planLoadout({ catalog: [tool('a', 1), tool('a', 2)], budget: 10 })),
    ).toBe('duplicateTool');
  });

  it('rejects an entry with no name', () => {
    expect(codeOf(() => planLoadout({ catalog: [{ name: '', tokens: 1 }], budget: 10 }))).toBe(
      'badConfig',
    );
  });

  it('rejects a NaN token count', () => {
    expect(codeOf(() => planLoadout({ catalog: [tool('a', NaN)], budget: 10 }))).toBe('badConfig');
  });

  it('rejects a negative token count', () => {
    expect(codeOf(() => planLoadout({ catalog: [tool('a', -5)], budget: 10 }))).toBe('badConfig');
  });

  it('rejects a fractional token count', () => {
    expect(codeOf(() => planLoadout({ catalog: [tool('a', 1.5)], budget: 10 }))).toBe('badConfig');
  });

  it('rejects a requires edge pointing at a tool that is not in the catalog', () => {
    expect(
      codeOf(() => planLoadout({ catalog: [tool('a', 1, { requires: ['ghost'] })], budget: 10 })),
    ).toBe('unknownTool');
  });

  it('rejects a requires field that is not an array', () => {
    const broken = { name: 'a', tokens: 1, requires: 'b' } as unknown as ToolSpec;
    expect(codeOf(() => planLoadout({ catalog: [broken], budget: 10 }))).toBe('badConfig');
  });

  it('rejects a non-string revision', () => {
    const broken = { name: 'a', tokens: 1, revision: 7 } as unknown as ToolSpec;
    expect(codeOf(() => planLoadout({ catalog: [broken], budget: 10 }))).toBe('badConfig');
  });

  it('rejects a catalog that is not an array', () => {
    const broken = { catalog: null, budget: 10 } as unknown as Parameters<typeof planLoadout>[0];
    expect(codeOf(() => planLoadout(broken))).toBe('badConfig');
  });

  it('treats a self edge as a no-op rather than an error', () => {
    const index = indexCatalog([tool('a', 1, { requires: ['a'] })]);
    expect(index.get('a')?.requires).toEqual([]);
  });

  it('allows a forward reference in requires', () => {
    const index = indexCatalog([tool('a', 1, { requires: ['b'] }), tool('b', 1)]);
    expect(index.get('a')?.requires).toEqual(['b']);
  });
});

describe('budget and option validation', () => {
  it('rejects a fractional budget', () => {
    expect(codeOf(() => planLoadout({ catalog: basic, budget: 10.5 }))).toBe('badConfig');
  });

  it('rejects a NaN budget', () => {
    expect(codeOf(() => planLoadout({ catalog: basic, budget: NaN }))).toBe('badConfig');
  });

  it('rejects block framing that costs more than the whole budget', () => {
    expect(codeOf(() => planLoadout({ catalog: basic, budget: 10, blockOverhead: 50 }))).toBe(
      'badConfig',
    );
  });

  it('rejects an unrecognised onBudgetConflict setting', () => {
    const input = {
      catalog: basic,
      budget: 500,
      onBudgetConflict: 'whatever',
    } as unknown as Parameters<typeof planLoadout>[0];
    expect(codeOf(() => planLoadout(input))).toBe('badConfig');
  });

  it('charges the block framing against the budget', () => {
    const blocked = planLoadout({
      catalog: basic,
      candidates: ranks([['alpha', 1]]),
      budget: 100,
      blockOverhead: 20,
    });
    expect(blocked.order).toEqual([]);
    expect(blocked.blockTokens).toBe(20);

    const fits = planLoadout({
      catalog: basic,
      candidates: ranks([['alpha', 1]]),
      budget: 120,
      blockOverhead: 20,
    });
    expect(fits.order).toEqual(['alpha']);
    expect(fits.blockTokens).toBe(120);
    expect(fits.headroom).toBe(0);
  });
});

describe('references pin what the transcript already called', () => {
  it('refuses when a surviving message calls a tool the catalog dropped', () => {
    const message = messageOf(() =>
      planLoadout({
        catalog: [tool('alpha', 10)],
        references: [{ tool: 'gone', messageIndex: 12 }],
        budget: 500,
      }),
    );
    expect(message).toContain('Message 12 calls "gone"');
    expect(message).toContain('withdrawn');
  });

  it('gives the orphaned reference its own error code', () => {
    expect(
      codeOf(() =>
        planLoadout({
          catalog: [tool('alpha', 10)],
          references: [{ tool: 'gone', messageIndex: 0 }],
          budget: 500,
        }),
      ),
    ).toBe('orphanedReference');
  });

  it('rejects a negative message index', () => {
    expect(
      codeOf(() =>
        planLoadout({
          catalog: basic,
          references: [{ tool: 'alpha', messageIndex: -1 }],
          budget: 500,
        }),
      ),
    ).toBe('badConfig');
  });

  it('rejects a reference with no tool name', () => {
    const broken = [{ tool: '', messageIndex: 1 }];
    expect(codeOf(() => planLoadout({ catalog: basic, references: broken, budget: 500 }))).toBe(
      'badConfig',
    );
  });

  it('keeps a referenced tool that nothing this turn ranked', () => {
    const plan = planLoadout({
      catalog: basic,
      references: [{ tool: 'delta', messageIndex: 3 }],
      candidates: ranks([['alpha', 1]]),
      budget: 500,
    });
    expect(plan.order).toContain('delta');
    expect(plan.admitted.find((a) => a.name === 'delta')?.reason).toBe('pinned');
  });

  it('keeps the referenced tool when the naive selector drops it for a ranked one', () => {
    const catalog = [tool('pinnedTool', 80), tool('hot', 80)];
    const candidates = ranks([['hot', 1]]);
    const plan = planLoadout({
      catalog,
      references: [{ tool: 'pinnedTool', messageIndex: 2 }],
      candidates,
      budget: 100,
    });
    expect(naiveSelect(catalog, candidates, 100)).toEqual(['hot']);
    expect(plan.order).toEqual(['pinnedTool']);
    expect(plan.deferred[0]?.tools).toEqual(['hot']);
  });

  it('pins the closure of a reference, not just the tool named', () => {
    const catalog = [tool('caller', 10, { requires: ['helper'] }), tool('helper', 40)];
    const plan = planLoadout({
      catalog,
      references: [{ tool: 'caller', messageIndex: 1 }],
      budget: 500,
    });
    expect(plan.pinned).toEqual(['caller', 'helper']);
    expect(plan.order).toContain('helper');
  });

  it('refuses when the mandatory set alone will not fit', () => {
    const message = messageOf(() =>
      planLoadout({
        catalog: [tool('p1', 80), tool('p2', 80)],
        references: [
          { tool: 'p1', messageIndex: 1 },
          { tool: 'p2', messageIndex: 4 },
        ],
        budget: 100,
      }),
    );
    expect(message).toContain('160 tokens');
    expect(message).toContain('budget of 100');
    expect(message).toContain('message 1');
  });

  it('names the dependencies dragged into an over-large mandatory set', () => {
    const message = messageOf(() =>
      planLoadout({
        catalog: [tool('caller', 10, { requires: ['heavy'] }), tool('heavy', 200)],
        references: [{ tool: 'caller', messageIndex: 1 }],
        budget: 100,
      }),
    );
    expect(message).toContain('"heavy"');
    expect(message).toContain('requires edges');
  });

  it('uses the pinnedTooLarge code for an impossible mandatory set', () => {
    expect(
      codeOf(() =>
        planLoadout({
          catalog: [tool('p1', 200)],
          references: [{ tool: 'p1', messageIndex: 0 }],
          budget: 100,
        }),
      ),
    ).toBe('pinnedTooLarge');
  });

  it('reports a tool that is both referenced and ranked as pinned', () => {
    const plan = planLoadout({
      catalog: basic,
      references: [{ tool: 'alpha', messageIndex: 0 }],
      candidates: ranks([['alpha', 1]]),
      budget: 500,
    });
    expect(plan.admitted.find((a) => a.name === 'alpha')?.reason).toBe('pinned');
  });
});

describe('candidate validation', () => {
  it('refuses a candidate that is not in the catalog', () => {
    expect(
      codeOf(() => planLoadout({ catalog: basic, candidates: ranks([['ghost', 1]]), budget: 500 })),
    ).toBe('unknownTool');
  });

  it('refuses a fractional rank', () => {
    const message = messageOf(() =>
      planLoadout({ catalog: basic, candidates: [{ name: 'alpha', rank: 0.5 }], budget: 500 }),
    );
    expect(message).toContain('dense integer ranks');
  });

  it('refuses a NaN rank', () => {
    expect(
      codeOf(() =>
        planLoadout({ catalog: basic, candidates: [{ name: 'alpha', rank: NaN }], budget: 500 }),
      ),
    ).toBe('badConfig');
  });

  it('refuses the same candidate at two different ranks', () => {
    expect(
      codeOf(() =>
        planLoadout({
          catalog: basic,
          candidates: ranks([
            ['alpha', 1],
            ['alpha', 3],
          ]),
          budget: 500,
        }),
      ),
    ).toBe('conflictingRank');
  });

  it('accepts an exact duplicate candidate without counting it twice', () => {
    const plan = planLoadout({
      catalog: basic,
      candidates: ranks([
        ['alpha', 1],
        ['alpha', 1],
      ]),
      budget: 500,
    });
    expect(plan.order).toEqual(['alpha']);
    expect(plan.blockTokens).toBe(100);
  });

  it('accepts negative ranks', () => {
    const plan = planLoadout({
      catalog: basic,
      candidates: ranks([
        ['alpha', -2],
        ['bravo', -1],
      ]),
      budget: 500,
    });
    expect(plan.order).toEqual(['alpha', 'bravo']);
  });

  it('does not infer rank from array position', () => {
    const plan = planLoadout({
      catalog: basic,
      candidates: ranks([
        ['charlie', 1],
        ['alpha', 1],
      ]),
      budget: 150,
    });
    // One tier of two, and it does not fit, so neither is admitted. A planner
    // that read position as rank would have taken charlie.
    expect(plan.order).toEqual([]);
    expect(plan.deferred[0]?.tools).toEqual(['alpha', 'charlie']);
  });
});

describe('reachability closure', () => {
  it('follows a transitive chain', () => {
    const plan = planLoadout({
      catalog: [
        tool('a', 10, { requires: ['b'] }),
        tool('b', 10, { requires: ['c'] }),
        tool('c', 10),
      ],
      candidates: ranks([['a', 1]]),
      budget: 500,
    });
    expect(plan.order.slice().sort()).toEqual(['a', 'b', 'c']);
  });

  it('terminates on a mutually required pair', () => {
    const plan = planLoadout({
      catalog: [tool('begin', 10, { requires: ['commit'] }), tool('commit', 10, { requires: ['begin'] })],
      candidates: ranks([['begin', 1]]),
      budget: 500,
    });
    expect(plan.blockTokens).toBe(20);
  });

  it('exposes the closure walk with cycles intact', () => {
    const index = indexCatalog([
      tool('begin', 1, { requires: ['commit'] }),
      tool('commit', 1, { requires: ['begin'] }),
    ]);
    const closed = toolClosure(index, ['begin']);
    expect([...closed.keys()].sort()).toEqual(['begin', 'commit']);
    expect(closed.get('begin')).toBeNull();
  });

  it('counts a diamond dependency once', () => {
    const plan = planLoadout({
      catalog: [
        tool('top', 10, { requires: ['left', 'right'] }),
        tool('left', 10, { requires: ['base'] }),
        tool('right', 10, { requires: ['base'] }),
        tool('base', 10),
      ],
      candidates: ranks([['top', 1]]),
      budget: 500,
    });
    expect(plan.blockTokens).toBe(40);
    expect(plan.order).toHaveLength(4);
  });

  it('prices a candidate by its closure, not by its own schema', () => {
    const catalog = [tool('report', 30, { requires: ['dbclient'] }), tool('dbclient', 200)];
    const candidates = ranks([['report', 1]]);
    // The naive check is `spec.tokens <= budget`, and 30 fits inside 100.
    expect(naiveSelect(catalog, candidates, 100)).toEqual(['report']);
    const plan = planLoadout({ catalog, candidates, budget: 100 });
    expect(plan.order).toEqual([]);
    expect(plan.deferred[0]?.closureTokens).toBe(230);
  });

  it('labels a dragged-in dependency and names what pulled it', () => {
    const plan = planLoadout({
      catalog: [tool('report', 30, { requires: ['dbclient'] }), tool('dbclient', 200)],
      candidates: ranks([['report', 1]]),
      budget: 500,
    });
    const dep = plan.admitted.find((a) => a.name === 'dbclient');
    expect(dep?.reason).toBe('dependency');
    expect(dep?.requiredBy).toBe('report');
  });
});

describe('tier admission', () => {
  it('stops at the first tier that does not fit instead of skipping to a cheaper one', () => {
    const catalog = [tool('big', 200), tool('small', 10)];
    const candidates = ranks([
      ['big', 1],
      ['small', 2],
    ]);
    expect(naiveSelect(catalog, candidates, 100)).toEqual(['small']);
    const plan = planLoadout({ catalog, candidates, budget: 100 });
    expect(plan.order).toEqual([]);
    expect(plan.deferred.map((d) => d.rank)).toEqual([1, 2]);
  });

  it('admits a tier whole or not at all', () => {
    const plan = planLoadout({
      catalog: [tool('x', 60), tool('y', 60)],
      candidates: ranks([
        ['x', 1],
        ['y', 1],
      ]),
      budget: 100,
    });
    expect(plan.order).toEqual([]);
  });

  it('reports headroom and closure cost for every deferred tier', () => {
    const plan = planLoadout({
      catalog: [tool('a', 40), tool('b', 200), tool('c', 300)],
      candidates: ranks([
        ['a', 1],
        ['b', 2],
        ['c', 3],
      ]),
      budget: 100,
    });
    expect(plan.order).toEqual(['a']);
    expect(plan.deferred).toEqual([
      { rank: 2, tools: ['b'], closureTokens: 240, headroom: 60 },
      { rank: 3, tools: ['c'], closureTokens: 340, headroom: 60 },
    ]);
  });

  it('admits tiers in rank order regardless of candidate array order', () => {
    const plan = planLoadout({
      catalog: basic,
      candidates: ranks([
        ['delta', 3],
        ['alpha', 1],
        ['charlie', 2],
      ]),
      budget: 250,
    });
    expect(plan.order).toEqual(['alpha', 'charlie']);
  });
});

describe('the first turn', () => {
  it('builds an initial block and opens epoch 1', () => {
    const plan = planLoadout({
      catalog: basic,
      candidates: ranks([
        ['alpha', 1],
        ['bravo', 2],
      ]),
      budget: 250,
    });
    expect(plan.kind).toBe('initial');
    expect(plan.epoch.id).toBe(1);
    expect(plan.order).toEqual(['alpha', 'bravo']);
    expect(plan.reusedPrefixTokens).toBe(0);
    expect(plan.writtenTokens).toBe(200);
    expect(plan.headroom).toBe(50);
    expect(plan.rebuildReason).toBe('noActiveEpoch');
  });

  it('places mandatory tools at the front so a later rebuild keeps more of the prefix', () => {
    const plan = planLoadout({
      catalog: [tool('zulu', 10), tool('alpha', 10)],
      references: [{ tool: 'zulu', messageIndex: 0 }],
      candidates: ranks([['alpha', 1]]),
      budget: 100,
    });
    expect(plan.order).toEqual(['zulu', 'alpha']);
  });

  it('produces an empty block when nothing is referenced or ranked', () => {
    const plan = planLoadout({ catalog: basic, budget: 100, blockOverhead: 5 });
    expect(plan.order).toEqual([]);
    expect(plan.blockTokens).toBe(5);
  });
});

describe('growing inside an epoch', () => {
  function firstTurn(): LoadoutPlan {
    return planLoadout({ catalog: basic, candidates: ranks([['alpha', 1]]), budget: 250 });
  }

  it('reports an identical block as unchanged with nothing to write', () => {
    const one = firstTurn();
    const two = planLoadout({
      catalog: basic,
      candidates: ranks([['alpha', 1]]),
      budget: 250,
      epoch: one.epoch,
    });
    expect(two.kind).toBe('unchanged');
    expect(two.writtenTokens).toBe(0);
    expect(two.reusedPrefixTokens).toBe(two.blockTokens);
    expect(two.epoch.id).toBe(1);
  });

  it('appends at the tail and keeps the epoch id', () => {
    const one = firstTurn();
    const two = planLoadout({
      catalog: basic,
      candidates: ranks([
        ['alpha', 1],
        ['bravo', 2],
      ]),
      budget: 250,
      epoch: one.epoch,
    });
    expect(two.kind).toBe('extended');
    expect(two.order).toEqual(['alpha', 'bravo']);
    expect(two.epoch.id).toBe(1);
    expect(two.reusedPrefixTokens).toBe(100);
    expect(two.writtenTokens).toBe(100);
    expect(two.released).toEqual([]);
  });

  it('carries a tool nothing asked for rather than breaking the prefix to drop it', () => {
    const one = firstTurn();
    const two = planLoadout({
      catalog: basic,
      candidates: ranks([['bravo', 1]]),
      budget: 250,
      epoch: one.epoch,
    });
    expect(two.order).toEqual(['alpha', 'bravo']);
    expect(two.admitted.find((a) => a.name === 'alpha')?.reason).toBe('carried');
  });

  it('does not rebuild when a rebuild would admit nothing extra', () => {
    const one = firstTurn();
    const two = planLoadout({
      catalog: basic,
      candidates: ranks([['charlie', 1]]),
      budget: 250,
      epoch: one.epoch,
    });
    expect(two.kind).toBe('extended');
    expect(two.epoch.id).toBe(1);
    expect(two.writtenTokens).toBe(100);
  });

  it('appends a new dependency that a catalog edit introduced', () => {
    const one = firstTurn();
    const two = planLoadout({
      catalog: [tool('alpha', 100, { requires: ['bravo'] }), tool('bravo', 100)],
      candidates: ranks([['alpha', 1]]),
      budget: 250,
      epoch: one.epoch,
    });
    expect(two.kind).toBe('extended');
    expect(two.order).toEqual(['alpha', 'bravo']);
  });
});

describe('the budget conflict', () => {
  function fullEpoch(): LoadoutEpoch {
    return planLoadout({
      catalog: basic,
      candidates: ranks([
        ['alpha', 1],
        ['bravo', 2],
      ]),
      budget: 250,
    }).epoch;
  }

  const nextTurn = { catalog: basic, candidates: ranks([['charlie', 1]]), budget: 250 };

  it('refuses by default rather than choosing for you', () => {
    expect(codeOf(() => planLoadout({ ...nextTurn, epoch: fullEpoch() }))).toBe('budgetConflict');
  });

  it('names both prices and the tools the epoch is holding', () => {
    const message = messageOf(() => planLoadout({ ...nextTurn, epoch: fullEpoch() }));
    expect(message).toContain('rank 1 ("charlie")');
    expect(message).toContain('"alpha", "bravo"');
    expect(message).toContain('rebuilding writes 100 tokens');
    expect(message).toContain('raise the budget to at least 300');
  });

  it('pays for the cache write when told to rebuild', () => {
    const plan = planLoadout({ ...nextTurn, epoch: fullEpoch(), onBudgetConflict: 'rebuild' });
    expect(plan.kind).toBe('rebuilt');
    expect(plan.rebuildReason).toBe('budgetConflict');
    expect(plan.order).toEqual(['charlie']);
    expect(plan.released).toEqual(['alpha', 'bravo']);
    expect(plan.epoch.id).toBe(2);
    expect(plan.writtenTokens).toBe(100);
  });

  it('accepts the narrower loadout when told to keep the epoch', () => {
    const plan = planLoadout({ ...nextTurn, epoch: fullEpoch(), onBudgetConflict: 'keepEpoch' });
    expect(plan.kind).toBe('unchanged');
    expect(plan.writtenTokens).toBe(0);
    expect(plan.deferred[0]?.rank).toBe(1);
    expect(plan.epoch.id).toBe(1);
  });

  it('does not raise a conflict when the mandatory set is what does not fit', () => {
    const plan = planLoadout({
      catalog: basic,
      references: [{ tool: 'charlie', messageIndex: 3 }],
      budget: 250,
      epoch: fullEpoch(),
    });
    expect(plan.kind).toBe('rebuilt');
    expect(plan.rebuildReason).toBe('pinnedDidNotFit');
    expect(plan.order).toEqual(['charlie']);
  });

  it('abandons an epoch that a shrunken budget no longer admits', () => {
    const plan = planLoadout({ catalog: basic, budget: 150, epoch: fullEpoch() });
    expect(plan.kind).toBe('rebuilt');
    expect(plan.rebuildReason).toBe('epochOverBudget');
    expect(plan.order).toEqual([]);
    expect(plan.released).toEqual(['alpha', 'bravo']);
  });

  it('reports the conflict against the epoch it actually examined', () => {
    const message = messageOf(() => planLoadout({ ...nextTurn, epoch: fullEpoch() }));
    expect(message).toContain('epoch 1 is holding 200 tokens');
  });
});

describe('rebuilding without throwing away the prefix', () => {
  function threeToolEpoch(): LoadoutEpoch {
    return planLoadout({
      catalog: [tool('zzz', 10), tool('aaa', 10), tool('bbb', 10), tool('ccc', 10)],
      references: [{ tool: 'zzz', messageIndex: 0 }],
      candidates: ranks([
        ['aaa', 1],
        ['bbb', 1],
      ]),
      budget: 100,
    }).epoch;
  }

  const catalog = [tool('zzz', 10), tool('aaa', 10), tool('bbb', 10), tool('ccc', 10)];

  it('keeps the longest surviving leading run instead of sorting the survivors', () => {
    const epoch = threeToolEpoch();
    expect(epoch.entries.map((e) => e.name)).toEqual(['zzz', 'aaa', 'bbb']);

    const plan = planLoadout({
      catalog,
      references: [{ tool: 'zzz', messageIndex: 0 }],
      candidates: ranks([
        ['aaa', 1],
        ['ccc', 2],
      ]),
      budget: 30,
      epoch,
      onBudgetConflict: 'rebuild',
    });

    expect(plan.kind).toBe('rebuilt');
    expect(plan.order).toEqual(['zzz', 'aaa', 'ccc']);
    // Sorting the same survivor set by name gives aaa, ccc, zzz, whose shared
    // leading run against the old block is empty.
    expect(plan.order.slice().sort()).not.toEqual(plan.order);
    expect(plan.reusedPrefixTokens).toBe(20);
    expect(plan.writtenTokens).toBe(10);
  });

  it('releases exactly the tools that left the block', () => {
    const plan = planLoadout({
      catalog,
      references: [{ tool: 'zzz', messageIndex: 0 }],
      candidates: ranks([
        ['aaa', 1],
        ['ccc', 2],
      ]),
      budget: 30,
      epoch: threeToolEpoch(),
      onBudgetConflict: 'rebuild',
    });
    expect(plan.released).toEqual(['bbb']);
  });

  it('matches a shared prefix on name, revision, and cost together', () => {
    const index = indexCatalog([tool('a', 10, { revision: 'v2' }), tool('b', 10)]);
    const previous = [
      { name: 'a', revision: 'v1', tokens: 10 },
      { name: 'b', revision: '', tokens: 10 },
    ];
    expect(sharedPrefixLength(previous, ['a', 'b'], index)).toBe(0);
  });

  it('matches the full run when nothing changed', () => {
    const index = indexCatalog([tool('a', 10), tool('b', 10)]);
    const previous = [
      { name: 'a', revision: '', tokens: 10 },
      { name: 'b', revision: '', tokens: 10 },
    ];
    expect(sharedPrefixLength(previous, ['a', 'b'], index)).toBe(2);
  });
});

describe('schema drift', () => {
  const withRevision = (rev: string, tokens = 100): ToolSpec[] => [
    tool('alpha', tokens, { revision: rev }),
    tool('bravo', 100, { revision: 'b1' }),
  ];

  function epochAt(rev: string): LoadoutEpoch {
    return planLoadout({
      catalog: withRevision(rev),
      candidates: ranks([['alpha', 1]]),
      budget: 250,
    }).epoch;
  }

  it('rebuilds when an unpinned tool changed revision', () => {
    const plan = planLoadout({
      catalog: withRevision('v2'),
      candidates: ranks([['alpha', 1]]),
      budget: 250,
      epoch: epochAt('v1'),
    });
    expect(plan.kind).toBe('rebuilt');
    expect(plan.rebuildReason).toBe('revisionDrift');
    expect(plan.order).toEqual(['alpha']);
    // Same names in the same positions, and still no reusable prefix.
    expect(plan.reusedPrefixTokens).toBe(0);
    expect(plan.writtenTokens).toBe(100);
  });

  it('refuses when a tool the transcript already called changed revision', () => {
    const message = messageOf(() =>
      planLoadout({
        catalog: withRevision('v2'),
        references: [{ tool: 'alpha', messageIndex: 4 }],
        budget: 250,
        epoch: epochAt('v1'),
      }),
    );
    expect(message).toContain('message 4 calls "alpha"');
    expect(message).toContain('in hindsight');
  });

  it('uses the revisionDrift code for a pinned schema change', () => {
    expect(
      codeOf(() =>
        planLoadout({
          catalog: withRevision('v2'),
          references: [{ tool: 'alpha', messageIndex: 0 }],
          budget: 250,
          epoch: epochAt('v1'),
        }),
      ),
    ).toBe('revisionDrift');
  });

  it('allows a pinned schema change when the caller has vetted it', () => {
    const plan = planLoadout({
      catalog: withRevision('v2'),
      references: [{ tool: 'alpha', messageIndex: 0 }],
      budget: 250,
      epoch: epochAt('v1'),
      allowPinnedRevisionDrift: true,
    });
    expect(plan.kind).toBe('rebuilt');
    expect(plan.rebuildReason).toBe('revisionDrift');
  });

  it('refuses a token count that moved without the revision moving', () => {
    const message = messageOf(() =>
      planLoadout({
        catalog: withRevision('v1', 150),
        candidates: ranks([['alpha', 1]]),
        budget: 250,
        epoch: epochAt('v1'),
      }),
    );
    expect(message).toContain('changed from 100 to 150');
    expect(message).toContain('One of those two statements is false');
  });

  it('uses the schemaDrift code for an unbumped revision', () => {
    expect(
      codeOf(() =>
        planLoadout({
          catalog: withRevision('v1', 150),
          candidates: ranks([['alpha', 1]]),
          budget: 250,
          epoch: epochAt('v1'),
        }),
      ),
    ).toBe('schemaDrift');
  });

  it('rebuilds when a tool in the epoch left the catalog', () => {
    const epoch = planLoadout({
      catalog: basic,
      candidates: ranks([
        ['alpha', 1],
        ['bravo', 2],
      ]),
      budget: 250,
    }).epoch;
    const plan = planLoadout({
      catalog: [tool('alpha', 100), tool('charlie', 100)],
      candidates: ranks([['alpha', 1]]),
      budget: 250,
      epoch,
    });
    expect(plan.kind).toBe('rebuilt');
    expect(plan.rebuildReason).toBe('catalogRemoval');
    expect(plan.released).toEqual(['bravo']);
    expect(plan.order).toEqual(['alpha']);
  });
});

describe('epoch validation', () => {
  it('refuses an epoch listing the same tool twice', () => {
    const epoch: LoadoutEpoch = {
      id: 1,
      entries: [
        { name: 'alpha', revision: '', tokens: 100 },
        { name: 'alpha', revision: '', tokens: 100 },
      ],
    };
    expect(codeOf(() => planLoadout({ catalog: basic, budget: 500, epoch }))).toBe('badConfig');
  });

  it('refuses entries that are not an array', () => {
    const epoch = { id: 1, entries: {} } as unknown as LoadoutEpoch;
    expect(codeOf(() => validateEpoch(epoch))).toBe('badConfig');
  });

  it('refuses a negative epoch id', () => {
    const epoch: LoadoutEpoch = { id: -1, entries: [] };
    expect(codeOf(() => validateEpoch(epoch))).toBe('badConfig');
  });

  it('refuses an entry with a non-integer token count', () => {
    const epoch = {
      id: 1,
      entries: [{ name: 'alpha', revision: '', tokens: 1.5 }],
    } as unknown as LoadoutEpoch;
    expect(codeOf(() => validateEpoch(epoch))).toBe('badConfig');
  });

  it('accepts an empty epoch and extends it', () => {
    const plan = planLoadout({
      catalog: basic,
      candidates: ranks([['alpha', 1]]),
      budget: 250,
      epoch: { id: 7, entries: [] },
    });
    expect(plan.kind).toBe('extended');
    expect(plan.epoch.id).toBe(7);
  });
});

describe('determinism', () => {
  it('returns the same block for a shuffled candidate list', () => {
    const forward = planLoadout({
      catalog: basic,
      candidates: ranks([
        ['alpha', 1],
        ['bravo', 1],
        ['charlie', 1],
      ]),
      budget: 500,
    });
    const backward = planLoadout({
      catalog: basic,
      candidates: ranks([
        ['charlie', 1],
        ['bravo', 1],
        ['alpha', 1],
      ]),
      budget: 500,
    });
    expect(backward.order).toEqual(forward.order);
  });

  it('returns the same block for a shuffled catalog', () => {
    const forward = planLoadout({
      catalog: basic,
      candidates: ranks([
        ['alpha', 1],
        ['delta', 1],
      ]),
      budget: 500,
    });
    const backward = planLoadout({
      catalog: [...basic].reverse(),
      candidates: ranks([
        ['alpha', 1],
        ['delta', 1],
      ]),
      budget: 500,
    });
    expect(backward.order).toEqual(forward.order);
  });

  it('survives a full round trip through JSON', () => {
    const one = planLoadout({ catalog: basic, candidates: ranks([['alpha', 1]]), budget: 250 });
    const revived = JSON.parse(JSON.stringify(one.epoch)) as LoadoutEpoch;
    const two = planLoadout({
      catalog: basic,
      candidates: ranks([['alpha', 1]]),
      budget: 250,
      epoch: revived,
    });
    expect(two.kind).toBe('unchanged');
  });
});

describe('accounting', () => {
  it('splits the block into a reused run and a written remainder', () => {
    const one = planLoadout({ catalog: basic, candidates: ranks([['alpha', 1]]), budget: 500 });
    const two = planLoadout({
      catalog: basic,
      candidates: ranks([
        ['alpha', 1],
        ['bravo', 2],
        ['charlie', 3],
      ]),
      budget: 500,
      epoch: one.epoch,
      blockOverhead: 7,
    });
    expect(two.blockTokens).toBe(307);
    expect(two.reusedPrefixTokens).toBe(100);
    expect(two.writtenTokens).toBe(207);
    expect(two.reusedPrefixTokens + two.writtenTokens).toBe(two.blockTokens);
  });

  it('never reports a block larger than the budget', () => {
    const plan = planLoadout({
      catalog: basic,
      candidates: ranks([
        ['alpha', 1],
        ['bravo', 2],
        ['charlie', 3],
        ['delta', 4],
      ]),
      budget: 320,
    });
    expect(plan.blockTokens).toBeLessThanOrEqual(320);
    expect(plan.headroom).toBeGreaterThanOrEqual(0);
  });

  it('lists the admitted tools in block order', () => {
    const plan = planLoadout({
      catalog: basic,
      candidates: ranks([
        ['alpha', 1],
        ['bravo', 2],
      ]),
      budget: 500,
    });
    expect(plan.admitted.map((a) => a.name)).toEqual(plan.order);
    expect(plan.admitted.map((a) => a.rank)).toEqual([1, 2]);
  });

  it('reports the mandatory set as a sorted closure', () => {
    const plan = planLoadout({
      catalog: [tool('zulu', 10, { requires: ['able'] }), tool('able', 10)],
      references: [{ tool: 'zulu', messageIndex: 0 }],
      budget: 100,
    });
    expect(plan.pinned).toEqual(['able', 'zulu']);
  });
});
