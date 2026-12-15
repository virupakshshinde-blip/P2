// Runs the rain-and-runoff model in a worker so the page stays responsive.
import type { FlowInput, FlowResult } from '../core/flow';
import FlowWorker from './flowWorker?worker&inline';

export function runFlow(input: FlowInput, onProgress: (p: number) => void): Promise<FlowResult> {
  return new Promise((resolve, reject) => {
    const wk = new FlowWorker();
    wk.onmessage = (e: MessageEvent<{ progress?: number; result?: FlowResult }>) => {
      if (e.data.result) { resolve(e.data.result); wk.terminate(); }
      else if (e.data.progress != null) onProgress(e.data.progress);
    };
    wk.onerror = (e) => { reject(new Error(e.message)); wk.terminate(); };
    wk.postMessage({ id: 1, input });
  });
}
