// SPDX-License-Identifier: Apache-2.0
/** A host module for isocage's specs: functions a script may call, and one it may not. */
const { isMainThread, parentPort, threadId, workerData } = require('worker_threads');
const runtime = require('./worker-runtime.js');

const state = { data: undefined, calls: 0 };

const host = {
  /** What it was given, as it came: the script gets back a copy. */
  echo: (value) => value,
  /** What it was given, described from this side. */
  describe: (value) => ({
    plain: Object.getPrototypeOf(value) === Object.prototype,
    buffer: Buffer.isBuffer(value?.bytes),
    keys: Object.keys(value ?? {}),
  }),
  bytes: () => Buffer.from([1, 2, 3]),
  slow: (ms) => new Promise((resolve) => setTimeout(() => resolve(state.data), ms)),
  data: () => state.data,
  count: () => ++state.calls,
  threadId: () => threadId,
  nested: { deeper: { add: (a, b) => a + b } },
  /** Not among the functions named below. */
  secret: () => 'secret',
};

if (!isMainThread && workerData?.testHost) {
  runtime.serve(() => ({
    modules: {
      host: { target: host, functions: ['echo', 'describe', 'bytes', 'slow', 'data', 'count', 'threadId', 'nested.deeper.add'] },
    },
    beforeRun: (data) => {
      if (data?.fail) {
        throw new Error('The run was given data it refuses');
      }
      state.data = data;
    },
    // Says so, for the spec that closes the pool.
    release: () => parentPort.postMessage('released'),
  }));
}
