import { checkDamage, modes, noLimits, steadyWithin, stressChange, unchecked, type Limits, type Mode, type PlasticStress } from '../fea/damage.ts';
import { NumberField, text } from './fields.tsx';

/** The stress in a printed part, against limits that the person gives (docs/PLAN.md, Phase 21). It never says that a part is safe. */

const titles: Record<Mode, string> = { pull: 'Pull along layers', press: 'Pressure', open: 'Pull between layers', slide: 'Slide between layers' };

export function Damage({ stress, previous, limits, load, onLimits }: { stress: PlasticStress; previous?: PlasticStress; limits?: Limits; load: { size: number; unit: string }; onLimits(limits: Limits): void }) {
  const given = limits ?? noLimits();
  const { rows, verdict, missing } = checkDamage(stress, given, load.size);
  const over = rows.filter(({ ratio }) => ratio !== null && ratio >= 1);
  const highest = Math.max(...rows.map((row) => row.stress));
  // Only what matters: a stress of nearly nothing has no place worth naming.
  const fixture = rows.some((row) => row.stress > highest / 10 && stress.spots[row.mode].atFixture);
  const change = previous && stressChange(stress, previous);
  return (
    <details className="analyse-more analyse-damage">
      <summary>Stress in the plastic <span>up to {text(highest)} MPa</span></summary>
      <table>
        <thead><tr><th scope="col">MPa</th><th scope="col">Reaches</th><th scope="col">Limit at</th></tr></thead>
        <tbody>{rows.map((row) => (
          <tr key={row.mode} title={`Highest at ${stress.spots[row.mode].at.map((v) => text(Math.round(v * 10) / 10)).join(', ')} mm`}>
            <th scope="row">{titles[row.mode]}</th><td>{row.stress < highest / 1000 ? '0' : text(row.stress)}</td><td>{row.force === null ? 'unknown' : `${text(Number(row.force.toPrecision(2)))} ${load.unit}`}</td>
          </tr>
        ))}</tbody>
      </table>
      {verdict === 'over' && <p className="measure-error" role="alert">{over.map((row) => titles[row.mode]).join(' and ')} is above the limit you gave.</p>}
      <p className="measure-note">This cannot say that the part is safe. {missing.length ? `${missing.length === 4 ? 'No limit is known' : `${missing.length} of the 4 limits ${missing.length === 1 ? 'is' : 'are'} unknown`}, and it` : 'It'} does not check {unchecked}.</p>
      {fixture && <p className="measure-hint">A highest stress lies beside a fixed or loaded face, where the real part is held in another way. Do not go by it.</p>}
      <p className="measure-hint">{change === undefined ? 'Solve again with another brick size to see whether the stresses stay the same.'
        : change.change > steadyWithin ? `“${titles[change.mode]}” changed by ${Math.round(100 * change.change)}% with the brick size, so it is not settled. Use smaller bricks.`
          : 'The stresses hardly changed with the brick size.'}</p>
      {modes.map((mode) => <NumberField key={mode} label={`Limit, ${titles[mode].toLowerCase()}`} unit="MPa" min={0} value={given[mode]} placeholder="unknown" onChange={(value) => onLimits({ ...given, [mode]: value })}/>)}
      <p className="measure-hint">Fill in a limit only when it was measured on your filament and printer. A data sheet is for other prints, and mostly for solid ones.</p>
    </details>
  );
}
