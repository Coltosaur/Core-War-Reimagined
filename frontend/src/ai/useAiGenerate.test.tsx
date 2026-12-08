import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FromWorker, ToWorker } from '../benchmark/protocol';
import type { WorkerLike } from '../benchmark/pool';
import type { MessagesClient } from './agent';
import { setApiKey } from './settings';
import { useAiGenerate, type GenerateRequest } from './useAiGenerate';

/** Every job: all wins. Optionally never answers, to test Stop. */
class FakeWorker implements WorkerLike {
  static all: FakeWorker[] = [];
  static hang = false;
  onmessage: ((e: MessageEvent<FromWorker>) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  terminated = false;
  constructor() {
    FakeWorker.all.push(this);
  }
  private reply(m: FromWorker) {
    setTimeout(() => this.onmessage?.({ data: m } as MessageEvent<FromWorker>), 0);
  }
  postMessage(m: ToWorker) {
    if (m.type === 'init') return this.reply({ type: 'ready' });
    if (FakeWorker.hang) return;
    this.reply({ type: 'result', job: m.job, wins: m.job.count, ties: 0, losses: 0 });
  }
  terminate() {
    this.terminated = true;
  }
}

const reply = (stop_reason: string, content: unknown[]) => ({
  id: 'm',
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  content,
  stop_reason,
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
});

function scripted(replies: unknown[]) {
  const keys: string[] = [];
  const bodies: { messages: { content: unknown }[] }[] = [];
  const create = vi.fn(async (body: (typeof bodies)[number], opts?: { signal?: AbortSignal }) => {
    bodies.push(body);
    opts?.signal?.throwIfAborted();
    return replies.shift();
  });
  const factory = (key: string) => {
    keys.push(key);
    return { create } as unknown as MessagesClient;
  };
  return { factory, keys, bodies, create };
}

const opp = (id: string) => ({ id, label: id, source: `MOV 0, 1 ; ${id}` });
const req = (over: Partial<GenerateRequest> = {}): GenerateRequest => ({
  owner: 'u1',
  request: 'a bomber',
  ruleset: 'tiny',
  opponents: [opp('Imp'), opp('Dwarf')],
  rounds: 4,
  maxTests: 3,
  ...over,
});

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  FakeWorker.all = [];
  FakeWorker.hang = false;
});

describe('useAiGenerate', () => {
  it('asks for a key before calling anything', async () => {
    const s = scripted([]);
    const { result } = renderHook(() => useAiGenerate(() => new FakeWorker(), s.factory));
    await act(() => result.current.start(req()));
    expect(result.current.status).toMatchObject({
      kind: 'error',
      message: expect.stringMatching(/API key/),
    });
    expect(s.create).not.toHaveBeenCalled();
  });

  it('never uses a key saved by another account', async () => {
    setApiKey('sk-ant-someone-else', true, 'u2');
    const s = scripted([]);
    const { result } = renderHook(() => useAiGenerate(() => new FakeWorker(), s.factory));
    await act(() => result.current.start(req()));
    expect(result.current.status).toMatchObject({ kind: 'error' });
    expect(s.keys).toEqual([]);
  });

  it("benchmarks Claude's warrior on workers and reports the scores to it", async () => {
    setApiKey('sk-ant-k', false, 'u1');
    const s = scripted([
      reply('tool_use', [
        { type: 'tool_use', id: 't', name: 'test_warrior', input: { source: ';name B\nJMP 0' } },
      ]),
      reply('end_turn', [{ type: 'text', text: 'B wins everything.' }]),
    ]);
    const { result } = renderHook(() => useAiGenerate(() => new FakeWorker(), s.factory));
    await act(() => result.current.start(req()));

    expect(result.current.status).toEqual({ kind: 'done' });
    expect(s.keys).toEqual(['sk-ant-k']);
    const test = result.current.events.find((e) => e.kind === 'test');
    expect(test).toMatchObject({
      outcome: {
        ok: true,
        rows: [
          { label: 'Imp', wins: 4, ties: 0, losses: 0 },
          { label: 'Dwarf', wins: 4, ties: 0, losses: 0 },
        ],
        score: 24,
        maxScore: 24,
      },
    });
    // The ruleset's real limits and the opponents' sources are in the brief.
    expect(String(s.bodies[0].messages[0].content)).toMatch(
      /Core size 800, at most 20 instructions/,
    );
    expect(String(s.bodies[0].messages[0].content)).toMatch(/--- Dwarf ---\nMOV 0, 1 ; Dwarf/);
    expect(FakeWorker.all.every((w) => w.terminated)).toBe(true);
  });

  it('a warrior over the length limit is reported without running the benchmark', async () => {
    setApiKey('sk-ant-k', false, 'u1');
    const { parseWarrior } = await import('core-war-engine');
    vi.mocked(parseWarrior).mockImplementation(
      (src: string) =>
        ({ instructionCount: () => (src.includes('LONG') ? 50 : 1), free() {} }) as never,
    );
    const s = scripted([
      reply('tool_use', [
        { type: 'tool_use', id: 't', name: 'test_warrior', input: { source: 'LONG' } },
      ]),
      reply('end_turn', []),
    ]);
    const { result } = renderHook(() => useAiGenerate(() => new FakeWorker(), s.factory));
    await act(() => result.current.start(req()));
    expect(result.current.events[0]).toMatchObject({
      outcome: { ok: false, error: '50 instructions; this ruleset allows at most 20.' },
    });
    expect(FakeWorker.all).toHaveLength(0);
    vi.mocked(parseWarrior).mockReset();
  });

  it('Stop during a test cancels the workers and ends quietly', async () => {
    setApiKey('sk-ant-k', false, 'u1');
    FakeWorker.hang = true;
    const s = scripted([
      reply('tool_use', [
        { type: 'tool_use', id: 't', name: 'test_warrior', input: { source: 'JMP 0' } },
      ]),
    ]);
    const { result } = renderHook(() => useAiGenerate(() => new FakeWorker(), s.factory));
    let running!: Promise<void>;
    act(() => {
      running = result.current.start(req());
    });
    await waitFor(() => expect(result.current.status).toEqual({ kind: 'running', testing: true }));
    act(() => result.current.stop());
    await act(() => running);
    expect(result.current.status).toEqual({ kind: 'stopped' });
    expect(FakeWorker.all.every((w) => w.terminated)).toBe(true);
    expect(s.create).toHaveBeenCalledTimes(1);
  });

  it('shows API failures as a readable error', async () => {
    setApiKey('sk-ant-k', false, 'u1');
    const s = scripted([]);
    s.create.mockRejectedValueOnce(new Error('boom'));
    const { result } = renderHook(() => useAiGenerate(() => new FakeWorker(), s.factory));
    await act(() => result.current.start(req()));
    expect(result.current.status).toEqual({ kind: 'error', message: 'boom' });
  });
});
