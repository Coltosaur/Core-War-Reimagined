import { useState } from 'react';
import { MatchConfig } from 'core-war-engine';
import controls from '../../components/controls.module.css';
import {
  RULESET_IDS,
  RULESET_CORE_SIZE,
  newSeed,
  type BattleRules,
  type RulesetId,
} from './battleRules';

type Props = {
  rules: BattleRules;
  onChange: (rules: BattleRules) => void;
  onReroll: () => void;
  /** The engine isn't loaded yet (preset labels come from it). */
  disabled: boolean;
};

type Kind = BattleRules['placement']['kind'];

/** Ruleset preset and placement mode for a sandbox battle (#197). */
export default function RulesetControls({ rules, onChange, onReroll, disabled }: Props) {
  const { ruleset, placement } = rules;

  const changeKind = (kind: Kind) => {
    if (kind === placement.kind) return;
    const next =
      kind === 'random'
        ? { kind, seed: newSeed() }
        : kind === 'targeted'
          ? { kind, offset: Math.floor(RULESET_CORE_SIZE[ruleset] / 2) }
          : { kind };
    onChange({ ruleset, placement: next });
  };

  const changeRuleset = (id: RulesetId) => {
    // A targeted offset is relative to the old core; recentre it.
    const next =
      placement.kind === 'targeted'
        ? { kind: 'targeted' as const, offset: Math.floor(RULESET_CORE_SIZE[id] / 2) }
        : placement;
    onChange({ ruleset: id, placement: next });
  };

  return (
    <div className={controls.row}>
      <label className={controls.field}>
        Ruleset
        <select
          className={controls.select}
          value={ruleset}
          disabled={disabled}
          onChange={(e) => changeRuleset(e.target.value as RulesetId)}
        >
          {RULESET_IDS.map((id) => (
            <option key={id} value={id}>
              {(disabled ? id : MatchConfig.presetLabel(id)) ?? id} (
              {RULESET_CORE_SIZE[id].toLocaleString()})
            </option>
          ))}
        </select>
      </label>

      <label className={controls.field}>
        Placement
        <select
          className={controls.select}
          value={placement.kind}
          disabled={disabled}
          onChange={(e) => changeKind(e.target.value as Kind)}
        >
          <option value="fixed">Fixed</option>
          <option value="random">Random</option>
          <option value="targeted">Targeted</option>
        </select>
      </label>

      {placement.kind === 'random' && (
        <span className={controls.field}>
          seed <code data-testid="placement-seed">{placement.seed}</code>
          <button type="button" className={controls.button} onClick={onReroll} disabled={disabled}>
            Reroll
          </button>
        </span>
      )}

      {placement.kind === 'targeted' && (
        <OffsetInput
          // Remount on an outside change (ruleset switch, URL) so the draft
          // shows the current value.
          key={`${ruleset}:${placement.offset}`}
          offset={placement.offset}
          coreSize={RULESET_CORE_SIZE[ruleset]}
          disabled={disabled}
          onCommit={(offset) => onChange({ ruleset, placement: { kind: 'targeted', offset } })}
        />
      )}
    </div>
  );
}

/**
 * Warrior 2's start address. Committed on blur or Enter, not per keystroke,
 * so typing "1234" doesn't restart the battle at 1, 12 and 123 on the way.
 */
function OffsetInput({
  offset,
  coreSize,
  disabled,
  onCommit,
}: {
  offset: number;
  coreSize: number;
  disabled: boolean;
  onCommit: (offset: number) => void;
}) {
  const [draft, setDraft] = useState(String(offset));
  const commit = () => {
    // Digits only: an empty or partial number input reads as '', which
    // Number() would turn into 0.
    const n = /^\d+$/.test(draft.trim()) ? Number(draft.trim()) : NaN;
    if (Number.isSafeInteger(n) && n < coreSize && n !== offset) onCommit(n);
    else setDraft(String(offset));
  };
  return (
    <label className={controls.field}>
      Warrior 2 at
      <input
        type="number"
        className={controls.number}
        min={0}
        max={coreSize - 1}
        value={draft}
        disabled={disabled}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
        }}
      />
    </label>
  );
}
