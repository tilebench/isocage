// SPDX-License-Identifier: Apache-2.0
import { join } from 'path';
import { Worker } from 'worker_threads';
import {
  AddressRange,
  DEFAULT_BLOCKED_RANGES,
  DEFAULT_CLOSE_GRACE_MS,
  DEFAULT_IDLE_MS,
  DEFAULT_MAX_RUNS,
  DEFAULT_POOL_SIZE,
  DEFAULT_SCRIPT_MEMORY_MB,
  DEFAULT_SETUP_ALLOWANCE,
} from './defaults';
import { IsolateLibrary, librariesSource } from './libraries';

/** A script's HTTP client, made in the worker: off unless given. */
export interface EgressOptions {
  /** What it may not reach; `DEFAULT_BLOCKED_RANGES` when not given. An empty list refuses every address. */
  ranges?: readonly AddressRange[];
  /** Addresses it may reach although a range blocks them. */
  allow?: readonly string[];
  /** The name a script requires it by: an axios-like client (`get`, `post`, `request`...). */
  module?: string;
}

/** What a pool's workers are started with. */
export interface WorkerOptions {
  memoryMb?: number;
  /** Libraries a script may `require`. */
  libraries?: readonly IsolateLibrary[];
  egress?: EgressOptions;
  /**
   * The worker's entry, by absolute path: isocage's `worker.js`, or a host module that requires
   * `worker-runtime.js` and calls its `serve(setup)` with the functions a script may call. Give it when this code
   * is bundled: the default is found next to this file.
   */
  worker?: string;
  /** More `workerData`, for the host module. */
  workerData?: Record<string, unknown>;
}

export interface PoolOptions extends WorkerOptions {
  /** How many scripts run at once, each on a worker of its own. */
  size?: number;
  /** A worker is replaced after this many runs. */
  maxRuns?: number;
  /** An idle worker is closed after this long. */
  idleMs?: number;
  /** Added to a run's timeout for a worker that never answers. */
  setupAllowance?: number;
  /** How long a worker asked to close has to end by itself, before it is terminated. */
  closeGraceMs?: number;
}

export interface RunOptions {
  timeout: number;
  /** A script's `console.log` and the like: `log`, `info`, `warn` or `error`, and its arguments copied. */
  onConsole?: (level: string, data: unknown[]) => void;
  /** Plain data handed to the host module's `beforeRun` before the script runs. */
  data?: unknown;
}

/** The `workerData` a worker of a pool with these options is started with. */
export function poolWorkerData(options: WorkerOptions = {}): Record<string, unknown> {
  const { egress } = options;
  if (egress && egress.allow !== undefined && !Array.isArray(egress.allow)) {
    throw new TypeError('egress.allow must be an array of addresses');
  }
  const names = new Set<string>();
  for (const { name } of options.libraries ?? []) {
    if (names.has(name)) {
      throw new Error(`Two libraries are named ${name}`);
    }
    names.add(name);
  }
  return {
    ...options.workerData,
    isocage: {
      libraries: librariesSource(options.libraries),
      libraryNames: [...names],
      memoryLimit: options.memoryMb ?? DEFAULT_SCRIPT_MEMORY_MB,
      egress: egress && {
        ranges: egress.ranges ?? DEFAULT_BLOCKED_RANGES,
        allow: egress.allow ?? [],
        module: egress.module ?? 'axios',
      },
    },
  };
}

interface CurrentRun {
  runId: number;
  onConsole: NonNullable<RunOptions['onConsole']>;
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  killTimer: NodeJS.Timeout;
}

interface Slot {
  worker: Worker;
  runs: number;
  current?: CurrentRun;
  idleTimer?: NodeJS.Timeout;
}

interface Waiter {
  resolve: (slot: Slot) => void;
  reject: (error: Error) => void;
}

/**
 * Worker threads that run scripts. A worker runs one script at a time, each in a new isolate, and goes back to the
 * pool only when its run ended in a result with nothing left pending; after an error, a timeout, a crash, an exit,
 * or its `maxRuns`th run, it is retired, and a new one starts when a run needs it. A run that finds every worker
 * busy waits for one, in turn. An idle worker does not hold the process open, and is closed after `idleMs`.
 */
export class IsolatePool {
  private readonly size: number;
  private readonly maxRuns: number;
  private readonly idleMs: number;
  private readonly setupAllowance: number;
  private readonly closeGraceMs: number;
  private readonly slots = new Set<Slot>();
  private readonly idle: Slot[] = [];
  private readonly waiting: Waiter[] = [];
  private lastRunId = 0;

  constructor(private readonly options: PoolOptions = {}) {
    this.size = options.size ?? DEFAULT_POOL_SIZE;
    if (!Number.isInteger(this.size) || this.size < 1) {
      throw new RangeError(`The pool's size must be a whole number of at least 1, not ${String(options.size)}`);
    }
    // Checked now, for a pool that would fail at its first run.
    poolWorkerData(options);
    this.maxRuns = options.maxRuns ?? DEFAULT_MAX_RUNS;
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this.setupAllowance = options.setupAllowance ?? DEFAULT_SETUP_ALLOWANCE;
    this.closeGraceMs = options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
  }

  /**
   * Runs `script` as the body of an async function, with each of `context`'s entries (plain data) as a global, and
   * resolves to what the script left in those names; rejects with its error, or when it runs past `timeout`.
   */
  async run(script: string, context: Record<string, unknown>, options: RunOptions): Promise<unknown> {
    if (!Number.isFinite(options?.timeout) || options.timeout <= 0) {
      throw new RangeError(`A run's timeout must be a positive number of milliseconds, not ${String(options?.timeout)}`);
    }
    const slot = await this.checkout();
    return new Promise((resolve, reject) => {
      const runId = ++this.lastRunId;
      // The worker stops the script at `timeout`, counted once it has set its host up; this is for a worker that
      // never answers. It counts from here, not from when the run began to wait.
      const workerLimit = options.timeout + this.setupAllowance;
      const killTimer = setTimeout(
        () =>
          this.settle(slot, {
            error: new Error(`The script worker did not answer within ${workerLimit}ms`),
          }),
        workerLimit,
      );
      slot.current = { runId, onConsole: options.onConsole ?? (() => undefined), resolve, reject, killTimer };
      slot.runs++;
      slot.worker.postMessage({
        type: 'run',
        runId,
        script,
        context,
        data: options.data,
        timeout: options.timeout,
      });
    });
  }

  /** Closes every worker; a run in hand or waiting is refused. */
  async close(): Promise<void> {
    const closed = new Error('The script workers were closed');
    for (const waiter of this.waiting.splice(0)) {
      waiter.reject(closed);
    }
    await Promise.all([...this.slots].map((slot) => this.settle(slot, { error: closed })));
  }

  /** Starts a worker of the pool. */
  protected startWorker(): Worker {
    return new Worker(this.options.worker ?? join(__dirname, 'worker.js'), { workerData: poolWorkerData(this.options) });
  }

  private async checkout(): Promise<Slot> {
    const slot = this.idle.pop();
    if (slot) {
      clearTimeout(slot.idleTimer);
      slot.worker.ref();
      return slot;
    }
    if (this.slots.size < this.size) {
      return this.start();
    }
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  private start(): Slot {
    const slot: Slot = { worker: this.startWorker(), runs: 0 };
    this.slots.add(slot);
    const { worker } = slot;
    worker.on('message', (message) => {
      const run = slot.current;
      // A message of a run that has ended.
      if (!run || message?.runId !== run.runId) {
        return;
      }
      if (message.type === 'result') {
        this.settle(slot, { data: message.data }, message.pending === 0 && slot.runs < this.maxRuns);
      } else if (message.type === 'error') {
        // The worker ended its run and sent this last: it can close by itself.
        this.settle(slot, { error: new Error(message.message) }, false, true);
      } else if (message.type === 'console') {
        run.onConsole(message.level, message.data);
      }
    });
    worker.on('error', (error) => this.settle(slot, { error }));
    worker.on('exit', () => this.settle(slot, { error: new Error('Worker exited before sending a response') }));
    return slot;
  }

  /** Ends the slot's run, if it has one, then keeps the worker or retires it. */
  private settle(slot: Slot, outcome: { data?: unknown; error?: Error }, keep = false, ended = false): Promise<unknown> | void {
    const run = slot.current;
    slot.current = undefined;
    if (run) {
      clearTimeout(run.killTimer);
      if (outcome.error) {
        run.reject(outcome.error);
      } else {
        run.resolve(outcome.data);
      }
    }
    if (!this.slots.has(slot)) {
      return;
    }
    // A worker with no run in hand, or whose run ended, is asked to close; one in the middle of a run is terminated.
    return keep ? this.release(slot) : this.retire(slot, ended || !run || !outcome.error);
  }

  private release(slot: Slot): void {
    const waiter = this.waiting.shift();
    if (waiter) {
      waiter.resolve(slot);
      return;
    }
    slot.worker.unref();
    slot.idleTimer = setTimeout(() => this.retire(slot), this.idleMs);
    slot.idleTimer.unref();
    this.idle.push(slot);
  }

  private retire(slot: Slot, graceful = false): Promise<number> {
    clearTimeout(slot.idleTimer);
    this.slots.delete(slot);
    const index = this.idle.indexOf(slot);
    if (index >= 0) {
      this.idle.splice(index, 1);
    }
    // Its place goes to the run that has waited longest.
    const waiter = this.waiting.shift();
    if (waiter) {
      try {
        waiter.resolve(this.start());
      } catch (error) {
        // No worker starts: none of the runs waiting would get one.
        for (const refused of [waiter, ...this.waiting.splice(0)]) {
          refused.reject(error as Error);
        }
      }
    }
    return graceful ? this.endByItself(slot) : slot.worker.terminate();
  }

  /**
   * Asks the worker to end by itself, and terminates it if it has not within `closeGraceMs`. A worker terminated
   * while isolated-vm still had handles in it, or an isolate's thread still to wake it, aborted the whole process
   * (a failed assertion in isolated-vm's own code, or a fault in `uv_async_send`).
   */
  private endByItself(slot: Slot): Promise<number> {
    const { worker } = slot;
    if (worker.threadId < 0) {
      return Promise.resolve(0);
    }
    return new Promise((resolve) => {
      const fallback = setTimeout(() => resolve(worker.terminate()), this.closeGraceMs);
      worker.once('exit', (code) => {
        clearTimeout(fallback);
        resolve(code);
      });
      worker.postMessage({ type: 'close' });
    });
  }
}
