// A three-turn agent loop over Anthropic Messages shapes, with a scripted
// model so it runs offline:
//
//   npm run example
//
// The loop never builds a `references` array or a `revision` by hand. Both
// come from the things it already has: the transcript and the tool
// definitions.

import {
  LoadoutError,
  catalogFromTools,
  planLoadout,
  scanTranscript,
} from '../dist/index.js';

const tools = [
  { name: 'search', description: 'Search the docs.', input_schema: { type: 'object', properties: { q: { type: 'string' } } } },
  { name: 'calendar', description: 'List calendar events.', input_schema: { type: 'object', properties: { day: { type: 'string' } } } },
  { name: 'db_query', description: 'Run a read-only SQL query.', input_schema: { type: 'object', properties: { sql: { type: 'string' } } } },
  { name: 'send_email', description: 'Send an email.', input_schema: { type: 'object', properties: { to: { type: 'string' } } } },
];

// Stand-in for the provider's tokenizer. In a real loop this is a
// count_tokens call per definition, made once and memoised.
const measured = { search: 120, calendar: 180, db_query: 200, send_email: 150 };
const { catalog, select } = catalogFromTools(tools, {
  countTokens: (_definition, name) => measured[name],
});

// What the router wants each turn, and what the scripted model then calls.
const script = [
  { user: 'Find the refund policy.', candidates: [{ name: 'search', rank: 1 }, { name: 'calendar', rank: 2 }], calls: 'search' },
  { user: 'How many refunds last week?', candidates: [{ name: 'db_query', rank: 1 }], calls: 'db_query' },
  { user: 'Email that number to finance.', candidates: [{ name: 'send_email', rank: 1 }], calls: 'send_email' },
];

let messages = [];
let epoch = null;

function plan(turn, onBudgetConflict) {
  const scan = scanTranscript(messages);
  if (scan.unmatchedResults.length > 0) {
    throw new Error(`compaction left ${scan.unmatchedResults.length} tool result(s) without their call`);
  }
  return planLoadout({
    catalog,
    references: scan.references,
    candidates: turn.candidates,
    budget: 500,
    blockOverhead: 20,
    epoch,
    onBudgetConflict,
  });
}

for (const [index, turn] of script.entries()) {
  messages.push({ role: 'user', content: turn.user });

  if (index === 2) {
    // Compaction, done badly: evict the oldest assistant message and keep the
    // user message that answered it. The scan catches it before the provider does.
    const kept = messages.filter((_message, i) => i !== 1);
    const { unmatchedResults } = scanTranscript(kept);
    console.log(`turn 3  compaction left ${unmatchedResults.length} orphaned result (call ${unmatchedResults[0].callId}); evicting it too`);
    messages = kept.filter((_message, i) => !unmatchedResults.some((entry) => entry.messageIndex === i));
  }

  let loadout;
  try {
    loadout = plan(turn);
  } catch (err) {
    if (!(err instanceof LoadoutError) || err.code !== 'budgetConflict') throw err;
    // The fork is real: `calendar` is dead weight the epoch cannot drop.
    // This loop has decided a cache write is cheaper than a missing tool.
    console.log(`turn ${index + 1}  refused: ${err.message.split('. ')[0]}.`);
    loadout = plan(turn, 'rebuild');
  }
  epoch = loadout.epoch;

  const request = { tools: select(loadout.order), messages };
  console.log(
    `turn ${index + 1}  ${loadout.kind.padEnd(8)} tools=[${request.tools.map((t) => t.name).join(', ')}]` +
      ` pinned=[${loadout.pinned.join(', ')}] written=${loadout.writtenTokens} reused=${loadout.reusedPrefixTokens}`,
  );

  // Scripted model: one tool call, then its result.
  const id = `toolu_${index + 1}`;
  messages.push({ role: 'assistant', content: [{ type: 'tool_use', id, name: turn.calls, input: {} }] });
  messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] });
}
