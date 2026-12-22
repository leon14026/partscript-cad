import { Rows3 } from 'lucide-react';
import { newGoal, rank, type Goal, type Outcome, type Verdict } from '../fea/compare.ts';
import type { PrintSetup } from '../fea/study.ts';
import { NumberField, text } from './fields.tsx';

/** The part with other print settings, side by side (docs/PLAN.md, Phase 22). */

export interface Tried {
  name: string;
  print: PrintSetup;
  outcome?: Outcome;
  reason?: string;
}

const words: Record<Verdict, string> = { meets: 'meets it', unsure: 'cannot tell', misses: 'moves too far', none: 'no answer' };

export function Compare({ tried, goal = newGoal(), disabled, onGoal, onRun, onUse }: { tried?: Tried[]; goal?: Goal; disabled: boolean; onGoal(goal: Goal): void; onRun(): void; onUse(print: PrintSetup): void }) {
  const rows = tried && rank(tried, goal);
  return (
    <details className="analyse-more analyse-compare">
      <summary>Compare print settings</summary>
      <NumberField label="May move at most" unit="mm" min={0} value={goal.most} onChange={(value) => value !== null && onGoal({ ...goal, most: value })}/>
      <NumberField label="Numbers may be off by" unit="%" min={-1} value={Number((100 * goal.within).toPrecision(4))} onChange={(value) => value !== null && value < 100 && onGoal({ ...goal, within: value / 100 })}/>
      <button type="button" className="analyse-solve" disabled={disabled} onClick={onRun}><Rows3 size={12}/> Compare</button>
      <p className="measure-hint">Solves the part with one more wall, one more solid layer, more infill, and printed on its other sides, one after the other. The force stays the same.</p>
      {rows && !!rows.length && <>
        <table>
          <thead><tr><th scope="col">Print</th><th scope="col">g</th><th scope="col">mm</th><th scope="col" aria-label="Use"/></tr></thead>
          <tbody>{rows.map(({ name, verdict, place, outcome, reason }) => (
            <tr key={name} data-verdict={verdict}>
              <th scope="row">{place !== null && <b>{place}</b>}{name}<i>{words[verdict]}{outcome && outcome.overAir > 1 ? `, ${Math.round(outcome.overAir)} mm² over air` : ''}{reason ? `: ${reason}` : ''}</i></th>
              <td>{outcome ? text(outcome.grams) : ''}</td><td>{outcome ? text(outcome.movement) : ''}</td>
              <td>{outcome && name !== 'As it is' && <button type="button" aria-label={`Use ${name}`} onClick={() => onUse(tried!.find((item) => item.name === name)!.print)}>Use</button>}</td>
            </tr>
          ))}</tbody>
        </table>
        {!rows.some(({ place }) => place !== null) && <p className="measure-note">None of these surely stays within {text(goal.most)} mm.</p>}
        <p className="measure-note">None of these stiffness numbers is measured, and moving little does not mean that the part is strong. Prints within 1% of the same weight share a place. Supports are not weighed.</p>
      </>}
    </details>
  );
}
