import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { Language, ProviderChoice, ProviderId, ProviderInfo, Settings, SourceInfo } from '@gc/shared';
import { providerNames } from '../explain';
import { api, HttpError, isUnreachable } from '../api';
import { languages, useI18n } from '../i18n';
import { Loading, Notice, Unreachable } from '../components/Notice';

/** The services that are selected somewhere, so their problems are shown next to the choice. */
const chosen = (ai: Settings['ai']) => [ai.identify, ai.escalation.to, ai.grouping, ai.objects, ai.relevance, ai.text].map((c) => c.provider);
const claudeModels = ['haiku', 'sonnet', 'opus'];

/** Number fields are edited as text so that they can be empty while typing. */
const numberFields = {
  thresholdEur: (s: Settings) => s.thresholdEur,
  shippingEur: (s: Settings) => s.shippingEur,
  yellowBandPct: (s: Settings) => s.yellowBandPct,
  undercutEur: (s: Settings) => s.undercutEur,
  delaySeconds: (s: Settings) => s.sources.kleinanzeigen.minDelayMs / 1000,
  cacheHours: (s: Settings) => s.sources.kleinanzeigen.cacheHours,
  escalationPct: (s: Settings) => Math.round(s.ai.escalation.belowConfidence * 100),
  maxObjects: (s: Settings) => s.ai.maxObjectsPerPhoto,
};
type NumberKey = keyof typeof numberFields;

const toNumbers = (s: Settings) =>
  Object.fromEntries(Object.entries(numberFields).map(([k, get]) => [k, String(get(s))])) as Record<NumberKey, string>;

export function SettingsScreen({ onSaved }: { onSaved: (settings: Settings) => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<Settings>();
  const [numbers, setNumbers] = useState<Record<NumberKey, string>>();
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [sources, setSources] = useState<SourceInfo[]>([]);
  const [failed, setFailed] = useState(false);
  const [listsFailed, setListsFailed] = useState(false);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [problem, setProblem] = useState('');
  const [bad, setBad] = useState<NumberKey[]>([]);

  const load = useCallback(() => {
    setFailed(false);
    setListsFailed(false);
    api.settings().then(
      (s) => {
        setDraft(s);
        setNumbers(toNumbers(s));
      },
      () => setFailed(true),
    );
    api.providers().then(setProviders, () => setListsFailed(true));
    api.sources().then(setSources, () => setListsFailed(true));
  }, []);
  useEffect(load, [load]);

  if (failed) return <Unreachable onRetry={load} />;
  if (!draft || !numbers) return <Loading />;

  const change = (next: Partial<Settings>) => {
    setDraft({ ...draft, ...next });
    setStatus('idle');
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = {} as Record<NumberKey, number>;
    const invalid: NumberKey[] = [];
    for (const key of Object.keys(numberFields) as NumberKey[]) {
      const n = Number(numbers[key].trim().replace(',', '.'));
      if (numbers[key].trim() === '' || !(n >= 0) || (key === 'escalationPct' && n > 100) || (key === 'maxObjects' && !(Number.isInteger(n) && n >= 2 && n <= 60))) {
        invalid.push(key);
      }
      parsed[key] = n;
    }
    setBad(invalid);
    setProblem('');
    if (invalid.length) return setProblem(t.settings.invalid);
    setStatus('saving');
    try {
      const saved = await api.saveSettings({
        ...draft,
        thresholdEur: parsed.thresholdEur,
        shippingEur: parsed.shippingEur,
        yellowBandPct: parsed.yellowBandPct,
        undercutEur: parsed.undercutEur,
        ai: {
          ...draft.ai,
          maxObjectsPerPhoto: parsed.maxObjects,
          escalation: { ...draft.ai.escalation, belowConfidence: parsed.escalationPct / 100 },
        },
        sources: {
          ...draft.sources,
          kleinanzeigen: {
            ...draft.sources.kleinanzeigen,
            minDelayMs: Math.round(parsed.delaySeconds * 1000),
            cacheHours: parsed.cacheHours,
          },
        },
      });
      setDraft(saved);
      setNumbers(toNumbers(saved));
      setStatus('saved');
      onSaved(saved);
    } catch (error) {
      setStatus('idle');
      setProblem(isUnreachable(error) ? t.common.unreachable : t.common.requestFailed((error as HttpError).message));
    }
  };

  const number = (key: NumberKey, label: string, hint?: string) => (
    <label className="field">
      <span>{label}</span>
      <input
        inputMode="decimal"
        value={numbers[key]}
        aria-invalid={bad.includes(key)}
        onChange={(e) => {
          setNumbers({ ...numbers, [key]: e.target.value });
          setStatus('idle');
        }}
      />
      {hint && <small className="muted">{hint}</small>}
    </label>
  );

  const check = (checked: boolean, label: string, onChange: (value: boolean) => void, hint?: string) => (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {label}
        {hint && <small className="muted">{hint}</small>}
      </span>
    </label>
  );

  const sourceNote = (id: 'kleinanzeigen' | 'ebay') => {
    const info = sources.find((s) => s.id === id);
    if (!info || (info.configured && !info.detail)) return null;
    return (
      <p className="muted">
        {!info.configured && <strong>{t.settings.notConfigured}. </strong>}
        {info.detail}
      </p>
    );
  };

  const uses = (id: ProviderId) => chosen(draft.ai).includes(id);

  const model = (legend: string, choice: ProviderChoice, onChange: (next: ProviderChoice) => void, options: { vision?: boolean; skip?: boolean } = {}) => {
    const info = providers.find((p) => p.id === choice.provider);
    // Photos need a service that can see; keep the current one visible either way.
    const list = providers.filter((p) => !options.vision || p.supportsVision || p.id === choice.provider);
    if (!list.some((p) => p.id === choice.provider)) list.unshift({ id: choice.provider, available: true, supportsVision: true });
    return (
      <fieldset>
        <legend>{legend}</legend>
        <div className="fields-2">
          <label className="field">
            <span>{t.settings.service}</span>
            {/* A model name belongs to one service, so switching clears it. */}
            <select value={choice.provider} onChange={(e) => onChange({ provider: e.target.value as ProviderId, model: '' })}>
              {list.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.id === 'mock' ? (options.skip ? t.settings.skipCheck : t.settings.testMode) : providerNames[p.id]}
                  {p.available ? '' : ` (${t.settings.unavailable})`}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>{t.settings.modelLabel}</span>
            <input
              value={choice.model ?? ''}
              placeholder={info?.defaultModel ?? t.settings.modelDefault}
              list={choice.provider === 'claude-cli' || choice.provider === 'anthropic-api' ? 'claude-models' : undefined}
              autoCapitalize="off"
              spellCheck={false}
              onChange={(e) => onChange({ ...choice, model: e.target.value })}
            />
          </label>
        </div>
        {info && !info.available && <p className="error-text">{info.detail ?? t.settings.unavailable}</p>}
      </fieldset>
    );
  };
  const ai = (next: Partial<Settings['ai']>) => change({ ai: { ...draft.ai, ...next } });
  const escalation = draft.ai.escalation;

  return (
    <form className="settings" onSubmit={save} noValidate>
      <h1>{t.settings.title}</h1>

      <section className="panel">
        <h2>{t.settings.priceRules}</h2>
        {number('thresholdEur', t.settings.threshold, t.settings.thresholdHint)}
        <fieldset>
          <legend>{t.settings.shippingBy}</legend>
          <div className="segmented">
            {(['buyer', 'seller'] as const).map((who) => (
              <label key={who}>
                <input type="radio" name="shippingPaidBy" checked={draft.shippingPaidBy === who} onChange={() => change({ shippingPaidBy: who })} />
                <span>{t.settings[who]}</span>
              </label>
            ))}
          </div>
        </fieldset>
        {number('shippingEur', t.settings.shipping)}
        {number('yellowBandPct', t.settings.band, t.settings.bandHint)}
        {number('undercutEur', t.settings.undercut, t.settings.undercutHint)}
        {check(draft.filterOutliers, t.settings.filter, (filterOutliers) => change({ filterOutliers }), t.settings.filterHint)}
      </section>

      <section className="panel">
        <h2>{t.settings.ai}</h2>
        <p>{t.settings.aiSteps}</p>
        <p className="muted">{t.settings.aiHint}</p>
        {listsFailed && <Notice tone="error">{t.settings.listsFailed}</Notice>}
        <datalist id="claude-models">
          {claudeModels.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
        {model(t.settings.taskIdentify, draft.ai.identify, (identify) => ai({ identify }), { vision: true })}
        {check(escalation.enabled, t.settings.escalate, (enabled) => ai({ escalation: { ...escalation, enabled } }), t.settings.escalateNote)}
        {escalation.enabled && (
          <div className="second-step">
            {number('escalationPct', t.settings.escalateBelow)}
            {model(t.settings.taskSecond, escalation.to, (to) => ai({ escalation: { ...escalation, to } }), { vision: true })}
          </div>
        )}
        {model(t.settings.taskGrouping, draft.ai.grouping, (grouping) => ai({ grouping }), { vision: true })}
        {model(t.settings.taskObjects, draft.ai.objects, (objects) => ai({ objects }), { vision: true })}
        {number('maxObjects', t.settings.maxObjects, t.settings.maxObjectsHint)}
        {model(t.settings.taskText, draft.ai.text, (text) => ai({ text }))}
        {model(t.settings.taskRelevance, draft.ai.relevance, (relevance) => ai({ relevance }), { skip: true })}
        {providers.some((p) => !p.available && !uses(p.id)) && (
          <ul className="unavailable muted">
            {providers
              .filter((p) => !p.available && !uses(p.id))
              .map((p) => (
                <li key={p.id}>
                  <strong>{providerNames[p.id]}</strong> {t.settings.unavailable}
                  {p.detail ? `: ${p.detail}` : ''}
                </li>
              ))}
          </ul>
        )}
        <label className="field">
          <span>{t.settings.ollamaUrl}</span>
          <input type="url" value={draft.ai.ollamaUrl} onChange={(e) => change({ ai: { ...draft.ai, ollamaUrl: e.target.value } })} />
        </label>
        <label className="field">
          <span>{t.settings.openaiUrl}</span>
          <input type="url" value={draft.ai.openaiBaseUrl} onChange={(e) => change({ ai: { ...draft.ai, openaiBaseUrl: e.target.value } })} />
        </label>
      </section>

      <section className="panel">
        <h2>{t.settings.sources}</h2>
        {check(draft.sources.kleinanzeigen.enabled, t.settings.kaEnabled, (enabled) =>
          change({ sources: { ...draft.sources, kleinanzeigen: { ...draft.sources.kleinanzeigen, enabled } } }),
        )}
        <p className="warning">{t.settings.kaWarning}</p>
        {sourceNote('kleinanzeigen')}
        <div className="fields-2">
          {number('delaySeconds', t.settings.delay)}
          {number('cacheHours', t.settings.cache)}
        </div>
        {check(draft.sources.ebay.enabled, t.settings.ebayEnabled, (enabled) =>
          change({ sources: { ...draft.sources, ebay: { ...draft.sources.ebay, enabled } } }),
        )}
        {sourceNote('ebay')}
      </section>

      <section className="panel">
        <h2>{t.settings.general}</h2>
        <label className="field">
          <span>{t.settings.language}</span>
          <select value={draft.language} onChange={(e) => change({ language: e.target.value as Language })}>
            {Object.entries(languages).map(([code, l]) => (
              <option key={code} value={code}>
                {l.label}
              </option>
            ))}
          </select>
        </label>
      </section>

      <div className="save-bar">
        {problem && <Notice tone="error">{problem}</Notice>}
        <span aria-live="polite" className="muted">
          {status === 'saved' ? t.common.saved : ''}
        </span>
        <button type="submit" className="button button-primary" disabled={status === 'saving'}>
          {status === 'saving' ? t.common.saving : t.common.save}
        </button>
      </div>
    </form>
  );
}
