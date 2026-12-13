# tool-loadout

Choose which tool schemas to send this turn without orphaning a call the transcript already made, and without silently throwing away the cached prefix.

```ts
import { planLoadout } from 'tool-loadout';

const plan = planLoadout({
  catalog,                       // every tool, with tokens from your tokenizer
  references: survivingToolCalls, // [{ tool: 'db.query', messageIndex: 12 }]
  candidates: router.rank(turn),  // [{ name: 'search', rank: 1 }, ...]
  budget: 6_000,
  blockOverhead: 40,
  epoch: lastPlan?.epoch ?? null,
  onBudgetConflict: 'rebuild',    // no default: see below
});

send({ tools: plan.order.map(schemaFor), messages });
// plan.writtenTokens is what this block costs you in cache writes.
// plan.epoch goes into the next turn.
```

## From the transcript and the tool definitions you already have

Nobody has a `references` array or a `revision` per tool. What you have is a transcript in a provider's wire format and the tool definitions you send with it. Hand-written glue between those and the planner is where the guarantees leak: a transcript walk that reads `tool_calls` and forgets content blocks pins nothing, and a revision typed in by hand does not change when the description does.

```ts
import { catalogFromTools, planLoadout, scanTranscript } from 'tool-loadout';

const { catalog, select } = catalogFromTools(tools, {
  countTokens: (definition) => countedOnce.get(definition), // still yours
  requires: { commit: ['begin'] },                          // no provider format carries these
});

const scan = scanTranscript(messages); // after compaction
if (scan.unmatchedResults.length > 0) throw new Error('compaction split a call from its result');

const plan = planLoadout({ catalog, references: scan.references, candidates, budget, epoch });
send({ tools: select(plan.order), messages });
```

`scanTranscript` reads Anthropic Messages (`tool_use` and `server_tool_use` blocks), OpenAI Chat Completions (`tool_calls`, legacy `function_call`), OpenAI Responses input items (`function_call`, `custom_tool_call`), and Vercel AI SDK `tool-call` parts. It reads them by structure, so no SDK is imported and a transcript that mixes formats after a provider fallback is read in one pass. A shape it does not recognise contributes nothing. A call with no name throws, because skipping it would unpin a tool without telling you.

`unmatchedResults` is the other half of the backward direction. Compaction that evicts an assistant message and keeps the user message that answered it leaves a result with no call. The provider rejects that request outright, and the tool it belonged to is no longer pinned, so it is worth catching before the plan rather than in a 400.

`catalogFromTools` accepts Anthropic, MCP, OpenAI Responses, and OpenAI Chat Completions definitions and derives each `revision` with `revisionOf`, a hash of the definition as serialized. Edit a description and the next turn reports `revisionDrift` without anyone bumping a string. Two details are deliberate. Key order is hashed as given, not canonicalised, because the provider caches the bytes it was sent and a re-ordered schema is a different prefix. A top-level `cache_control` is left out, because the breakpoint marker moves to whichever tool is last and hashing it would report drift on a tool every time the block grew past it.

Anthropic `mcp_tool_use` blocks are ignored: those tools are defined by the connector's server entry, not by a schema in the tool block, so the catalog has nothing for them to pin. Gemini `functionCall` parts are not read yet.

`npm run example` runs [`examples/agent-loop.mjs`](examples/agent-loop.mjs), a three-turn loop with a scripted model that hits a real `budgetConflict`, rebuilds, and catches a bad compaction.

## Two directions, and they pull against each other

Picking tools per turn looks like ranking. Sort the catalog by relevance, take tools until the budget runs out, send them. That is a few lines and it is wrong in two directions at once.

**Backward, into the transcript.** The conversation already contains calls. If turn 4 called `db.query` and got a result, and turn 5 drops `db.query` because the router ranked it low, the model is now reading a transcript where a tool it used successfully is no longer offered. It does not read that as a budget decision. It reads it as the capability having been withdrawn, and it re-plans: it apologises for the tool being unavailable, it retries through a worse route, or it asks the user to do the thing by hand. That is strictly worse than never having offered `db.query` at all, because the transcript now carries evidence that the tool worked and the model has to reconcile two facts that contradict each other.

So the tools named by surviving messages are pinned, and the closure over `requires` is pinned with them. Not preferred, pinned. If they do not fit, `planLoadout` throws instead of picking a victim.

**Forward, into the cache.** The tool block is serialized ahead of the messages, so it lives in the prefix the provider caches. Appending a tool at the tail leaves every earlier byte alone and the cache still matches up to the old tail. Removing a tool, reordering two, or editing one schema invalidates the cache from that position onward and the block has to be written again. Within one epoch, therefore, the block can only grow.

## Where they collide

Monotone growth plus a fixed ceiling means the loadout fills up with tools that mattered three turns ago and are dead weight now, and those tools cannot be removed without paying for a full write. When the router asks for something new, there are exactly two legal outcomes:

1. pay for the write and rebuild the block, or
2. go without the capability this turn.

Those are priced in different units. A cache write is tokens and latency and you know what it costs. A missing capability is a worse answer, a retry, or a user who does not get what they asked for, and nothing inside a library knows what that costs.

The obvious implementation never surfaces the choice. It sorts, it takes what fits, and the capability that gets dropped is whichever tool happened to sort last. That decision was made by a comparator written to break ties, not to set policy, and it moves when someone renames a tool.

`planLoadout` refuses:

```
LoadoutError [budgetConflict]: Admitting rank 1 ("charlie") needs 300 tokens
against a budget of 250, and epoch 1 is holding 200 tokens of tools that a
rebuilt block would not include ("alpha", "bravo"). Those tools cannot be
dropped inside the epoch, because removing one rewrites the block from its
position onward and the cached prefix stops matching there. Staying in the
epoch writes 0 tokens and offers 1 fewer tier; rebuilding writes 100 tokens
and offers rank 1 ("charlie"). There is no default because the two costs are
in different units: one is cache spend you can price, the other is a
capability the model will not have and a worse answer you cannot. Set
onBudgetConflict to "rebuild" to pay for the write, to "keepEpoch" to accept
the narrower loadout, or raise the budget to at least 300.
```

Set `onBudgetConflict` once you know which side you are on. The refusal only fires when the fork is real: if rebuilding would admit nothing the epoch cannot already hold, the plan stays in the epoch and writes nothing, because paying for a rebuild that buys no capability is pure waste. The naive version rebuilds whenever the ideal loadout differs from the current one, which is most turns.

## A tool costs what its closure costs

`requires` is for real coupling: a tool that consumes a handle another tool produces, a `commit` that is meaningless without its `begin`. Offering half of such a pair is worse than offering neither, because the model plans a two-step sequence and then finds the second step missing.

The budget check is therefore against the closure, not against the tool:

```ts
{ name: 'report',   tokens: 30, requires: ['dbclient'] }
{ name: 'dbclient', tokens: 200 }
```

With 100 tokens of headroom, `spec.tokens <= remaining` says yes and the block ends up 130 over. `planLoadout` prices the tier at 230, defers it, and reports `deferred[0].closureTokens` so you can see how far off you were. Dependencies that do get admitted are labelled `reason: 'dependency'` with `requiredBy`, because a capability you did not ask for is still a capability the model can call.

Cycles are legal and expected. `begin` and `commit` requiring each other is an ordinary catalog, and the closure treats the pair as one unit. The walk is a worklist rather than recursion for exactly that reason.

## Tiers are admitted whole, and admission stops at the first miss

Equal ranks form a tier. A tier goes in whole or not at all, because splitting one means choosing between two tools the caller called equally important, and the winner would be whichever the sort happened to place first.

Admission also stops at the first tier that does not fit, rather than skipping ahead to a cheaper one. That is a deliberate refusal to be clever. Skipping makes the contents of the loadout a function of schema sizes rather than of the ranking you supplied, so you cannot predict what you will get and you cannot fix it by ranking differently. Stopping at the first miss makes the loadout a prefix of your own ranking. If the cheap tail is worth having, rank it higher.

`rank` is required on every candidate and is never inferred from array position, for the same reason. Array position is an accident of how the list was assembled. Raw floating point scores are refused too: tiers are formed by exact equality, and two scores that are conceptually the same are often not equal bit for bit, which would split one tier in half on the strength of arithmetic noise.

## A rebuild is not automatically a total cache loss

The survivors of a rebuild are a set, so their order is yours to choose, and the choice is worth real tokens. Sorting them by name reads as the tidy option and is the expensive one: it moves the first surviving tool out of position one whenever the alphabet disagrees with the old order, and the cache is then matched to zero.

Given the old block `[zzz, aaa, bbb]` and a rebuild that keeps `zzz` and `aaa` and adds `ccc`:

- sorted by name: `[aaa, ccc, zzz]`, shared prefix 0, write the whole block
- this module: `[zzz, aaa, ccc]`, shared prefix 2, write 1 tool

The rule is to keep the longest leading run of the old order whose members all survive, then the remaining survivors in their old relative order, then the new tools. New mandatory tools go before new optional ones, on the theory that a pinned tool is the least likely thing to ever be released and putting it early makes the next rebuild's surviving run longer. New optional tools then go in rank order, for the same reason: the tier you wanted most is the one most likely to be called and pinned. Name order would put a rank 2 `calendar` ahead of a rank 1 `search`, and the rebuild that later drops `calendar` would reuse nothing. That last part is speculative and only ever breaks ties the first two rules left open.

The shared run is matched on name, revision, and token count together. Comparing names alone reports a hit for a block whose third tool has a rewritten description, and the provider will not honour it because the bytes differ.

## Refusals

Every one of these throws `LoadoutError` with a `code`, rather than degrading:

| code | what it caught |
| --- | --- |
| `orphanedReference` | a surviving message calls a tool the catalog no longer defines |
| `pinnedTooLarge` | the mandatory set does not fit the budget at all, so no legal loadout exists |
| `budgetConflict` | growth needs either a cache write or a lost capability, and you have not said which |
| `conflictingRank` | one candidate given two ranks in one turn |
| `revisionDrift` | a tool the transcript already called changed schema mid-conversation |
| `schemaDrift` | same revision, different token count, so one of the two is lying |
| `duplicateTool` | two schemas under one name |
| `unknownTool` | a candidate or a `requires` edge naming something not in the catalog |
| `badConfig` | a missing rank, a fractional budget, a hand-built epoch |

`revisionDrift` is the one people are surprised by. If `alpha` changes shape while the transcript still contains a call to `alpha`, the recorded arguments were produced against the old schema and the model reading the new one treats it as the description of the call it already made. A renamed parameter or a narrowed enum turns a successful call into one that looks invalid in hindsight. Roll the change to the next conversation, or set `allowPinnedRevisionDrift` after checking that the recorded arguments still make sense.

## Known limitations

**Token counts are yours to supply and there is no estimator.** A tool block is charged on every request in the conversation, so an estimate that is 15 percent low is 15 percent low forever, and the first symptom is a rejected request rather than a slightly wrong number. `blockOverhead` covers the framing, and it is charged as written whenever the block changes, because the closing half of it sits behind the last tool.

**The cache model is a prefix model, not a provider model.** It assumes the tool block is serialized ahead of the messages, in the order given, and that a shared leading run is what gets reused. Providers differ in block granularity and in minimum cacheable length, and some will not cache a prefix below a threshold at all. Treat `reusedPrefixTokens` and `writtenTokens` as an upper bound on what you can save, not as a billing statement. Both numbers are about the tool block only. On providers that order the prefix as tools, then system, then messages, everything behind the tool block is written again whenever the block changes, an append included, so an `extended` plan is cheap in tool tokens and not in transcript tokens. Where the provider can load a deferred tool into the conversation instead of the prefix (Anthropic's tool search with `defer_loading`), that route avoids the write altogether and this module is for the tools you keep in the block.

**The fork is decided one turn at a time.** When rebuilding buys no extra tier this turn, the plan stays in the epoch, even though rebuilding would free tokens that the next three turns will want. There is no lookahead, because that would need a model of future candidate distributions that the caller has and this module does not. If you know a large tier is coming, rebuild ahead of it by passing `epoch: null`.

**Stopping admission at the first tier that misses can leave headroom on the table.** A 900 token tier at rank 2 blocks a 10 token tier at rank 3 even with 50 tokens free. That is the intended behaviour and it is stated above, but it does mean `headroom` is often nonzero for reasons that look wasteful in a log.

**A dependency is admitted, not offered for approval.** A `requires` edge can pull a tool into the block that the router never ranked, and the model can then call it. The tool is reported with `reason: 'dependency'` and `requiredBy`, but nothing stops it from being admitted. Audit your `requires` edges the way you audit the catalog.

**Nothing here validates the schemas themselves.** `tokens` and `revision` are opaque numbers and strings. If your revision does not actually change when the schema body changes, every cache calculation in this module is wrong and the `schemaDrift` check will not catch it, because both halves of the lie agree.

## Test

```bash
npm install
npm test   # 114 tests: closure, tier admission, epoch growth, prefix reuse, drift, refusals, adapters
```

Several tests run a naive implementation alongside the real one and assert they disagree: the naive selector drops a pinned tool for a ranked one, admits a 30 token tool that costs 230, skips an expensive tier to take a cheap one behind it, and sorts a rebuilt block into zero prefix reuse.

## License

MIT
