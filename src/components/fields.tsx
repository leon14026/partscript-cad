import { useState } from 'react';

const plain = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 4, useGrouping: false });
/** Four figures at most. */
export const text = (value: number) => (Math.abs(value) < 1e-9 ? '0' : Math.abs(value) < 1e-4 ? value.toExponential(2) : plain.format(value));

/** A number box that keeps what is typed until it is a value it can take. */
export function NumberField({ label, unit, value, placeholder, min, onChange }: { label: string; unit?: string; value: number | null; placeholder?: string; min?: number; onChange(value: number | null): void }) {
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <label className="analyse-number"><span>{label}</span>
      <input type="number" step="any" min={min} placeholder={placeholder} value={typed ?? value ?? ''}
        onChange={(event) => {
          setTyped(event.currentTarget.value);
          const next = event.currentTarget.valueAsNumber;
          if (Number.isFinite(next) && (min === undefined || next > min)) onChange(next);
          else if (event.currentTarget.value === '' && placeholder !== undefined) onChange(null);
        }}
        onBlur={() => setTyped(null)}/>
      {unit && <i>{unit}</i>}
    </label>
  );
}
