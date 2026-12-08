import { useBattle } from './useBattle';
import WarriorSelector from './WarriorSelector';
import BattleControls from './BattleControls';
import BattleStatus from './BattleStatus';
import RulesetControls from './RulesetControls';
import InspectorPanel from './InspectorPanel';
import alertStyles from '../../components/alert.module.css';
import gridStyles from '../../core/CoreGrid.module.css';
import { gridStyle } from '../../core/gridGeometry';
import styles from './BattlefieldPage.module.css';

export default function BattlefieldPage() {
  const {
    ready,
    running,
    stepCount,
    resultCode,
    resultWinner,
    stepsPerFrame,
    setStepsPerFrame,
    spfRef,
    warriorIds,
    warriors,
    processes,
    cellInfo,
    parseError,
    presets,
    userWarriors,
    gridRef,
    geometry,
    rules,
    setRules,
    reroll,
    maxSteps,
    tooltipRef,
    play,
    pause,
    stepOnce,
    stepMany,
    reset,
    handlePickChange,
    handleGridMouseMove,
    handleGridMouseLeave,
    handleGridClick,
    selectCell,
    clearCell,
  } = useBattle();

  return (
    <div className={styles.page}>
      <div className={styles.arena}>
        <h1 className={styles.title}>Battlefield</h1>

        <WarriorSelector
          warriorIds={warriorIds}
          presets={presets}
          userWarriors={userWarriors}
          onPickChange={handlePickChange}
        />

        <RulesetControls rules={rules} onChange={setRules} onReroll={reroll} disabled={!ready} />

        {parseError && (
          <div role="alert" className={alertStyles.error}>
            {parseError}
          </div>
        )}

        <div className={styles.gridDock}>
          <div
            ref={gridRef}
            className={gridStyles.grid}
            style={gridStyle(geometry)}
            onMouseMove={handleGridMouseMove}
            onMouseLeave={handleGridMouseLeave}
            onClick={handleGridClick}
          >
            <div ref={tooltipRef} className={gridStyles.tooltip} />
          </div>
        </div>

        <BattleControls
          running={running}
          resultCode={resultCode}
          stepsPerFrame={stepsPerFrame}
          setStepsPerFrame={setStepsPerFrame}
          spfRef={spfRef}
          play={play}
          pause={pause}
          stepOnce={stepOnce}
          stepMany={stepMany}
          reset={reset}
        />

        <BattleStatus
          ready={ready}
          stepCount={stepCount}
          maxSteps={maxSteps}
          warriors={warriors}
          resultCode={resultCode}
          resultWinner={resultWinner}
        />
      </div>

      <InspectorPanel
        cellInfo={cellInfo}
        warriors={processes}
        onCellSelect={selectCell}
        onClearCell={clearCell}
        className={styles.inspector}
      />
    </div>
  );
}
