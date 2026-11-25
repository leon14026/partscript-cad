import { Check, Copy, Download, FileCog, LoaderCircle, X } from 'lucide-react';
import { forwardRef, useEffect, useState } from 'react';
import type { ExportOutputs, ExportSetup } from '../export/session.ts';

export type ExportState =
  | { status: 'idle' }
  | { status: 'reading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; setup: ExportSetup }
  /** `steps` counts the times the design has been read again so far. */
  | { status: 'making'; setup: ExportSetup; steps: number; startedAt: number }
  | { status: 'done'; setup: ExportSetup; outputs: ExportOutputs; stem: string };

export interface ExportFile {
  name: string;
  text: string;
}

interface Props {
  state: ExportState;
  /** The names of the variables ticked. */
  chosen: string[];
  onChosen: (names: string[]) => void;
  onMake: () => void;
  onCancel: () => void;
  /** The dialog was closed. */
  onClose: () => void;
  onDownload: (file: ExportFile) => void;
}

const onshapeSteps = [
  'In Onshape, open a document and add a Feature Studio (the + at the bottom of the window).',
  'Keep the two lines Onshape writes first, and paste the whole file below them.',
  'Open a Part Studio of the same document. The features are at the right-hand end of its toolbar: add one, and its dialog has the variables you chose.',
  'In Evaluate > Mass Properties the volume should match the one in the comment above the feature.',
];

const solidWorksSteps = [
  'In SolidWorks, choose Tools > Macro > New, and give the macro any name.',
  'In the macro editor, choose File > Import File and pick the .bas file.',
  'Put the cursor in the procedure main of the module Partscript and press F5. Each part is built in a new document.',
  'A message lists each part with its volume, or the first step that went wrong. In Evaluate > Mass Properties the volume should match.',
];

/** A file's size as a person reads it. */
function size(text: string) {
  const bytes = new Blob([text]).size;
  return bytes < 1024 * 10 ? `${bytes} bytes` : `${Math.round(bytes / 1024)} KiB`;
}

function Steps({ steps }: { steps: string[] }) {
  return <ol className="export-steps">{steps.map((step, i) => <li key={i}>{step}</li>)}</ol>;
}

function FileCard({ title, file, detail, steps, onDownload }: { title: string; file: ExportFile; detail: string; steps: string[]; onDownload: (file: ExportFile) => void }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <section className="export-file" aria-label={title}>
      <h3>{title}</h3>
      <p className="export-detail"><strong>{file.name}</strong> · {size(file.text)} · {detail}</p>
      <div className="dialog-actions">
        <button className="button button-step" type="button" onClick={() => onDownload(file)}><Download size={16}/> Download</button>
        <button className="button button-quiet button-outline" type="button" onClick={() => void navigator.clipboard?.writeText(file.text).then(() => setCopied(true), () => {})}>
          {copied ? <Check size={16}/> : <Copy size={16}/>} {copied ? 'Copied' : 'Copy text'}
        </button>
      </div>
      <Steps steps={steps}/>
    </section>
  );
}

export const ExportDialog = forwardRef<HTMLDialogElement, Props>(function ExportDialog({ state, chosen, onChosen, onMake, onCancel, onClose, onDownload }, ref) {
  const setup = state.status === 'ready' || state.status === 'making' || state.status === 'done' ? state.setup : undefined;
  const making = state.status === 'making';
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (state.status !== 'making') return;
    const tick = () => setSeconds(Math.round((Date.now() - state.startedAt) / 1000));
    tick();
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
  }, [state.status, state.status === 'making' ? state.startedAt : 0]);

  const outputs = state.status === 'done' ? state.outputs : undefined;
  const stem = state.status === 'done' ? state.stem : '';
  const toggle = (name: string) => onChosen(chosen.includes(name) ? chosen.filter((item) => item !== name) : [...chosen, name]);

  return (
    <dialog className="help-dialog export-dialog" ref={ref} aria-labelledby="export-title" onClose={onClose}>
      <div className="dialog-heading">
        <FileCog size={22}/><h2 id="export-title">Editable export</h2>
        <form method="dialog"><button type="submit" className="icon-button" title="Close" aria-label="Close editable export"><X size={19}/></button></form>
      </div>
      <div className="dialog-content">
        <p className="export-lead">
          A STEP file is a solid with no history. These files build each part again in <strong>Onshape</strong> or <strong>SolidWorks</strong> as features you can open and edit.
          They go one way: changes made there do not come back, and the joints of an assembly are not exported (use Export STEP for those).
        </p>
        {state.status === 'idle' && <p className="drawing-status">Run the code, then choose Editable export.</p>}
        {state.status === 'reading' && <p className="drawing-status"><LoaderCircle className="spin" size={16}/> Reading the parts…</p>}
        {state.status === 'error' && <p className="drawing-status drawing-error" role="alert">{state.message}</p>}
        {setup && (
          <>
            <h3 className="export-heading">Parts</h3>
            <ul className="export-parts">
              {setup.parts.map((part, i) => {
                const status = setup.status[i];
                return (
                  <li key={part.names.join('\0')} className={'reason' in status ? 'left-out' : 'can-export'}>
                    <strong>{part.names.join(', ')}</strong>
                    <span>{'reason' in status ? `left out: it uses ${status.reason}` : `${status.steps} ${status.steps === 1 ? 'step' : 'steps'}`}</span>
                  </li>
                );
              })}
            </ul>
            {setup.variables.length > 0 && (
              <fieldset className="export-vars" disabled={making}>
                <legend>Variables to link (Onshape)</legend>
                <p className="export-hint">
                  A linked variable becomes an input of the Onshape feature, so changing it there changes the part. Each one takes a few seconds, because the design is read again with it changed.
                  Unlinked numbers stay fixed. SolidWorks gets plain numbers.
                </p>
                <div className="export-var-list">
                  {setup.variables.map((variable) => (
                    <label key={variable.name}>
                      <input type="checkbox" checked={chosen.includes(variable.name)} onChange={() => toggle(variable.name)}/>
                      <code>{variable.name}</code><span>= {variable.value}</span>
                    </label>
                  ))}
                </div>
                <div className="export-var-buttons">
                  <button type="button" className="button button-quiet button-outline" onClick={() => onChosen(setup.variables.map((variable) => variable.name))}>All</button>
                  <button type="button" className="button button-quiet button-outline" onClick={() => onChosen([])}>None</button>
                  {setup.skipped > 0 && <span className="export-hint">{setup.skipped} more variables are not listed.</span>}
                </div>
              </fieldset>
            )}
            <div className="dialog-actions">
              {making ? (
                <>
                  <span className="drawing-status export-progress" role="status"><LoaderCircle className="spin" size={16}/> Reading the design with a variable changed: step {state.steps}, {seconds} s</span>
                  <button className="button button-quiet button-outline" type="button" onClick={onCancel}>Cancel</button>
                </>
              ) : (
                <button className="button button-step" type="button" disabled={setup.status.every((status) => 'reason' in status)} onClick={onMake}>
                  <FileCog size={16}/> {chosen.length ? `Link ${chosen.length} ${chosen.length === 1 ? 'variable' : 'variables'} and make the files` : 'Make the files'}
                </button>
              )}
            </div>
          </>
        )}
        {outputs && (
          <div className="export-results">
            {outputs.linking && (
              <p className="export-linking">
                Linked {outputs.linking.linkedNumbers} of {outputs.linking.totalNumbers} numbers to {outputs.linking.chosen.join(', ')}.
                {outputs.linking.unused.length > 0 && ` ${outputs.linking.unused.join(', ')} ${outputs.linking.unused.length === 1 ? 'changes' : 'change'} nothing in these parts.`}
              </p>
            )}
            {outputs.notes.length > 0 && (
              <div className="drawing-notes">
                <h3>Notes</h3>
                <ul>{outputs.notes.map((note, i) => <li key={i}>{note}</li>)}</ul>
              </div>
            )}
            {outputs.refused.length > 0 && (
              <div className="drawing-notes">
                <h3>Left out</h3>
                <ul>{outputs.refused.map((item) => <li key={item.names.join('\0')}><strong>{item.names.join(', ')}</strong>: it uses {item.reason}, which a feature cannot be.</li>)}</ul>
              </div>
            )}
            {outputs.onshape.features.length > 0 ? (
              <>
                <FileCard title="Onshape" file={{ name: `${stem}-onshape.fs`, text: outputs.onshape.text }} detail={`${outputs.onshape.features.length} ${outputs.onshape.features.length === 1 ? 'feature' : 'features'}`} steps={onshapeSteps} onDownload={onDownload}/>
                <FileCard title="SolidWorks" file={{ name: `${stem}-solidworks.bas`, text: outputs.solidworks.text }} detail={`${outputs.solidworks.parts.length} ${outputs.solidworks.parts.length === 1 ? 'part' : 'parts'}, not yet run on SolidWorks`} steps={solidWorksSteps} onDownload={onDownload}/>
              </>
            ) : (
              <p className="drawing-status drawing-error" role="alert">No part could be exported, so there is no file.</p>
            )}
          </div>
        )}
      </div>
    </dialog>
  );
});
