import { LoadoutError, type ToolReference, type ToolSpec } from './types.js';

/**
 * Adapters from the shapes a caller actually has to the shapes the planner
 * takes.
 *
 * `planLoadout` wants `references` and a `catalog` with a `revision` on every
 * tool. Nobody has those. What a caller has is a transcript in a provider's
 * wire format and an array of tool definitions in the same format, and the
 * glue between the two is where the planner's guarantees are easiest to lose:
 * a hand-written transcript walk that reads `tool_calls` and forgets content
 * blocks pins nothing, and a revision that is typed in by hand is a revision
 * that does not change when the description does.
 *
 * Nothing here calls a provider or counts a token. The shapes are read
 * structurally, so no SDK is imported and a transcript that mixes formats
 * (which is what a provider-fallback path produces) is read in one pass.
 */

/** A tool result that is still in the transcript after its call has gone. */
export interface UnmatchedResult {
  callId: string;
  messageIndex: number;
}

export interface TranscriptScan {
  /** One entry per surviving call, in transcript order. Pass to `planLoadout`. */
  references: ToolReference[];
  /**
   * Results whose call is not in the transcript.
   *
   * This is what compaction leaves behind when it evicts an assistant message
   * and keeps the user message that answered it. Providers reject the request
   * outright, and the tool the result belonged to is no longer pinned, so the
   * failure arrives as a 400 rather than as a plan that looks wrong.
   */
  unmatchedResults: UnmatchedResult[];
}

type Bag = Record<string, unknown>;

function isBag(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Block types that are a call. `mcp_tool_use` is deliberately absent: those
 * tools are defined by the connector's server entry rather than by a schema in
 * the tool block, so there is nothing in the catalog for them to pin.
 */
const CALL_BLOCKS = new Set(['tool_use', 'server_tool_use', 'tool-call']);
const CALL_ITEMS = new Set(['function_call', 'custom_tool_call']);
const RESULT_ITEMS = new Set(['function_call_output', 'custom_tool_call_output']);

/**
 * Read the surviving tool calls out of a transcript.
 *
 * Understands, by structure alone:
 *
 *   Anthropic Messages: `tool_use` and `server_tool_use` content blocks,
 *   answered by `tool_result` (or any block carrying `tool_use_id`).
 *
 *   OpenAI Chat Completions: `tool_calls[].function.name` (and `.custom.name`),
 *   the legacy `function_call`, answered by `role: 'tool'` with `tool_call_id`.
 *
 *   OpenAI Responses: `function_call` and `custom_tool_call` input items,
 *   answered by the matching `*_output` item with `call_id`.
 *
 *   Vercel AI SDK model messages: `tool-call` parts with `toolName`, answered
 *   by `tool-result` parts with `toolCallId`.
 *
 * Run it on the transcript you are about to send, after compaction, for the
 * reason given on `LoadoutInput.references`. A message it does not recognise
 * contributes nothing rather than throwing, because a transcript legitimately
 * contains shapes this module has no opinion about. A call with no name does
 * throw, because skipping it would silently unpin a tool.
 */
export function scanTranscript(messages: readonly unknown[]): TranscriptScan {
  if (!Array.isArray(messages)) {
    throw new LoadoutError(
      'The transcript must be an array of messages (or Responses API input items). Pass the same array you are about to send as `messages` or `input`, after your own compaction has run.',
      'badConfig',
    );
  }

  const references: ToolReference[] = [];
  const callIds = new Set<string>();
  const results: UnmatchedResult[] = [];

  const call = (name: unknown, id: unknown, messageIndex: number, shape: string): void => {
    const tool = text(name);
    if (tool === undefined) {
      throw new LoadoutError(
        `Message ${messageIndex} holds a ${shape} with no tool name. A call that cannot be attributed to a tool cannot pin one, and dropping it quietly would let the planner release a tool the transcript still shows being used. Fix the message or remove it before planning.`,
        'badConfig',
      );
    }
    references.push({ tool, messageIndex });
    const callId = text(id);
    if (callId !== undefined) callIds.add(callId);
  };

  const result = (id: unknown, messageIndex: number): void => {
    const callId = text(id);
    if (callId !== undefined) results.push({ callId, messageIndex });
  };

  for (let i = 0; i < messages.length; i++) {
    const message: unknown = messages[i];
    if (!isBag(message)) continue;

    // OpenAI Responses API: calls and outputs are top-level input items.
    const itemType = text(message.type);
    if (itemType !== undefined && CALL_ITEMS.has(itemType)) {
      call(message.name, message.call_id, i, `"${itemType}" item`);
      continue;
    }
    if (itemType !== undefined && RESULT_ITEMS.has(itemType)) {
      result(message.call_id, i);
      continue;
    }

    // OpenAI Chat Completions.
    if (Array.isArray(message.tool_calls)) {
      for (const entry of message.tool_calls as unknown[]) {
        if (!isBag(entry)) continue;
        const body = isBag(entry.function) ? entry.function : isBag(entry.custom) ? entry.custom : entry;
        call(body.name, entry.id, i, 'tool_calls entry');
      }
    }
    if (isBag(message.function_call)) {
      call(message.function_call.name, undefined, i, 'legacy function_call');
    }
    if (message.role === 'tool' && message.tool_call_id !== undefined) {
      result(message.tool_call_id, i);
    }

    // Anthropic content blocks and AI SDK parts.
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content as unknown[]) {
      if (!isBag(block)) continue;
      const blockType = text(block.type);
      if (blockType === undefined) continue;
      if (CALL_BLOCKS.has(blockType)) {
        if (blockType === 'tool-call') call(block.toolName, block.toolCallId, i, '"tool-call" part');
        else call(block.name, block.id, i, `"${blockType}" block`);
      } else if (blockType === 'tool-result') {
        result(block.toolCallId, i);
      } else if (block.tool_use_id !== undefined && blockType !== 'mcp_tool_result') {
        result(block.tool_use_id, i);
      }
    }
  }

  return {
    references,
    unmatchedResults: results.filter((entry) => !callIds.has(entry.callId)),
  };
}

/** `scanTranscript(messages).references`, for the common case. */
export function referencesFromMessages(messages: readonly unknown[]): ToolReference[] {
  return scanTranscript(messages).references;
}

/**
 * The name the model calls a tool definition by.
 *
 * Reads Anthropic and MCP definitions (`name`), OpenAI Responses function
 * tools (`name`), and OpenAI Chat Completions tools (`function.name`).
 */
export function toolName(definition: unknown): string {
  if (isBag(definition)) {
    const direct = text(definition.name);
    if (direct !== undefined) return direct;
    if (isBag(definition.function)) {
      const nested = text(definition.function.name);
      if (nested !== undefined) return nested;
    }
  }
  throw new LoadoutError(
    'A tool definition has no name at `name` or `function.name`. The name is how a transcript call is matched to a schema, so a definition without one cannot be pinned, ranked, or emitted.',
    'badConfig',
  );
}

/**
 * A revision derived from the definition itself, so it cannot fall out of step
 * with the schema body.
 *
 * Key order is hashed as given and not canonicalised. The provider caches the
 * bytes it was sent, and a definition whose properties were re-ordered by a
 * code generator is a different prefix even though it is the same schema.
 * Reporting those two as equal is the comfortable answer and the wrong one.
 *
 * A top-level `cache_control` is left out, because the breakpoint marker moves
 * to whichever tool is last and is not part of the content being cached.
 * Hashing it would report drift on a tool every time the block grew past it.
 */
export function revisionOf(definition: unknown): string {
  let subject: unknown = definition;
  if (isBag(definition) && 'cache_control' in definition) {
    const { cache_control: _marker, ...rest } = definition;
    subject = rest;
  }
  const serialized = JSON.stringify(subject);
  if (serialized === undefined) {
    throw new LoadoutError(
      'A tool definition could not be serialized to JSON, so no revision can be derived from it. Pass the plain definition object you send to the provider.',
      'badConfig',
    );
  }
  // FNV-1a, 64 bit. Not cryptographic and does not need to be: it separates
  // revisions of one tool from each other, and runs anywhere BigInt does.
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < serialized.length; i++) {
    hash ^= BigInt(serialized.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

export interface CatalogFromToolsOptions<T> {
  /**
   * Token cost of one serialized definition, from the provider's tokenizer.
   *
   * Still required and still yours. See `ToolSpec.tokens` for why there is no
   * estimator behind this.
   */
  countTokens: (definition: T, name: string) => number;
  /** `requires` edges by tool name, since no provider format carries them. */
  requires?: Readonly<Record<string, readonly string[]>>;
}

export interface ToolCatalog<T> {
  /** Pass as `catalog`. */
  catalog: ToolSpec[];
  /** Map `plan.order` back to the definitions to send, in plan order. */
  select: (order: readonly string[]) => T[];
}

/**
 * Build a planner catalog from provider tool definitions.
 *
 * Each tool's `revision` is derived with `revisionOf`, so editing a
 * description shows up as `revisionDrift` on the next turn without anyone
 * remembering to bump a string.
 */
export function catalogFromTools<T>(
  tools: readonly T[],
  options: CatalogFromToolsOptions<T>,
): ToolCatalog<T> {
  if (!Array.isArray(tools)) {
    throw new LoadoutError(
      'The tools must be an array of provider tool definitions, the same objects you would send as `tools`.',
      'badConfig',
    );
  }
  if (typeof options?.countTokens !== 'function') {
    throw new LoadoutError(
      'catalogFromTools needs a countTokens function. Token counts feed every budget comparison in the planner and there is no estimator here on purpose, so count each serialized definition with the provider\'s tokenizer.',
      'badConfig',
    );
  }

  const requires = options.requires ?? {};
  const definitions = new Map<string, T>();
  const catalog: ToolSpec[] = [];

  for (const definition of tools as readonly T[]) {
    const name = toolName(definition);
    if (definitions.has(name)) {
      throw new LoadoutError(
        `Two tool definitions are named "${name}". The model calls tools by name, so the second definition would be unreachable and the first would be priced with the wrong schema half the time.`,
        'duplicateTool',
      );
    }
    definitions.set(name, definition);
    const edges = Object.prototype.hasOwnProperty.call(requires, name) ? requires[name] : undefined;
    catalog.push({
      name,
      tokens: options.countTokens(definition, name),
      revision: revisionOf(definition),
      ...(edges !== undefined ? { requires: edges } : {}),
    });
  }

  for (const name of Object.keys(requires)) {
    if (!definitions.has(name)) {
      throw new LoadoutError(
        `The requires map has edges for "${name}", which is not among the tool definitions. An edge on a tool that does not exist protects nothing, and it usually means a tool was renamed and its coupling was left behind.`,
        'unknownTool',
      );
    }
  }

  const select = (order: readonly string[]): T[] =>
    order.map((name) => {
      const definition = definitions.get(name);
      if (definition === undefined) {
        throw new LoadoutError(
          `"${name}" is not among the tool definitions this catalog was built from, so there is no schema to send for it. Pass the order from a plan made against this catalog.`,
          'unknownTool',
        );
      }
      return definition;
    });

  return { catalog, select };
}
