// SPDX-License-Identifier: Apache-2.0
import { BlockList } from 'net';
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
import { wholeTimeout } from './timeout';

/** A script's HTTP client, made in the worker: off unless given. */
export interface EgressOptions {
  /** What it may not reach; `DEFAULT_BLOCKED_RANGES` when not given. An empty list refuses every address. */
  ranges?: readonly AddressRange[];
  /** Addresses it may reach although a range blocks them. */
  allow?: readonly string[];
  /** Ranges it may reach although a range blocks them: an address in one is let through, whatever else blocks it. */
  allowRanges?: readonly AddressRange[];
  /** How many bytes an answer may have, unpacked; 16 MiB when not given. */
  maxResponseBytes?: number;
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

/** Why a worker was retired: it left work pending, its script failed, ran too long, or its worker crashed; it did its last run, sat idle, or the pool was closed. */
export type RetireReason = 'pending' | 'error' | 'timeout' | 'crash' | 'max_runs' | 'idle' | 'closed';

/** How many of a pool's workers are running a script or about to (`busy`), are free (`idle`), and how many runs wait for one (`waiting`). */
export interface PoolState {
  busy: number;
  idle: number;
  waiting: number;
}

/**
 * What a pool reports to whoever watches it, so that a host can count it with the metrics library it uses. Every
 * method is optional and is called synchronously; one that throws, or gives a promise that is refused, is ignored, and never
 * reaches a run.
 */
export interface PoolObserver {
  /** A worker was retired, for `reason`. */
  retired?(reason: RetireReason): void;
  /** A run that found every worker busy has got one, after `ms` milliseconds. */
  waited?(ms: number): void;
  /** The counts changed. */
  state?(state: PoolState): void;
  /**
   * How many retired workers have not ended although they were terminated, when that changes. Most are in a built-in
   * that V8 cannot interrupt, and hold a processor until it is done; one terminated in the middle of its own work can
   * stay for good, doing nothing. Each keeps the process from exiting. They are not among the counts of `state`:
   * another worker has each one's place.
   */
  stuck?(workers: number): void;
}

export interface PoolOptions extends WorkerOptions {
  /** Told of retirements, waits and the counts; see `PoolObserver`. */
  observer?: PoolObserver;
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
  /** A script's `console.log` and the like: `log`, `info`, `warn` or `error`, and its arguments copied. A throw is ignored. */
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
  if (egress && egress.allowRanges !== undefined) {
    checkRanges(egress.allowRanges);
  }
  const most = egress?.maxResponseBytes;
  if (most !== undefined && (!Number.isSafeInteger(most) || most < 1)) {
    throw new RangeError(`egress.maxResponseBytes must be a whole number of at least 1, not ${String(most)}`);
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
        allowRanges: egress.allowRanges ?? [],
        module: egress.module ?? 'axios',
        maxResponseBytes: egress.maxResponseBytes,
      },
    },
  };
}

/** `egress.allowRanges` must be an array of `[address, prefix, family]`, each of which `net.BlockList` takes. */
function checkRanges(ranges: unknown): void {
  if (!Array.isArray(ranges)) {
    throw new TypeError('egress.allowRanges must be an array of [address, prefix, family] ranges');
  }
  const list = new BlockList();
  for (const range of ranges) {
    try {
      if (!Array.isArray(range) || range.length !== 3 || (range[2] !== 'ipv4' && range[2] !== 'ipv6')) {
        throw new TypeError('Not a range');
      }
      list.addSubnet(range[0], range[1], range[2]);
    } catch {
      throw new TypeError(`egress.allowRanges holds ${JSON.stringify(range)}, which is not an [address, prefix, family] range`);
    }
  }
}

/** An observer is an object whose `retired`, `waited`, `state` and `stuck`, when given, are functions. */
function checkObserver(observer: unknown): void {
  if (observer === undefined) {
    return;
  }
  if (typeof observer !== 'object' || observer === null || Array.isArray(observer)) {
    throw new TypeError('The pool\'s observer must be an object');
  }
  for (const name of ['retired', 'waited', 'state', 'stuck']) {
    const member = (observer as Record<string, unknown>)[name];
    if (member !== undefined && typeof member !== 'function') {
      throw new TypeError(`The observer's ${name} must be a function`);
    }
  }
}

/** Calls what the caller gave; what it throws, or the promise it gives is refused with, is not the pool's to handle. */
function unheard(call: () => unknown): void {
  try {
    const given = call() as PromiseLike<unknown> | undefined;
    if (typeof given?.then === 'function') {
      given.then(undefined, () => undefined);
    }
  } catch {
    // Ignored.
  }
}

/** What a worker that ends itself after its grace has to do so. */
const END_MS = 250;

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

type Outcome = { data?: unknown; error?: Error; reason?: RetireReason };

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
  private stuck = 0;

  constructor(private readonly options: PoolOptions = {}) {
    this.size = options.size ?? DEFAULT_POOL_SIZE;
    if (!Number.isInteger(this.size) || this.size < 1) {
      throw new RangeError(`The pool's size must be a whole number of at least 1, not ${String(options.size)}`);
    }
    // Checked now, for a pool that would fail at its first run.
    poolWorkerData(options);
    checkObserver(options.observer);
    this.maxRuns = options.maxRuns ?? DEFAULT_MAX_RUNS;
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this.setupAllowance = options.setupAllowance ?? DEFAULT_SETUP_ALLOWANCE;
    this.closeGraceMs = options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
  }

  /**
   * Runs `script` as the body of an async function, with each of `context`'s entries (plain data) as a global, and
   * resolves to what the script left in those names; rejects with its error, or when it runs past `timeout`. A script in
   * a built-in that V8 cannot interrupt is rejected then too, but goes on in its thread: see the README's threat model.
   */
  async run(script: string, context: Record<string, unknown>, options: RunOptions): Promise<unknown> {
    if (!Number.isFinite(options?.timeout) || options.timeout <= 0) {
      throw new RangeError(`A run's timeout must be a positive number of milliseconds, not ${String(options?.timeout)}`);
    }
    const timeout = wholeTimeout(options.timeout);
    const slot = await this.checkout();
    return new Promise((resolve, reject) => {
      const runId = ++this.lastRunId;
      // The worker stops the script at `timeout`, counted once it has set its host up; this is for a worker that
      // never answers. It counts from here, not from when the run began to wait.
      const workerLimit = wholeTimeout(timeout + this.setupAllowance);
      const killTimer = setTimeout(
        () =>
          this.settle(slot, {
            error: new Error(`The script worker did not answer within ${workerLimit}ms`),
            reason: 'timeout',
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
        timeout,
      });
    });
  }

  /** Closes every worker; a run in hand or waiting is refused. Does not wait for a worker that is stuck. */
  async close(): Promise<void> {
    const closed = new Error('The script workers were closed');
    for (const waiter of this.waiting.splice(0)) {
      waiter.reject(closed);
    }
    this.reportState();
    await Promise.all([...this.slots].map((slot) => this.settle(slot, { error: closed, reason: 'closed' })));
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
      this.reportState();
      return slot;
    }
    if (this.slots.size < this.size) {
      const started = this.start();
      this.reportState();
      return started;
    }
    const begun = Date.now();
    const waited = new Promise<Slot>((resolve, reject) =>
      this.waiting.push({
        resolve: (slot) => {
          this.observe((observer) => observer.waited?.(Date.now() - begun));
          resolve(slot);
        },
        reject,
      }),
    );
    this.reportState();
    return waited;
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
        const pending = message.pending !== 0;
        this.settle(slot, { data: JSON.parse(message.text), reason: pending ? 'pending' : 'max_runs' }, !pending && slot.runs < this.maxRuns);
      } else if (message.type === 'error') {
        // The worker ended its run and sent this last: it can close by itself.
        this.settle(slot, { error: new Error(message.message), reason: message.timedOut ? 'timeout' : 'error' }, false, true);
      } else if (message.type === 'console') {
        // What the caller does with a line is not the run's: a throw is ignored, as an observer's is.
        unheard(() => run.onConsole(message.level, message.data));
        if (message.wait) {
          worker.postMessage({ type: 'taken' });
        }
      }
    });
    worker.on('error', (error) => this.settle(slot, { error, reason: 'crash' }));
    worker.on('exit', () => this.settle(slot, { error: new Error('Worker exited before sending a response'), reason: 'crash' }));
    return slot;
  }

  /** Ends the slot's run, if it has one, then keeps the worker or retires it. */
  private settle(slot: Slot, outcome: Outcome, keep = false, ended = false): Promise<unknown> | void {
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
    // A worker is asked to close, and stops a script it has in hand; one that did not answer in its time is terminated.
    return keep ? this.release(slot) : this.retire(slot, outcome.reason ?? 'crash', ended || !run || !outcome.error || outcome.reason === 'closed');
  }

  private release(slot: Slot): void {
    const waiter = this.waiting.shift();
    if (waiter) {
      waiter.resolve(slot);
      this.reportState();
      return;
    }
    slot.worker.unref();
    slot.idleTimer = setTimeout(() => this.retire(slot, 'idle'), this.idleMs);
    slot.idleTimer.unref();
    this.idle.push(slot);
    this.reportState();
  }

  private retire(slot: Slot, reason: RetireReason, graceful = false): Promise<unknown> {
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
    this.observe((observer) => observer.retired?.(reason));
    this.reportState();
    return graceful ? this.endByItself(slot) : this.terminate(slot.worker);
  }

  private reportState(): void {
    this.observe((observer) =>
      observer.state?.({ busy: this.slots.size - this.idle.length, idle: this.idle.length, waiting: this.waiting.length }),
    );
  }

  /** Calls the observer; what it throws is not the pool's to handle, and no run is to feel it. */
  private observe(call: (observer: PoolObserver) => unknown): void {
    if (!this.options.observer) {
      return;
    }
    const { observer } = this.options;
    unheard(() => call(observer));
  }

  /**
   * Asks the worker to end by itself, and terminates it if it has not within `closeGraceMs`. A worker terminated
   * while isolated-vm still had handles in it, or an isolate's thread still to wake it, aborted the whole process
   * (a failed assertion in isolated-vm's own code, or a fault in `uv_async_send`).
   */
  private endByItself(slot: Slot): Promise<unknown> {
    const { worker } = slot;
    if (worker.threadId < 0) {
      return Promise.resolve(0);
    }
    return new Promise((resolve) => {
      const fallback = setTimeout(() => resolve(this.terminate(worker)), this.closeGraceMs + END_MS);
      worker.once('exit', (code) => {
        clearTimeout(fallback);
        resolve(code);
      });
      worker.postMessage({ type: 'close', grace: this.closeGraceMs });
    });
  }

  /** Terminates the worker. One that has not ended within `closeGraceMs` is waited for no longer, and counted as stuck. */
  private async terminate(worker: Worker): Promise<void> {
    const ended = worker.terminate().then(() => true);
    let giveUp: NodeJS.Timeout | undefined;
    const grace = new Promise<boolean>((resolve) => {
      giveUp = setTimeout(() => resolve(false), this.closeGraceMs);
    });
    const inTime = await Promise.race([ended, grace]);
    clearTimeout(giveUp);
    if (!inTime) {
      this.countStuck(1);
      void ended.then(() => this.countStuck(-1));
    }
  }

  private countStuck(change: 1 | -1): void {
    this.stuck += change;
    this.observe((observer) => observer.stuck?.(this.stuck));
  }
}
