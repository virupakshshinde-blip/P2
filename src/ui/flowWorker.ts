import { simulateFlow, FlowInput } from '../core/flow';

self.onmessage = (e: MessageEvent<{ id: number; input: FlowInput }>) => {
  const { id, input } = e.data;
  const res = simulateFlow(input, (_f, progress) => (self as unknown as Worker).postMessage({ id, progress }));
  (self as unknown as Worker).postMessage({ id, result: res });
};
