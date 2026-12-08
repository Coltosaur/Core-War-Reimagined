import { useState } from 'react';
import { Link } from 'react-router-dom';
import controls from '../components/controls.module.css';
import {
  AI_MODELS,
  forgetApiKey,
  getApiKey,
  getModel,
  isKeyRemembered,
  maskKey,
  setApiKey,
  setModel,
  type AiModel,
} from './settings';
import styles from './AiSettings.module.css';

/** Anthropic API key and model, for accounts with AI enabled (#201). */
export default function AiSettings() {
  const [stored, setStored] = useState(getApiKey);
  const [remembered, setRemembered] = useState(isKeyRemembered);
  const [draft, setDraft] = useState('');
  const [remember, setRemember] = useState(false);
  const [model, setModelState] = useState<AiModel>(getModel);

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.trim()) return;
    setApiKey(draft, remember);
    setDraft('');
    setStored(getApiKey());
    setRemembered(isKeyRemembered());
  };

  const forget = () => {
    forgetApiKey();
    setStored(null);
    setRemembered(false);
  };

  return (
    <div className={styles.panel}>
      <p className={styles.note}>
        Claude can write and test warriors for you in the <Link to="/generate">AI generator</Link>,
        using your own Anthropic API key. The key stays in this browser and is sent only to
        api.anthropic.com, never to Core War&apos;s servers. Usage is billed to your Anthropic
        Console account.
      </p>
      {stored ? (
        <div className={controls.row}>
          <span>
            Key <code>{maskKey(stored)}</code>{' '}
            {remembered ? '(remembered on this device)' : '(kept until this tab closes)'}
          </span>
          <button
            type="button"
            className={`${controls.button} ${controls.danger}`}
            onClick={forget}
          >
            Forget key
          </button>
        </div>
      ) : (
        <form className={styles.form} onSubmit={save} aria-label="Save API key">
          <label className={styles.field}>
            Anthropic API key
            <input
              className={controls.input}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="sk-ant-…"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
          </label>
          <label className={styles.check}>
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            Remember on this device
          </label>
          <button
            type="submit"
            className={`${controls.button} ${controls.primary}`}
            disabled={!draft.trim()}
          >
            Save key
          </button>
        </form>
      )}
      <label className={styles.field}>
        Model
        <select
          className={controls.select}
          value={model}
          onChange={(e) => {
            const m = e.target.value as AiModel;
            setModel(m);
            setModelState(m);
          }}
        >
          {AI_MODELS.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}
