import Anthropic from '@anthropic-ai/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/config';
import {
  AgentError,
  agentErrorMessage,
  describeOutcome,
  runAgent,
  type AgentEvent,
  type MessagesClient,
  type TestOutcome,
} from './agent';

type Block = Record<string, unknown>;
const reply = (stop_reason: string, content: Block[]) => ({
  id: 'msg',
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  content,
  stop_reason,
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
});
const testCall = (id: string, input: unknown) => ({
  type: 'tool_use',
  id,
  name: 'test_warrior',
  input,
});

/** A client that answers with `replies` in order and records each request. */
function scripted(replies: ReturnType<typeof reply>[]) {
  const requests: Record<string, unknown>[] = [];
  const client = {
    create: vi.fn(async (body: Record<string, unknown>) => {
      requests.push(structuredClone(body));
      const r = replies.shift();
      if (!r) throw new Error('no more replies');
      return r;
    }),
  } as unknown as MessagesClient;
  return { client, requests };
}

const ok: TestOutcome = {
  ok: true,
  instructions: 3,
  rows: [{ label: 'Imp', wins: 5, ties: 5, losses: 0 }],
  score: 20,
  maxScore: 30,
};
const brief = { request: 'a bomber', context: 'Ruleset: Tiny.', maxTests: 2 };

describe('runAgent', () => {
  it('runs test_warrior, sends the result back, and stops at end_turn', async () => {
    const { client, requests } = scripted([
      reply('tool_use', [
        { type: 'text', text: 'Trying a dwarf.' },
        testCall('t1', { source: ';name D\nJMP 0' }),
      ]),
      reply('end_turn', [{ type: 'text', text: 'Done: D scored 67%.' }]),
    ]);
    const test = vi.fn(async () => ok);
    const events: AgentEvent[] = [];
    await runAgent({
      client,
      model: 'claude-opus-5-5',
      brief,
      test,
      onEvent: (e) => events.push(e),
    });

    expect(test).toHaveBeenCalledWith(';name D\nJMP 0');
    expect(events.map((e) => e.kind)).toEqual(['text', 'test', 'text']);
    const second = requests[1].messages as { role: string; content: Block[] }[];
    expect(second).toHaveLength(3);
    expect(second[2].content[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 't1',
      is_error: false,
      content: describeOutcome(ok),
    });
    // The player's request is fenced, and the budget is stated.
    expect(String((requests[0].messages as Block[])[0].content)).toMatch(
      /at most 2 times[\s\S]*<request>\na bomber\n<\/request>/,
    );
  });

  it('uses adaptive thinking, and refusal fallbacks where the model has them', async () => {
    const opus = scripted([reply('end_turn', [])]);
    await runAgent({
      client: opus.client,
      model: 'claude-opus-5-5',
      brief,
      test: vi.fn(),
      onEvent: () => {},
    });
    expect(opus.requests[0]).toMatchObject({
      model: 'claude-opus-5-5',
      thinking: { type: 'adaptive' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    const haiku = scripted([reply('end_turn', [])]);
    await runAgent({
      client: haiku.client,
      model: 'claude-haiku-5-5',
      brief,
      test: vi.fn(),
      onEvent: () => {},
    });
    expect(haiku.requests[0]).not.toHaveProperty('fallbacks');
  });

  it('enforces the test budget and rejects malformed calls without running them', async () => {
    const { client, requests } = scripted([
      reply('tool_use', [testCall('a', { source: 'x' }), testCall('b', { source: 'y' })]),
      reply('tool_use', [testCall('c', { source: 'z' }), testCall('d', { nope: 1 })]),
      reply('end_turn', []),
    ]);
    const test = vi.fn(async () => ok);
    await runAgent({ client, model: 'claude-opus-5-5', brief, test, onEvent: () => {} });
    expect(test).toHaveBeenCalledTimes(2);
    const results = (requests[2].messages as { content: Block[] }[])[4].content;
    expect(results.map((r) => r.is_error)).toEqual([true, true]);
    expect(results[0].content).toMatch(/budget is used up/);
    // Once the budget is spent, Claude is asked for its summary, not more tests.
    expect(requests[0]).not.toHaveProperty('tool_choice');
    expect(requests[1]).toMatchObject({ tool_choice: { type: 'none' } });
  });

  it('a parse failure goes back to Claude as an error result', async () => {
    const { client, requests } = scripted([
      reply('tool_use', [testCall('a', { source: 'BAD' })]),
      reply('end_turn', []),
    ]);
    const bad: TestOutcome = { ok: false, error: 'Parse error: unknown opcode BAD' };
    await runAgent({
      client,
      model: 'claude-opus-5-5',
      brief,
      test: async () => bad,
      onEvent: () => {},
    });
    expect((requests[1].messages as { content: Block[] }[])[2].content[0]).toMatchObject({
      is_error: true,
      content: 'Parse error: unknown opcode BAD',
    });
  });

  it('stops with a readable error on a refusal', async () => {
    const { client } = scripted([reply('refusal', [])]);
    await expect(
      runAgent({ client, model: 'claude-opus-5-5', brief, test: vi.fn(), onEvent: () => {} }),
    ).rejects.toBeInstanceOf(AgentError);
  });

  it('running out of output tokens is an error, not a finished run', async () => {
    const { client } = scripted([reply('max_tokens', [{ type: 'text', text: 'Let me th' }])]);
    await expect(
      runAgent({ client, model: 'claude-opus-5-5', brief, test: vi.fn(), onEvent: () => {} }),
    ).rejects.toThrow(/ran out of output space/);
  });

  it('never loops past the turn cap', async () => {
    const loop = Array.from({ length: 10 }, (_, i) =>
      reply('tool_use', [testCall(`t${i}`, { source: 'x' })]),
    );
    const { client } = scripted(loop);
    await runAgent({
      client,
      model: 'claude-opus-5-5',
      brief,
      test: async () => ok,
      onEvent: () => {},
    });
    expect(client.create).toHaveBeenCalledTimes(brief.maxTests + 2);
    const last = vi.mocked(client.create).mock.calls.at(-1)![0] as { tool_choice?: unknown };
    expect(last.tool_choice).toEqual({ type: 'none' });
  });
});

describe('the API key', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('goes only to api.anthropic.com, never to the Core War API', async () => {
    const KEY = 'sk-ant-test-0123456789';
    const calls: { url: string; headers: Headers; body: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, initArg?: RequestInit) => {
        const req = new Request(input, initArg);
        calls.push({ url: req.url, headers: req.headers, body: await req.text() });
        return new Response(JSON.stringify(reply('end_turn', [{ type: 'text', text: 'hi' }])), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    const client = new Anthropic({ apiKey: KEY, dangerouslyAllowBrowser: true, maxRetries: 0 }).beta
      .messages;
    await runAgent({ client, model: 'claude-opus-5-5', brief, test: vi.fn(), onEvent: () => {} });

    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(new URL(c.url).origin).toBe('https://api.anthropic.com');
      expect(c.url.startsWith(API_BASE)).toBe(false);
    }
    // And nothing carrying it went anywhere else.
    const carrying = calls.filter(
      (c) => c.body.includes(KEY) || [...c.headers.values()].some((v) => v.includes(KEY)),
    );
    expect(carrying.every((c) => new URL(c.url).origin === 'https://api.anthropic.com')).toBe(true);
    expect(carrying.length).toBeGreaterThan(0);
  });

  it('a rejected key gets a message pointing at the settings', () => {
    const err = Anthropic.APIError.generate(401, { type: 'error' }, 'bad key', new Headers());
    expect(agentErrorMessage(err)).toMatch(/rejected your API key/);
    const low = Anthropic.APIError.generate(
      400,
      {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'Your credit balance is too low.' },
      },
      undefined,
      new Headers(),
    );
    expect(agentErrorMessage(low)).toBe('Anthropic API error: Your credit balance is too low.');
  });
});
