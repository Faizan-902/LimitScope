import { useEffect, useState } from 'react';
import { DEFAULT_SEARCH_GRID, MODELS, MODEL_KEYS } from '../data/models.js';

export function SearchSpaceEditor({ onChange, initialGrid }) {
  const [selected, setSelected] = useState(() => new Set(initialGrid ? Object.keys(initialGrid) : MODEL_KEYS));
  const [values, setValues] = useState(() => Object.fromEntries(MODEL_KEYS.map((model) => [
    model,
    Object.fromEntries(Object.entries(MODELS[model].grid).map(([key, fallback]) => [
      key,
      initialGrid?.[model]?.[key]?.join(', ') ?? fallback,
    ])),
  ])));

  useEffect(() => {
    try {
      onChange(readGrid());
    } catch (error) {
      onChange(null, error.message);
    }
  }, [values, selected, onChange]);

  function toggle(model) {
    const next = new Set(selected);
    if (next.has(model)) next.delete(model);
    else next.add(model);
    setSelected(next);
  }

  function changeValue(model, parameter, value) {
    setValues((current) => ({ ...current, [model]: { ...current[model], [parameter]: value } }));
  }

  function readGrid() {
    const grid = {};
    let candidateCount = 0;
    for (const model of MODEL_KEYS) {
      if (!selected.has(model)) continue;
      const parameterValues = {};
      let combinations = 1;
      for (const { key, integer } of MODELS[model].parameters) {
        const input = values[model][key];
        const parsed = input.split(',').map((part) => part.trim()).filter(Boolean).map(Number);
        if (!parsed.length || parsed.some((number) => !Number.isFinite(number) || number <= 0 || (integer && !Number.isSafeInteger(number)))) {
          throw new Error(`${MODELS[model].label}: ${key} needs positive ${integer ? 'whole ' : ''}numbers separated by commas.`);
        }
        if (new Set(parsed).size !== parsed.length) throw new Error(`${MODELS[model].label}: ${key} cannot contain duplicates.`);
        parameterValues[key] = parsed;
        combinations *= parsed.length;
      }
      candidateCount += combinations;
      grid[model] = parameterValues;
    }
    if (!candidateCount) throw new Error('Select at least one model.');
    if (candidateCount > 100) throw new Error('This grid contains more than 100 candidates. Reduce the values.');
    return { grid, candidateCount };
  }

  return (
    <fieldset className="search-space-fieldset">
      <legend>Candidate search space</legend>
      <p className="field-hint search-space-intro">Choose finite values to compare. Each comma-separated value adds candidate configurations.</p>
      <div className="model-grid">
        {MODEL_KEYS.map((model) => {
          const definition = MODELS[model];
          const checked = selected.has(model);
          return (
            <section className={`model-grid-card ${checked ? 'model-grid-card-active' : ''}`} key={model}>
              <label className="model-toggle">
                <input type="checkbox" checked={checked} onChange={() => toggle(model)} />
                <span><strong>{definition.label}</strong><small>{definition.description}</small></span>
              </label>
              {checked && <div className="grid-parameters">
                {definition.parameters.map((parameter) => (
                  <div className="field-group" key={parameter.key}>
                    <label htmlFor={`grid-${model}-${parameter.key}`}>{parameter.label}</label>
                    <input
                      id={`grid-${model}-${parameter.key}`}
                      type="text"
                      inputMode="decimal"
                      value={values[model][parameter.key]}
                      onChange={(event) => changeValue(model, parameter.key, event.target.value)}
                      aria-label={`${definition.label} ${parameter.label} candidate values`}
                    />
                  </div>
                ))}
              </div>}
            </section>
          );
        })}
      </div>
      <p className="field-hint" aria-live="polite">Select values to build a finite candidate grid. The server caps searches at 100 candidates.</p>
    </fieldset>
  );
}

export function getDefaultGrid() {
  return structuredClone(DEFAULT_SEARCH_GRID);
}
