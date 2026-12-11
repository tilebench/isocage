// SPDX-License-Identifier: Apache-2.0
/** isocage's worker entry for a pool with no host module: scripts reach the libraries and, when it is on, HTTP. */
const { isMainThread } = require('worker_threads');

if (!isMainThread) {
  require('./worker-runtime.js').serve();
}
