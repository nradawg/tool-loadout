import { describe, expect, it } from 'vitest';
import {
  LoadoutError,
  catalogFromTools,
  planLoadout,
  referencesFromMessages,
  revisionOf,
  scanTranscript,
  toolName,
} from '../src/index.js';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof LoadoutError) return err.code;
    return `not-a-LoadoutError:${String(err)}`;
  }
  return 'no-throw';
}

const anthropicTools = [
  {
    name: 'db_query',
    description: 'Run a read-only SQL query.',
    input_schema: { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] },
  },
  {
    name: 'search',
    description: 'Search the docs.',
    input_schema: { type: 'object', properties: { q: { type: 'string' } } },
  },
  {
    name: 'send_email',
    description: 'Send an email.',
    input_schema: { type: 'object', properties: { to: { type: 'string' } } },
  },
];

const anthropicTranscript = [
  { role: 'user', content: 'How many orders shipped last week?' },
  {
    role: 'assistant',
    content: [
      { type: 'text', text: 'Checking.' },
      { type: 'tool_use', id: 'toolu_01', name: 'db_query', input: { sql: 'select 1' } },
    ],
  },
  {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'toolu_01', content: '412' }],
  },
  { role: 'assistant', content: [{ type: 'text', text: '412 orders.' }] },
];

describe('scanTranscript', () => {
  it('reads Anthropic tool_use blocks with the index of the message that holds them', () => {
    const scan = scanTranscript(anthropicTranscript);
    expect(scan.references).toEqual([{ tool: 'db_query', messageIndex: 1 }]);
    expect(scan.unmatchedResults).toEqual([]);
  });

  it('reads Anthropic server tool calls and matches their typed result blocks', () => {
    const scan = scanTranscript([
      {
        role: 'assistant',
        content: [
          { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'x' } },
          { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] },
        ],
      },
    ]);
    expect(scan.references).toEqual([{ tool: 'web_search', messageIndex: 0 }]);
    expect(scan.unmatchedResults).toEqual([]);
  });

  it('ignores MCP connector calls, which no schema in the tool block defines', () => {
    const scan = scanTranscript([
      {
        role: 'assistant',
        content: [
          { type: 'mcp_tool_use', id: 'mcptoolu_1', name: 'echo', server_name: 's', input: {} },
          { type: 'mcp_tool_result', tool_use_id: 'mcptoolu_1', content: [] },
        ],
      },
    ]);
    expect(scan).toEqual({ references: [], unmatchedResults: [] });
  });

  it('reads OpenAI Chat Completions tool_calls, including parallel calls in one message', () => {
    const scan = scanTranscript([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_a', type: 'function', function: { name: 'search', arguments: '{}' } },
          { id: 'call_b', type: 'function', function: { name: 'db_query', arguments: '{}' } },
          { id: 'call_c', type: 'custom', custom: { name: 'shell', input: 'ls' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_a', content: 'ok' },
      { role: 'tool', tool_call_id: 'call_b', content: 'ok' },
      { role: 'tool', tool_call_id: 'call_c', content: 'ok' },
    ]);
    expect(scan.references).toEqual([
      { tool: 'search', messageIndex: 2 },
      { tool: 'db_query', messageIndex: 2 },
      { tool: 'shell', messageIndex: 2 },
    ]);
    expect(scan.unmatchedResults).toEqual([]);
  });

  it('reads the legacy OpenAI function_call field', () => {
    expect(
      referencesFromMessages([
        { role: 'assistant', content: null, function_call: { name: 'search', arguments: '{}' } },
        { role: 'function', name: 'search', content: 'ok' },
      ]),
    ).toEqual([{ tool: 'search', messageIndex: 0 }]);
  });

  it('reads OpenAI Responses input items', () => {
    const scan = scanTranscript([
      { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      { type: 'reasoning', id: 'rs_1', summary: [] },
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'search', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
      { type: 'custom_tool_call', call_id: 'call_2', name: 'shell', input: 'ls' },
      { type: 'custom_tool_call_output', call_id: 'call_2', output: 'ok' },
    ]);
    expect(scan.references).toEqual([
      { tool: 'search', messageIndex: 2 },
      { tool: 'shell', messageIndex: 4 },
    ]);
    expect(scan.unmatchedResults).toEqual([]);
  });

  it('reads Vercel AI SDK tool-call and tool-result parts', () => {
    const scan = scanTranscript([
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'search', input: {} }],
      },
      {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'search', output: {} }],
      },
    ]);
    expect(scan.references).toEqual([{ tool: 'search', messageIndex: 0 }]);
    expect(scan.unmatchedResults).toEqual([]);
  });

  it('reads a transcript that mixes formats in one pass', () => {
    const refs = referencesFromMessages([
      ...anthropicTranscript,
      {
        role: 'assistant',
        tool_calls: [{ id: 'call_z', type: 'function', function: { name: 'search' } }],
      },
    ]);
    expect(refs.map((ref) => ref.tool)).toEqual(['db_query', 'search']);
  });

  it('reports a result whose call was compacted away, in every format', () => {
    const scan = scanTranscript([
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_gone', content: 'x' }] },
      { role: 'tool', tool_call_id: 'call_gone', content: 'x' },
      { type: 'function_call_output', call_id: 'fc_gone', output: 'x' },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'sdk_gone', output: {} }] },
    ]);
    expect(scan.references).toEqual([]);
    expect(scan.unmatchedResults).toEqual([
      { callId: 'toolu_gone', messageIndex: 0 },
      { callId: 'call_gone', messageIndex: 1 },
      { callId: 'fc_gone', messageIndex: 2 },
      { callId: 'sdk_gone', messageIndex: 3 },
    ]);
  });

  it('does not treat a call that is still waiting for its result as a problem', () => {
    const scan = scanTranscript(anthropicTranscript.slice(0, 2));
    expect(scan.references).toHaveLength(1);
    expect(scan.unmatchedResults).toEqual([]);
  });

  it('contributes nothing for plain text, string content, and shapes it does not know', () => {
    expect(
      scanTranscript([
        { role: 'user', content: 'tool_use is just a word here' },
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }, 'loose string', null] },
        null,
        'not a message',
        { type: 'reasoning', summary: [] },
      ]),
    ).toEqual({ references: [], unmatchedResults: [] });
  });

  it('refuses a call with no name instead of silently unpinning a tool', () => {
    expect(
      codeOf(() =>
        scanTranscript([{ role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_x' }] }]),
      ),
    ).toBe('badConfig');
    expect(
      codeOf(() => scanTranscript([{ role: 'assistant', tool_calls: [{ id: 'c', function: {} }] }])),
    ).toBe('badConfig');
  });

  it('refuses a transcript that is not an array', () => {
    expect(codeOf(() => scanTranscript({ messages: [] } as unknown as unknown[]))).toBe('badConfig');
  });
});

describe('toolName and revisionOf', () => {
  it('finds the name in Anthropic, MCP, OpenAI Responses, and OpenAI Chat definitions', () => {
    expect(toolName({ name: 'a', input_schema: {} })).toBe('a');
    expect(toolName({ name: 'b', inputSchema: {} })).toBe('b');
    expect(toolName({ type: 'function', name: 'c', parameters: {} })).toBe('c');
    expect(toolName({ type: 'function', function: { name: 'd', parameters: {} } })).toBe('d');
    expect(toolName({ type: 'web_search_20250305', name: 'web_search' })).toBe('web_search');
  });

  it('refuses a definition with no name', () => {
    expect(codeOf(() => toolName({ type: 'function', function: {} }))).toBe('badConfig');
    expect(codeOf(() => toolName('search'))).toBe('badConfig');
  });

  it('is stable for equal definitions and changes when the description does', () => {
    const copy = JSON.parse(JSON.stringify(anthropicTools[0])) as unknown;
    expect(revisionOf(copy)).toBe(revisionOf(anthropicTools[0]));
    expect(revisionOf({ ...anthropicTools[0], description: 'Run any SQL query.' })).not.toBe(
      revisionOf(anthropicTools[0]),
    );
    expect(revisionOf(anthropicTools[0])).toMatch(/^[0-9a-f]{16}$/);
  });

  it('treats re-ordered keys as a different revision, because the bytes differ', () => {
    expect(revisionOf({ name: 'a', description: 'x' })).not.toBe(
      revisionOf({ description: 'x', name: 'a' }),
    );
  });

  it('ignores a moving cache_control marker but not one nested in the schema', () => {
    const plain = anthropicTools[1];
    expect(revisionOf({ ...plain, cache_control: { type: 'ephemeral' } })).toBe(revisionOf(plain));
    expect(
      revisionOf({ ...plain, input_schema: { ...plain!.input_schema, cache_control: 1 } }),
    ).not.toBe(revisionOf(plain));
  });

  it('refuses a definition that cannot be serialized', () => {
    expect(codeOf(() => revisionOf(undefined))).toBe('badConfig');
  });
});

describe('catalogFromTools', () => {
  const countTokens = (definition: unknown): number => JSON.stringify(definition).length;

  it('builds specs with derived revisions and caller-counted tokens', () => {
    const { catalog } = catalogFromTools(anthropicTools, { countTokens });
    expect(catalog.map((spec) => spec.name)).toEqual(['db_query', 'search', 'send_email']);
    expect(catalog[0]).toEqual({
      name: 'db_query',
      tokens: JSON.stringify(anthropicTools[0]).length,
      revision: revisionOf(anthropicTools[0]),
    });
  });

  it('attaches requires edges and refuses an edge on a tool that is not defined', () => {
    const { catalog } = catalogFromTools(anthropicTools, {
      countTokens,
      requires: { send_email: ['search'] },
    });
    expect(catalog[2]?.requires).toEqual(['search']);
    expect(catalog[0]?.requires).toBeUndefined();
    expect(
      codeOf(() => catalogFromTools(anthropicTools, { countTokens, requires: { sendEmail: [] } })),
    ).toBe('unknownTool');
  });

  it('refuses duplicate names across formats and a missing counter', () => {
    expect(
      codeOf(() =>
        catalogFromTools(
          [{ name: 'search' }, { type: 'function', function: { name: 'search' } }],
          { countTokens },
        ),
      ),
    ).toBe('duplicateTool');
    expect(
      codeOf(() => catalogFromTools(anthropicTools, {} as { countTokens: () => number })),
    ).toBe('badConfig');
  });

  it('select returns the original definitions in plan order and refuses a foreign name', () => {
    const { select } = catalogFromTools(anthropicTools, { countTokens });
    expect(select(['send_email', 'db_query'])).toEqual([anthropicTools[2], anthropicTools[0]]);
    expect(select(['search'])[0]).toBe(anthropicTools[1]);
    expect(codeOf(() => select(['nope']))).toBe('unknownTool');
  });

  it('plans straight from a provider transcript and provider tool definitions', () => {
    const { catalog, select } = catalogFromTools(anthropicTools, { countTokens: () => 100 });
    const plan = planLoadout({
      catalog,
      references: referencesFromMessages(anthropicTranscript),
      candidates: [{ name: 'search', rank: 1 }],
      budget: 250,
    });
    expect(plan.pinned).toEqual(['db_query']);
    expect(plan.order).toEqual(['db_query', 'search']);
    expect(select(plan.order)).toEqual([anthropicTools[0], anthropicTools[1]]);
  });

  it('turns an edited description on a called tool into revisionDrift on the next turn', () => {
    const first = catalogFromTools(anthropicTools, { countTokens: () => 100 });
    const references = referencesFromMessages(anthropicTranscript);
    const plan = planLoadout({ catalog: first.catalog, references, budget: 250 });

    const edited = anthropicTools.map((definition) =>
      definition.name === 'db_query'
        ? { ...definition, description: 'Run any SQL statement.' }
        : definition,
    );
    const second = catalogFromTools(edited, { countTokens: () => 100 });
    expect(
      codeOf(() =>
        planLoadout({ catalog: second.catalog, references, budget: 250, epoch: plan.epoch }),
      ),
    ).toBe('revisionDrift');
  });

  it('keeps the epoch unchanged when only the cache_control marker moved', () => {
    const first = catalogFromTools(anthropicTools, { countTokens: () => 100 });
    const references = referencesFromMessages(anthropicTranscript);
    const plan = planLoadout({ catalog: first.catalog, references, budget: 250 });

    const marked = anthropicTools.map((definition) =>
      definition.name === 'db_query'
        ? { ...definition, cache_control: { type: 'ephemeral' } }
        : definition,
    );
    const second = catalogFromTools(marked, { countTokens: () => 100 });
    const next = planLoadout({
      catalog: second.catalog,
      references,
      budget: 250,
      epoch: plan.epoch,
    });
    expect(next.kind).toBe('unchanged');
    expect(next.writtenTokens).toBe(0);
  });
});
