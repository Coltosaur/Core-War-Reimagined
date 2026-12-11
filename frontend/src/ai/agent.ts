import Anthropic from '@anthropic-ai/sdk';
import type { AiModel } from './settings';

/** What testing one warrior produced, as shown to the player and to Claude. */
export type TestOutcome =
  | { ok: false; error: string }
  | {
      ok: true;
      instructions: number;
      rows: { label: string; wins: number; ties: number; losses: number }[];
      score: number;
      maxScore: number;
    };

export type AgentEvent =
  { kind: 'text'; text: string } | { kind: 'test'; source: string; outcome: TestOutcome };

export type AgentBrief = {
  /** The player's description of the warrior they want. */
  request: string;
  /** Ruleset facts and opponents, rendered by the caller. */
  context: string;
  maxTests: number;
};

/** The parts of the SDK client the loop uses (a fake in tests). */
export type MessagesClient = Pick<Anthropic['beta']['messages'], 'create'>;

export const SYSTEM_PROMPT = `You write Core War warriors in Redcode for a player.

The simulator implements ICWS '94: all 16 opcodes (DAT MOV ADD SUB MUL DIV MOD JMP JMZ JMN DJN SPL SEQ SNE SLT NOP, CMP is not accepted: write SEQ), all 8 addressing modes (# $ @ * { } < >), all 7 modifiers, labels, EQU, FOR/ROF, arithmetic expressions, ORG and END. Each file holds one warrior; PIN and ;assert are not supported (;assert is ignored as a comment). Division by zero kills the process. Executing DAT kills the process.

Work like a Core War player: pick a strategy that suits the request and the ruleset (core size and length limit matter a lot), write it, test it with the test_warrior tool, read the scores, and revise. Each test plays your warrior against every opponent and reports wins, ties and losses. Always send the complete source, starting with a ;name line. Stay within the test budget you are given.

When you are done, reply with a short plain-text summary: which tested version is best, how it works, and how it scored. Do not use Markdown headings or HTML.`;

export const TEST_TOOL: Anthropic.Beta.BetaTool = {
  name: 'test_warrior',
  description:
    'Parse a complete Redcode warrior and benchmark it against the opponents under the ruleset. Returns a parse error, or wins/ties/losses per opponent and the total score.',
  strict: true,
  input_schema: {
    type: 'object',
    properties: {
      source: {
        type: 'string',
        description: 'The complete Redcode source, starting with a ;name line.',
      },
    },
    required: ['source'],
    additionalProperties: false,
  },
};

/** Models with a server-side refusal fallback (Haiku 5.5 has none). */
const FALLBACK_MODELS: ReadonlySet<string> = new Set([
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-fable-5-2',
]);

export class AgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentError';
  }
}

export function describeOutcome(o: TestOutcome): string {
  if (!o.ok) return o.error;
  const lines = o.rows.map(
    (r) => `- ${r.label}: ${r.wins} wins, ${r.ties} ties, ${r.losses} losses`,
  );
  const pct = o.maxScore > 0 ? Math.round((100 * o.score) / o.maxScore) : 0;
  return `Parsed (${o.instructions} instructions).\n${lines.join('\n')}\nScore: ${o.score} of ${o.maxScore} (${pct}%).`;
}

const MAX_SOURCE = 20_000;

/**
 * Lets Claude write, test and revise a warrior (#201). A manual tool loop:
 * test_warrior runs here in the browser (parse + the #199 benchmark), and
 * the player sees every message and test as it happens.
 */
export async function runAgent(opts: {
  client: MessagesClient;
  model: AiModel;
  brief: AgentBrief;
  test: (source: string) => Promise<TestOutcome>;
  onEvent: (e: AgentEvent) => void;
  signal?: AbortSignal;
}): Promise<void> {
  const { client, model, brief, test, onEvent, signal } = opts;
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    {
      role: 'user',
      content: `${brief.context}\n\nYou can call test_warrior at most ${brief.maxTests} times.\n\nThe player's request:\n<request>\n${brief.request}\n</request>`,
    },
  ];
  let tests = 0;
  // Every test is one turn; two more for the first message and the summary.
  const turns = brief.maxTests + 2;
  for (let turn = 0; turn < turns; turn++) {
    // Once the budget is spent, or on the last turn, no more tool calls:
    // Claude has to write its summary.
    const wrapUp = tests >= brief.maxTests || turn === turns - 1;
    const response = await client.create(
      {
        model,
        max_tokens: 16000,
        system: SYSTEM_PROMPT,
        tools: [TEST_TOOL],
        ...(wrapUp ? { tool_choice: { type: 'none' as const } } : {}),
        thinking: { type: 'adaptive' },
        output_config: { effort: 'high' },
        cache_control: { type: 'ephemeral' },
        messages,
        ...(FALLBACK_MODELS.has(model)
          ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }
          : {}),
      },
      { signal },
    );
    // Sent back unchanged (thinking and fallback blocks included).
    messages.push({ role: 'assistant', content: response.content });

    for (const block of response.content) {
      if (block.type === 'text' && block.text.trim()) onEvent({ kind: 'text', text: block.text });
    }
    if (response.stop_reason === 'refusal') {
      throw new AgentError('Claude declined this request. Try describing the warrior differently.');
    }
    if (response.stop_reason === 'pause_turn') continue;
    if (response.stop_reason === 'max_tokens') {
      throw new AgentError('Claude ran out of output space before finishing. Try again.');
    }
    if (response.stop_reason === 'model_context_window_exceeded') {
      throw new AgentError('The conversation got too long for the model. Try fewer tests.');
    }
    if (response.stop_reason !== 'tool_use') return;

    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const block of response.content) {
      if (block.type !== 'tool_use') continue;
      const input = block.input as { source?: unknown } | null;
      const source = input?.source;
      if (block.name !== TEST_TOOL.name || typeof source !== 'string') {
        results.push({
          type: 'tool_result',
          tool_use_id: block.id,
          is_error: true,
          content: 'Call test_warrior with {"source": "<complete Redcode>"}.',
        });
      } else if (source.length > MAX_SOURCE) {
        results.push({
          type: 'tool_result',
          tool_use_id: block.id,
          is_error: true,
          content: `Source is too long (${source.length} characters; limit ${MAX_SOURCE}).`,
        });
      } else if (tests >= brief.maxTests) {
        results.push({
          type: 'tool_result',
          tool_use_id: block.id,
          is_error: true,
          content: 'The test budget is used up. Summarize your best tested warrior now.',
        });
      } else {
        tests++;
        const outcome = await test(source);
        signal?.throwIfAborted();
        onEvent({ kind: 'test', source, outcome });
        results.push({
          type: 'tool_result',
          tool_use_id: block.id,
          is_error: !outcome.ok,
          content: describeOutcome(outcome),
        });
      }
    }
    messages.push({ role: 'user', content: results });
  }
}

/** A message for the player from anything the loop or SDK throws. */
export function agentErrorMessage(e: unknown): string {
  if (e instanceof AgentError) return e.message;
  if (e instanceof Anthropic.AuthenticationError) {
    return 'Anthropic rejected your API key. Check it in Account Settings.';
  }
  if (e instanceof Anthropic.PermissionDeniedError) {
    return "Your API key isn't allowed to use this model. Pick another in Account Settings.";
  }
  if (e instanceof Anthropic.RateLimitError) {
    return 'Rate limited by Anthropic. Wait a minute and try again.';
  }
  if (e instanceof Anthropic.APIConnectionError) {
    return "Couldn't reach api.anthropic.com. Check your connection.";
  }
  if (e instanceof Anthropic.APIError) {
    if (e.status === 529 || e.status === 503) {
      return 'Anthropic is overloaded right now. Try again in a minute.';
    }
    // The SDK's message is the status plus the raw JSON body; show the
    // API's own sentence instead when there is one.
    const inner = (e.error as { error?: { message?: unknown } } | undefined)?.error?.message;
    return `Anthropic API error: ${typeof inner === 'string' ? inner : e.message}`;
  }
  return e instanceof Error ? e.message : String(e);
}
