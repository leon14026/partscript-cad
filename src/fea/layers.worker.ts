import { CadError } from '../engine/protocol.ts';
import { printLayers, type PrintedLayers, type PrintProfile, type Rotation } from './layers.ts';
import { clock, defaultLimits, type Surface } from './types.ts';

export interface LayersJob {
  surface: Surface;
  rotation: Rotation;
  profile: PrintProfile;
}

export type LayersReply = { result: PrintedLayers } | { message: string };

const send = (reply: LayersReply, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(reply, transfer);

self.onmessage = ({ data: { surface, rotation, profile } }: MessageEvent<LayersJob>) => {
  try {
    const result = printLayers(surface, rotation, profile, clock(defaultLimits.timeMs, 'Use thicker layers, or a smaller part.'));
    send({ result }, [result.runs.buffer, result.starts.buffer]);
  } catch (error) {
    send({ message: error instanceof CadError ? error.message : 'The layers could not be worked out. The part itself is not affected.' });
  }
};
