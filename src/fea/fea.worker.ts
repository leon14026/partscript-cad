import { CadError } from '../engine/protocol.ts';
import { solveStudy } from './solve.ts';
import type { FeaProgress, StudyJob, StudyResult } from './types.ts';

export type FeaReply =
  | { kind: 'progress'; progress: FeaProgress }
  | { kind: 'result'; result: StudyResult }
  | { kind: 'error'; message: string };

const scope = self as DedicatedWorkerGlobalScope;
const post = (reply: FeaReply, move: Transferable[] = []) => scope.postMessage(reply, move);

/** One worker solves one study. The page ends it to cancel, which also gives its memory back. */
scope.onmessage = ({ data }: MessageEvent<StudyJob>) => {
  try {
    const result = solveStudy(data, (progress) => post({ kind: 'progress', progress }));
    post({ kind: 'result', result }, [result.displacement.buffer, result.lattice.buffer, ...(result.skin ? [result.skin.positions.buffer, result.skin.displacement.buffer, result.skin.stress.buffer, result.skin.faceOf.buffer] : [])]);
  } catch (error) {
    const memory = error instanceof RangeError;
    post({ kind: 'error', message: error instanceof CadError ? error.message
      : memory ? 'The browser ran out of memory for this analysis. Use a larger brick size.'
        : 'The analysis failed. The part itself is not affected. Try another brick size.' });
  }
};
