import { Eye, EyeOff, Plus, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { capabilities, characteristics, characteristicsOf, fitFrame, isAxisDatum, nextDatumLetter, toleranceText, viewSides } from '../drawing/gdt.ts';
import { chooseViews } from '../drawing/layout.ts';
import type { DatumMark, DrawingOptions, GdtFrame, GdtOptions, GdtStandard, GdtTarget, PartDrawing, PartGdt, ViewName, ViewSide } from '../drawing/types.ts';

interface Props {
  part: PartDrawing;
  options: DrawingOptions;
  onOptions: (options: DrawingOptions) => void;
}

const flat: ViewName[] = ['front', 'top', 'right'];
const viewLabel: Record<string, string> = { front: 'Front view', top: 'Top view', right: 'Right view' };
const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
/** Where a new datum goes: the first of these on a view that is on the sheet and not yet marked. */
const spots: [ViewName, ViewSide][] = [['front', 'bottom'], ['top', 'left'], ['top', 'bottom'], ['right', 'bottom'], ['front', 'left'], ['front', 'right'], ['top', 'right'], ['right', 'left']];
const standardLabel: Record<GdtStandard, string> = { asme: 'ASME Y14.5-2018', iso: 'ISO 1101' };

const cap = (text: string) => text[0].toUpperCase() + text.slice(1);
const showTolerance = (value: number) => (value > 0 ? toleranceText(value) : '');

/** A tolerance typed as text, so "0." and "0.0" can be typed on the way to 0.05. */
function ToleranceField({ value, label, onValue }: { value: number; label: string; onValue: (value: number) => void }) {
  const [text, setText] = useState(showTolerance(value));
  // Follow a change from outside, but not the echo of what is being typed: 0.10 and 0.1 are the same number.
  useEffect(() => setText((current) => (Number(current.replace(',', '.')) === value || (current.trim() === '' && !(value > 0)) ? current : showTolerance(value))), [value]);
  return (
    <input inputMode="decimal" value={text} placeholder="mm" aria-label={label}
      onChange={(event) => {
        setText(event.target.value);
        const typed = Math.round(Number(event.target.value.replace(',', '.')) * 1000) / 1000;
        if (event.target.value.trim() === '') onValue(0);
        else if (Number.isFinite(typed) && typed > 0 && typed < 10_000) onValue(typed);
      }}
      onBlur={() => setText(showTolerance(value))}/>
  );
}

const targetKey = (target: GdtTarget) => ('hole' in target ? `hole:${target.hole}` : `face:${target.view}:${target.side}`);
const targetOf = (key: string): GdtTarget => {
  const [kind, first, second] = key.split(':');
  return kind === 'hole' ? { hole: Number(first) } : { view: first as ViewName, side: second as ViewSide };
};

/** The datums and tolerance frames of one part, with a button that shows or hides them on every sheet. */
export function GdtPanel({ part, options, onOptions }: Props) {
  const gdt: GdtOptions = options.gdt ?? { standard: 'asme', parts: {} };
  // The sheet uses whichever of the part's names has an entry, so the panel does too.
  const key = part.names.find((name) => Object.hasOwn(gdt.parts, name)) ?? part.names[0];
  const own: PartGdt = (Object.hasOwn(gdt.parts, key) ? gdt.parts[key] : undefined) ?? { datums: [], frames: [] };
  const shown = gdt.show !== false;
  const views = chooseViews(part).filter((view) => flat.includes(view));
  const holeSizes = [...new Set(part.holes.filter((hole) => !part.imported || hole.diameter > 4).map((hole) => Math.round(hole.diameter * 1000) / 1000))].sort((a, b) => a - b);
  const marked = own.datums.map((datum) => datum.letter);
  /** How many holes of each diameter the part has. A datum is one feature, so only a size with one hole can carry one. */
  const holeCounts = new Map<number, number>();
  for (const hole of part.holes) {
    if (part.imported && hole.diameter <= 4) continue;
    const size = Math.round(hole.diameter * 1000) / 1000;
    holeCounts.set(size, (holeCounts.get(size) ?? 0) + 1);
  }
  const soloHoles = holeSizes.filter((size) => holeCounts.get(size) === 1);

  /** Save this part's marks. Adding or changing one shows them again, because there would be nothing to see otherwise. */
  const change = (next: PartGdt) => {
    const { show: _hidden, ...rest } = gdt;
    onOptions({ ...options, gdt: { ...rest, parts: { ...gdt.parts, [key]: next } } });
  };
  const patchFrames = (index: number, frame: GdtFrame) => change({ ...own, frames: own.frames.map((item, i) => (i === index ? frame : item)) });

  const addDatum = () => {
    const open = spots.find(([view, side]) => views.includes(view) && !own.datums.some((datum) => !isAxisDatum(datum) && datum.view === view && datum.side === side)) ?? [views[0] ?? 'front', 'bottom' as ViewSide];
    change({ ...own, datums: [...own.datums, { letter: nextDatumLetter(marked, gdt.standard), view: open[0], side: open[1] }] });
  };
  const patchDatum = (index: number, letter: string) => {
    const old = own.datums[index].letter;
    const datums = own.datums.map((datum, i) => (i === index ? { ...datum, letter } : datum));
    // A frame that named the old letter follows the new one.
    const frames = letter !== old
      ? own.frames.map((frame) => (frame.datums?.some((ref) => ref.letter === old) ? { ...frame, datums: frame.datums.map((ref) => (ref.letter === old ? { ...ref, letter } : ref)) } : frame))
      : own.frames;
    change({ datums, frames });
  };
  /** A datum moves to a face of a view or to the axis of one hole, and keeps its letter. */
  const retarget = (index: number, value: string) => {
    const letter = own.datums[index].letter;
    const [first, second] = value.split(':');
    const mark: DatumMark = first === 'hole' ? { letter, hole: Number(second) } : { letter, view: first as ViewName, side: second as ViewSide };
    change({ ...own, datums: own.datums.map((datum, i) => (i === index ? mark : datum)) });
  };

  /** A new frame has no tolerance yet: none is made up, and the sheet says so until one is typed. */
  const addFrame = () => {
    const frame: GdtFrame = holeSizes.length && marked.length
      ? { characteristic: 'position', tolerance: 0, diameter: true, datums: marked.slice(0, 3).map((letter) => ({ letter })), target: { hole: holeSizes[0] } }
      : { characteristic: 'flatness', tolerance: 0, target: { view: views[0] ?? 'front', side: 'top' } };
    change({ ...own, frames: [...own.frames, frame] });
  };
  const withCharacteristic = (frame: GdtFrame, characteristic: GdtFrame['characteristic']): GdtFrame => {
    const next = fitFrame({ ...frame, characteristic }, holeSizes[0]);
    const caps = capabilities(characteristic);
    const onHole = 'hole' in next.target;
    return {
      ...next,
      // A hole located or kept coaxial has a round zone, and a frame that needs a datum starts with the ones this part has marked.
      ...(onHole && caps.diameter && (characteristic === 'position' || characteristic === 'concentricity') ? { diameter: true } : {}),
      ...(caps.datums === 'required' && !next.datums?.length && marked.length ? { datums: marked.slice(0, 3).map((letter) => ({ letter })) } : {}),
    };
  };

  const characteristicChoices = characteristicsOf(gdt.standard).filter((name) => holeSizes.length > 0 || capabilities(name).face);

  return (
    <section className="drawing-gdt" aria-label="Geometric tolerances">
      <div className="gdt-heading">
        <h3>Geometric tolerances</h3>
        <button type="button" className="button button-quiet button-outline gdt-toggle" aria-pressed={shown}
          title={shown ? 'Hide the datums and frames on the sheets. They are kept.' : 'Show the datums and frames on the sheets'}
          onClick={() => { const { show: _old, ...rest } = gdt; onOptions({ ...options, gdt: shown ? { ...rest, show: false } : rest }); }}>
          {shown ? <Eye size={15}/> : <EyeOff size={15}/>} {shown ? 'Shown' : 'Hidden'}
        </button>
      </div>
      <label className="gdt-field">Standard
        <select value={gdt.standard} onChange={(event) => onOptions({ ...options, gdt: { ...gdt, standard: event.target.value as GdtStandard } })}>
          {(Object.keys(standardLabel) as GdtStandard[]).map((standard) => <option key={standard} value={standard}>{standardLabel[standard]}</option>)}
        </select>
      </label>

      <h4>Datums</h4>
      {own.datums.map((datum, index) => (
        <div className="gdt-datum" key={index}>
          <label className="gdt-letter">Letter
            <select value={datum.letter} onChange={(event) => patchDatum(index, event.target.value)}>
              {[...new Set([...letters.filter((letter) => gdt.standard !== 'asme' || !/[IOQ]/.test(letter)), datum.letter])].map((letter) => <option key={letter}>{letter}</option>)}
            </select>
          </label>
          <label>On
            <select value={isAxisDatum(datum) ? `hole:${datum.hole}` : `${datum.view}:${datum.side}`} onChange={(event) => retarget(index, event.target.value)}>
              {[...new Set([
                ...views.flatMap((view) => viewSides.map((side) => `${view}:${side}`)),
                ...soloHoles.map((size) => `hole:${size}`),
                isAxisDatum(datum) ? `hole:${datum.hole}` : `${datum.view}:${datum.side}`,
              ])].map((value) => {
                const [first, second] = value.split(':');
                if (first === 'hole') {
                  const count = holeCounts.get(Number(second)) ?? 0;
                  return <option key={value} value={value}>Axis of the hole Ø{toleranceText(Number(second))}{count === 1 ? '' : count === 0 ? ' (none on this part)' : ` (${count} holes)`}</option>;
                }
                return <option key={value} value={value}>{viewLabel[first] ?? first}, {second}{views.includes(first as ViewName) ? '' : ' (not on this sheet)'}</option>;
              })}
            </select>
          </label>
          <button type="button" className="icon-button gdt-remove" title={`Remove datum ${datum.letter}`} aria-label={`Remove datum ${datum.letter}`}
            onClick={() => change({ ...own, datums: own.datums.filter((_, i) => i !== index) })}><X size={16}/></button>
        </div>
      ))}
      <button type="button" className="button button-quiet button-outline gdt-add" onClick={addDatum}><Plus size={15}/> Datum</button>

      <h4>Frames</h4>
      {own.frames.map((frame, index) => {
        const caps = capabilities(frame.characteristic);
        const onHole = 'hole' in frame.target;
        const choices = [...characteristicChoices, ...(characteristicChoices.includes(frame.characteristic) ? [] : [frame.characteristic])];
        const targets: { key: string; label: string }[] = [
          ...(caps.hole ? holeSizes.map((size) => ({ key: `hole:${size}`, label: `Holes Ø${toleranceText(size)}` })) : []),
          ...(caps.face ? views.flatMap((view) => viewSides.map((side) => ({ key: `face:${view}:${side}`, label: `${viewLabel[view]}, ${side} face` }))) : []),
        ];
        // A target the part no longer has stays in the list, so what the sheet says is what the list shows.
        if (!targets.some((item) => item.key === targetKey(frame.target))) {
          targets.push({ key: targetKey(frame.target), label: 'hole' in frame.target ? `Holes Ø${toleranceText(frame.target.hole)} (none on this part)` : `${viewLabel[frame.target.view] ?? frame.target.view}, ${frame.target.side} face` });
        }
        const refs = frame.datums ?? [];
        const setDatum = (slot: number, letter: string) => {
          const next = [...refs];
          if (letter === '') next.splice(slot);
          else next[slot] = { ...next[slot], letter };
          const { datums: _old, ...rest } = frame;
          patchFrames(index, { ...rest, ...(next.length ? { datums: next } : {}) });
        };
        return (
          <div className="gdt-frame" key={index}>
            <div className="gdt-frame-top">
              <label className="gdt-field">Characteristic
                <select value={frame.characteristic} onChange={(event) => patchFrames(index, withCharacteristic(frame, event.target.value as GdtFrame['characteristic']))}>
                  {choices.map((name) => (
                    <option key={name} value={name}>{cap(characteristics[name].name)}{characteristics[name].standards.includes(gdt.standard) ? '' : ` (not in ${standardLabel[gdt.standard].split(' ')[0]})`}</option>
                  ))}
                </select>
              </label>
              <button type="button" className="icon-button gdt-remove" title="Remove this frame" aria-label={`Remove the ${characteristics[frame.characteristic].name} frame`}
                onClick={() => change({ ...own, frames: own.frames.filter((_, i) => i !== index) })}><X size={16}/></button>
            </div>
            <label className="gdt-field">On
              <select value={targetKey(frame.target)} onChange={(event) => patchFrames(index, fitFrame({ ...frame, target: targetOf(event.target.value) }, holeSizes[0]))}>
                {targets.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}
              </select>
            </label>
            <div className="gdt-pair">
              <label>Tolerance, mm
                <ToleranceField value={frame.tolerance} label={`Tolerance of the ${characteristics[frame.characteristic].name} frame, in mm`} onValue={(tolerance) => patchFrames(index, { ...frame, tolerance })}/>
              </label>
              {caps.modifier && onHole && (
                <label>Modifier
                  <select value={frame.modifier ?? ''} onChange={(event) => { const { modifier: _old, ...rest } = frame; patchFrames(index, { ...rest, ...(event.target.value ? { modifier: event.target.value as 'M' | 'L' } : {}) }); }}>
                    <option value="">None</option>
                    <option value="M">Maximum (M)</option>
                    <option value="L">Least (L)</option>
                  </select>
                </label>
              )}
            </div>
            {caps.diameter && onHole && (
              <label className="gdt-check"><input type="checkbox" checked={!!frame.diameter} onChange={(event) => { const { diameter: _old, ...rest } = frame; patchFrames(index, { ...rest, ...(event.target.checked ? { diameter: true } : {}) }); }}/> Round zone (Ø)</label>
            )}
            {caps.datums !== 'none' && (
              <div className="gdt-datums">
                {[0, 1, 2].map((slot) => (
                  <label key={slot}>{['Primary', 'Secondary', 'Tertiary'][slot]}
                    <select value={refs[slot]?.letter ?? ''} disabled={slot > refs.length} onChange={(event) => setDatum(slot, event.target.value)}>
                      <option value="">{slot === 0 && caps.datums === 'required' ? 'Choose' : 'None'}</option>
                      {[...new Set([...marked, ...(refs[slot] ? [refs[slot].letter] : [])])].map((letter) => <option key={letter} value={letter}>{letter}{marked.includes(letter) ? '' : ' (not marked)'}</option>)}
                    </select>
                  </label>
                ))}
              </div>
            )}
          </div>
        );
      })}
      <button type="button" className="button button-quiet button-outline gdt-add" onClick={addFrame}><Plus size={15}/> Frame</button>
      {!own.datums.length && !own.frames.length && <p className="gdt-hint">Mark the datums first, then add frames that refer to them. Nothing is drawn until you add it, and a frame stays off the sheet until it has a tolerance.</p>}
    </section>
  );
}
