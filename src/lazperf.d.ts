declare module 'laz-perf/lib/worker/laz-perf.js' {
  const createLazPerf: (opts?: { wasmBinary?: ArrayBuffer }) => Promise<unknown>;
  export default createLazPerf;
}
