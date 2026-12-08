import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RulesetControls from './RulesetControls';
import type { BattleRules } from './battleRules';

const targeted: BattleRules = { ruleset: 'tiny', placement: { kind: 'targeted', offset: 300 } };

function renderControls(rules = targeted) {
  const onChange = vi.fn();
  render(<RulesetControls rules={rules} onChange={onChange} onReroll={vi.fn()} disabled={false} />);
  return {
    onChange,
    // Only present in targeted mode.
    get input() {
      return screen.getByRole('spinbutton') as HTMLInputElement;
    },
  };
}

afterEach(cleanup);

describe('RulesetControls targeted offset', () => {
  it('commits a valid address on Enter', () => {
    const { onChange, input } = renderControls();
    fireEvent.change(input, { target: { value: '450' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith({
      ruleset: 'tiny',
      placement: { kind: 'targeted', offset: 450 },
    });
  });

  it('reverts an empty box instead of committing address 0', () => {
    const { onChange, input } = renderControls();
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('300');
  });

  it('reverts an address outside the core', () => {
    const { onChange, input } = renderControls();
    fireEvent.change(input, { target: { value: '800' } });
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('300');
  });

  it('does not restart the battle per keystroke', () => {
    const { onChange, input } = renderControls();
    for (const v of ['4', '45', '450']) fireEvent.change(input, { target: { value: v } });
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('RulesetControls placement', () => {
  it('switching to random picks a seed', () => {
    const { onChange } = renderControls({ ruleset: 'standard', placement: { kind: 'fixed' } });
    fireEvent.change(screen.getByRole('combobox', { name: /placement/i }), {
      target: { value: 'random' },
    });
    const next = onChange.mock.calls[0][0] as BattleRules;
    expect(next.placement.kind).toBe('random');
  });

  it('recentres a targeted offset when the ruleset changes', () => {
    const { onChange } = renderControls();
    fireEvent.change(screen.getByRole('combobox', { name: /ruleset/i }), {
      target: { value: 'standard' },
    });
    expect(onChange).toHaveBeenCalledWith({
      ruleset: 'standard',
      placement: { kind: 'targeted', offset: 4000 },
    });
  });
});
