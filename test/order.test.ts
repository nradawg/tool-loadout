import { describe, expect, it } from 'vitest';
import { orderRebuiltBlock, planLoadout, type ToolSpec } from '../src/index.js';

const catalog: ToolSpec[] = [
  { name: 'calendar', tokens: 180 },
  { name: 'db_query', tokens: 200 },
  { name: 'search', tokens: 120 },
  { name: 'send_email', tokens: 150 },
];

describe('new optional tools are ordered by rank', () => {
  it('puts the most wanted tier first even when the alphabet disagrees', () => {
    const plan = planLoadout({
      catalog,
      candidates: [
        { name: 'calendar', rank: 2 },
        { name: 'search', rank: 1 },
      ],
      budget: 500,
    });
    expect(plan.order).toEqual(['search', 'calendar']);
  });

  it('gives the same order however the candidate array was assembled', () => {
    const candidates = [
      { name: 'send_email', rank: 2 },
      { name: 'calendar', rank: 2 },
      { name: 'search', rank: 1 },
    ];
    const forward = planLoadout({ catalog, candidates, budget: 1000 });
    const reversed = planLoadout({ catalog, candidates: [...candidates].reverse(), budget: 1000 });
    expect(forward.order).toEqual(['search', 'calendar', 'send_email']);
    expect(reversed.order).toEqual(forward.order);
  });

  it('lets a rebuild that drops the low tier reuse the high one, where name order reuses nothing', () => {
    const first = planLoadout({
      catalog,
      candidates: [
        { name: 'search', rank: 1 },
        { name: 'calendar', rank: 2 },
      ],
      budget: 500,
      blockOverhead: 20,
    });
    const second = planLoadout({
      catalog,
      references: [{ tool: 'search', messageIndex: 1 }],
      candidates: [{ name: 'db_query', rank: 1 }],
      budget: 500,
      blockOverhead: 20,
      epoch: first.epoch,
      onBudgetConflict: 'rebuild',
    });
    expect(second.kind).toBe('rebuilt');
    expect(second.released).toEqual(['calendar']);
    expect(second.order).toEqual(['search', 'db_query']);
    expect(second.reusedPrefixTokens).toBe(120);
    expect(second.writtenTokens).toBe(second.blockTokens - 120);

    // The name-sorted block the same turn would have started from.
    const naive = planLoadout({
      catalog,
      references: [{ tool: 'search', messageIndex: 1 }],
      candidates: [{ name: 'db_query', rank: 1 }],
      budget: 500,
      blockOverhead: 20,
      epoch: {
        id: first.epoch.id,
        entries: [...first.epoch.entries].sort((a, b) => (a.name < b.name ? -1 : 1)),
      },
      onBudgetConflict: 'rebuild',
    });
    expect(naive.reusedPrefixTokens).toBe(0);
  });

  it('orders an appended tail by rank as well', () => {
    const first = planLoadout({ catalog, candidates: [{ name: 'db_query', rank: 1 }], budget: 1000 });
    const second = planLoadout({
      catalog,
      candidates: [
        { name: 'calendar', rank: 3 },
        { name: 'send_email', rank: 2 },
      ],
      budget: 1000,
      epoch: first.epoch,
    });
    expect(second.kind).toBe('extended');
    expect(second.order).toEqual(['db_query', 'send_email', 'calendar']);
  });

  it('keeps mandatory tools ahead of ranked ones and unranked dependencies behind them', () => {
    const coupled: ToolSpec[] = [
      { name: 'alpha_dep', tokens: 10 },
      { name: 'report', tokens: 10, requires: ['alpha_dep'] },
      { name: 'beta', tokens: 10 },
      { name: 'zulu', tokens: 10 },
    ];
    const plan = planLoadout({
      catalog: coupled,
      references: [{ tool: 'zulu', messageIndex: 0 }],
      candidates: [
        { name: 'report', rank: 1 },
        { name: 'beta', rank: 2 },
      ],
      budget: 100,
    });
    expect(plan.order).toEqual(['zulu', 'report', 'beta', 'alpha_dep']);
  });

  it('orderRebuiltBlock still sorts by name when no ranks are passed', () => {
    const additions = new Set(['zeta', 'alpha', 'mid']);
    expect(orderRebuiltBlock([], new Set(), additions, new Set(['mid']))).toEqual([
      'mid',
      'alpha',
      'zeta',
    ]);
    expect(
      orderRebuiltBlock([], new Set(), additions, new Set(['mid']), new Map([['zeta', 1]])),
    ).toEqual(['mid', 'zeta', 'alpha']);
  });
});
