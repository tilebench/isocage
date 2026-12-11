// SPDX-License-Identifier: Apache-2.0
/**
 * isocage: untrusted JavaScript in isolated-vm. Expressions in a sandbox of one isolate, a fresh context each
 * (`createSandbox`); scripts on a pool of worker threads, a fresh isolate each, reaching the host only through the
 * functions a host module names and, when turned on, an HTTP client that refuses blocked addresses (`IsolatePool`).
 *
 * Nothing here imports the code of the application around it: the folder is to become its own package.
 */
export * from './defaults';
export type { IsolateLibrary } from './libraries';
export { commonJsLibrary, fileLibrary, librariesSource } from './libraries';
export type { Sandbox, SandboxOptions } from './sandbox';
export { createSandbox } from './sandbox';
export type { EgressOptions, PoolObserver, PoolOptions, PoolState, RetireReason, RunOptions, WorkerOptions } from './pool';
export { IsolatePool, poolWorkerData } from './pool';
