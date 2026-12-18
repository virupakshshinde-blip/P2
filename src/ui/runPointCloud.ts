// Starts the point cloud worker; the LAZ decoder (WebAssembly) is fetched only for compressed files.
import type { PointCloudFile } from '../core/pointCloud';
import { readLasHeader } from '../core/pointCloud';
import PointCloudWorker from './pointCloudWorker?worker&inline';
import lazWasmUrl from 'laz-perf/lib/worker/laz-perf.wasm?url';

export async function runPointCloud(buf: ArrayBuffer, onProgress: (p: number) => void): Promise<PointCloudFile> {
  const compressed = readLasHeader(buf).compressed;
  const wasm = compressed ? await (await fetch(lazWasmUrl)).arrayBuffer() : undefined;
  return new Promise((resolve, reject) => {
    const wk = new PointCloudWorker();
    wk.onmessage = (e: MessageEvent<{ progress?: number; result?: PointCloudFile; error?: string }>) => {
      if (e.data.result) { resolve(e.data.result); wk.terminate(); }
      else if (e.data.error) { reject(new Error(e.data.error)); wk.terminate(); }
      else if (e.data.progress != null) onProgress(e.data.progress);
    };
    wk.onerror = (e) => { reject(new Error(e.message || 'the reader stopped')); wk.terminate(); };
    wk.postMessage({ buf, wasm }, wasm ? [buf, wasm] : [buf]);
  });
}
