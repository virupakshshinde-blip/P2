// Yardage error band off the main thread: many design runs on perturbed ground.
import { volumeBand, BandOptions } from '../core/uncertainty';
import { optimiseSurface, OptOptions } from '../core/optimise';
import type { Grid } from '../core/grid';

export interface BandJob { g: Grid; mask: Uint8Array; ratio: number; opt: Omit<BandOptions, 'solve'>; optimise?: OptOptions | null }

self.onmessage = (e: MessageEvent<BandJob>) => {
  const { g, mask, ratio, opt, optimise } = e.data;
  try {
    const band = volumeBand(g, mask, ratio, optimise ? { ...opt, solve: (gr) => optimiseSurface(gr, mask, { ...optimise, iters: 15 }).work } : opt);
    (self as unknown as Worker).postMessage({ band });
  } catch (err) {
    (self as unknown as Worker).postMessage({ error: (err as Error).message });
  }
};
