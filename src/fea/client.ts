import { CadError } from '../engine/protocol.ts';
import type { FeaReply } from './fea.worker.ts';
import { defaultLimits, type FeaProgress, type StudyJob, type StudyResult } from './types.ts';

/** What the client needs of a worker, so a test can stand in for one. */
export interface FeaWorker {
  onmessage: ((event: MessageEvent<FeaReply>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(job: StudyJob): void;
  terminate(): void;
}

/**
 * Runs a study in its own worker, apart from the geometry worker, so the model can be edited, built and exported meanwhile. The solver never
 * looks up from its work, so cancelling ends the worker.
 */
export class FeaClient {
  #create: () => FeaWorker;
  #running?: { worker: FeaWorker; timer: ReturnType<typeof setTimeout>; reject(error: CadError): void };

  constructor(create: () => FeaWorker = () => new Worker(new URL('./fea.worker.ts', import.meta.url), { type: 'module' })) {
    this.#create = create;
  }

  get busy() {
    return this.#running !== undefined;
  }

  solve(job: StudyJob, progress: (p: FeaProgress) => void = () => {}): Promise<StudyResult> {
    if (this.#running) return Promise.reject(new CadError('An analysis is already running. Cancel it first.'));
    const worker = this.#create();
    const limit = job.limits?.timeMs ?? defaultLimits.timeMs;
    return new Promise((resolve, reject) => {
      // The solver watches the time itself and says so. This is for one that no longer answers.
      const timer = setTimeout(() => this.cancel('The analysis took too long and was stopped, so there is no result. Use a larger brick size.'), limit + 2_000);
      this.#running = { worker, timer, reject };
      worker.onmessage = ({ data }) => {
        if (this.#running?.worker !== worker) return;
        if (data.kind === 'progress') {
          progress(data.progress);
          return;
        }
        this.#end();
        if (data.kind === 'result') resolve(data.result);
        else reject(new CadError(data.message));
      };
      worker.onerror = () => {
        if (this.#running?.worker === worker) this.cancel('The analysis stopped unexpectedly. The part itself is not affected.');
      };
      worker.postMessage(job);
    });
  }

  cancel(reason = 'Analysis cancelled.') {
    const running = this.#running;
    this.#end();
    running?.reject(new CadError(reason));
  }

  #end() {
    if (!this.#running) return;
    clearTimeout(this.#running.timer);
    this.#running.worker.terminate();
    this.#running = undefined;
  }
}
