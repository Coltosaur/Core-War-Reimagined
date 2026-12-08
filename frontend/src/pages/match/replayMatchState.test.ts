import { beforeEach, describe, expect, it, vi } from 'vitest';

const preset = vi.fn();
const withConfig = vi.fn();
const plain = vi.fn();
const free = vi.fn();

vi.mock('core-war-engine', () => ({
  MatchConfig: { preset: (id: string) => preset(id) },
  MatchState: Object.assign(
    function MatchState(core: number, steps: number) {
      plain(core, steps);
    },
    { withConfig: (c: unknown) => withConfig(c) },
  ),
}));

const { replayMatchState } = await import('./replayMatchState');

describe('replayMatchState', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    preset.mockImplementation((id: string) =>
      id === 'nano'
        ? { coreSize: 80, maxSteps: 800, free }
        : { coreSize: 8000, maxSteps: 80000, free },
    );
  });

  it('builds from the preset so per-ruleset limits apply', () => {
    replayMatchState({ ruleset: 'nano', core_size: 80, max_steps: 800 });
    expect(preset).toHaveBeenCalledWith('nano');
    expect(withConfig).toHaveBeenCalledWith(
      expect.objectContaining({ coreSize: 80, maxSteps: 800 }),
    );
    expect(free).toHaveBeenCalledOnce();
    expect(plain).not.toHaveBeenCalled();
  });

  it('refuses a payload whose sizes disagree with its ruleset', () => {
    expect(() => replayMatchState({ ruleset: 'nano', core_size: 8000, max_steps: 80000 })).toThrow(
      /ruleset nano is 80\/800/,
    );
    expect(withConfig).not.toHaveBeenCalled();
    expect(free).toHaveBeenCalledOnce();
  });

  it('keeps the plain constructor for pre-ruleset payloads', () => {
    replayMatchState({ core_size: 8000, max_steps: 80000 });
    expect(plain).toHaveBeenCalledWith(8000, 80000);
    expect(preset).not.toHaveBeenCalled();
  });
});
