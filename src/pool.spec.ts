// SPDX-License-Identifier: Apache-2.0
import { join } from 'path';
import { Worker } from 'worker_threads';
import { IsolateLibrary, IsolatePool, PoolObserver, PoolOptions, PoolState, poolWorkerData, RetireReason } from './index';

// Plain JavaScript: the worker's runtime, and what it exports to test.
const runtime = require('./worker-runtime.js');

const HOST = join(__dirname, 'host.fixture.js');
const libraries: IsolateLibrary[] = [{ name: 'double', factory: 'function (module) { module.exports = (x) => x * 2; }' }];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A pool that notes each worker it starts, and starts `next` ones instead when a test queues them. */
class TestPool extends IsolatePool {
  readonly started: Worker[] = [];
  readonly next: (() => Worker)[] = [];

  protected override startWorker(): Worker {
    const worker = this.next.shift()?.() ?? super.startWorker();
    this.started.push(worker);
    return worker;
  }
}

/** isocage's pool: scripts on worker threads, each run in an isolate of its own, reaching the host by name only. */
describe('isocage: IsolatePool', () => {
  const pools: IsolatePool[] = [];
  const poolOf = (options: PoolOptions = {}) => {
    const pool = new TestPool({ size: 1, worker: HOST, workerData: { testHost: true }, libraries, ...options });
    pools.push(pool);
    return pool;
  };
  const runIn = (pool: IsolatePool, script: string, context: Record<string, unknown> = {}, timeout = 10000, data?: unknown) =>
    pool.run(script, context, { timeout, data }) as Promise<{ variables: Record<string, unknown> }>;

  afterEach(async () => {
    await Promise.all(pools.splice(0).map((pool) => pool.close()));
  });

  it('changes what it was given, requires its libraries, and logs', async () => {
    const pool = poolOf();
    const logs: unknown[] = [];
    const result = await pool.run(
      `variables.twice = require('double')(variables.n);
       await new Promise((resolve) => setTimeout(resolve, 10));
       console.log('n', variables.n, { a: 1 });
       console.warn(new Error('careful'));`,
      { variables: { n: 2 }, untouched: 'x' },
      { timeout: 10000, onConsole: (level, data) => logs.push([level, data]) },
    );
    expect(result).toEqual({ variables: { n: 2, twice: 4 }, untouched: 'x' });
    expect(logs).toEqual([
      ['log', ['n', 2, { a: 1 }]],
      ['warn', ['Error: careful']],
    ]);
  });

  it('runs with the default worker, which has no host', async () => {
    const pool = new TestPool({ size: 1, libraries });
    pools.push(pool);
    const { variables } = await runIn(pool, `variables.twice = require('double')(2); try { require('host') } catch (e) { variables.host = e.message }`, {
      variables: {},
    });
    expect(variables).toEqual({ twice: 4, host: 'Cannot find module host' });
  });

  it('has no Node, no host object and nothing of the host but the functions it names', async () => {
    const pool = poolOf();
    const { variables } = await runIn(
      pool,
      `const host = require('host');
       variables.seen = [typeof process, typeof Buffer, typeof module, typeof host.secret, typeof host.nested.deeper.add].join();
       variables.chain = host.echo.constructor('return typeof process')();
       variables.proto = Object.getPrototypeOf(host.echo) === Function.prototype;
       for (const name of ['fs', 'child_process', 'worker_threads', 'axios']) {
         try { require(name); variables[name] = 'loaded' } catch (e) { variables[name] = e.message }
       }`,
      { variables: {} },
    );
    expect(variables).toEqual({
      seen: 'undefined,undefined,undefined,undefined,function',
      chain: 'undefined',
      proto: true,
      fs: 'Cannot find module fs',
      child_process: 'Cannot find module child_process',
      worker_threads: 'Cannot find module worker_threads',
      // No egress was given.
      axios: 'Cannot find module axios',
    });
  });

  it("calls the host's functions with a copy of its arguments, bytes as a Buffer there and a Uint8Array here", async () => {
    const pool = poolOf();
    const { variables } = await runIn(
      pool,
      `const host = require('host');
       const given = { a: [1, { b: 'two' }], when: 'now' };
       variables.echo = await host.echo(given);
       variables.same = variables.echo === given;
       variables.described = await host.describe({ bytes: new Uint8Array([1, 2]), name: 'n' });
       const bytes = await host.bytes();
       variables.bytes = [bytes instanceof Uint8Array, Array.from(bytes)];
       variables.sum = await host.nested.deeper.add(2, 3);`,
      { variables: {} },
    );
    expect(variables).toEqual({
      echo: { a: [1, { b: 'two' }], when: 'now' },
      same: false,
      described: { plain: true, buffer: true, keys: ['bytes', 'name'] },
      bytes: [true, [1, 2, 3]],
      sum: 5,
    });
  });

  it("hands the host each run's data before its script, and fails a run whose data it refuses", async () => {
    const pool = poolOf();
    expect(await runIn(pool, `variables.data = await require('host').data();`, { variables: {} }, 10000, { run: 1 })).toEqual({
      variables: { data: { run: 1 } },
    });
    await expect(runIn(pool, 'variables.ran = true;', { variables: {} }, 10000, { fail: true })).rejects.toThrow(
      'The run was given data it refuses',
    );
  });

  it('leaves nothing of one run for the next, on one worker', async () => {
    const pool = poolOf();
    await runIn(pool, `globalThis.left = 1; require('double').left = 1; Object.prototype.polluted = 1;`);
    const { variables } = await runIn(pool, 'variables.seen = [typeof left, typeof require("double").left, typeof ({}).polluted].join();', {
      variables: {},
    });
    expect(variables.seen).toBe('undefined,undefined,undefined');
    expect((pool as TestPool).started).toHaveLength(1);
  });

  it('stops a script at its timeout, also after waiting on a timer, and replaces its worker', async () => {
    const pool = poolOf();
    const started = Date.now();
    await expect(runIn(pool, 'while (true) {}', {}, 200)).rejects.toThrow(/^Script execution timed out after 200ms$/);
    expect(Date.now() - started).toBeLessThan(5000);
    // Past what the eval's own timeout covers: the worker disposes of the isolate.
    await expect(runIn(pool, 'await new Promise((resolve) => setTimeout(resolve, 50)); while (true) {}', {}, 200)).rejects.toThrow(
      /^Script execution timed out after 200ms$/,
    );
    expect(await runIn(pool, 'variables.ok = true;', { variables: {} })).toEqual({ variables: { ok: true } });
    expect((pool as TestPool).started).toHaveLength(3);
  });

  it("reports a timeout in isocage's words when isolated-vm's own timeout fires first", async () => {
    const pool = poolOf() as TestPool;
    // Workers whose timers run a second late, as on a loaded machine: the
    // isolate's eval timeout, kept on its own thread, now always wins.
    const late = () =>
      new Worker(
        `const later = setTimeout;
         globalThis.setTimeout = (callback, ms, ...args) => later(callback, ms + 1000, ...args);
         require(${JSON.stringify(HOST)});`,
        { eval: true, workerData: poolWorkerData({ workerData: { testHost: true } }) },
      );
    pool.next.push(late, late);
    await expect(runIn(pool, 'while (true) {}', {}, 200)).rejects.toThrow(/^Script execution timed out after 200ms$/);
    // The same text thrown by a script, before its time is up, is its own.
    await expect(runIn(pool, "throw new Error('Script execution timed out.')", {}, 200)).rejects.toThrow(/^Script execution timed out\.$/);
  });

  it('stops a script that takes more memory than its cap, and the next run gets a new worker', async () => {
    // Some 24 MB: within isocage's default of 128, past a cap of 16.
    const big = 'variables.length = new Array(3000000).fill(1.5).length;';
    expect(await runIn(poolOf(), big, { variables: {} })).toEqual({ variables: { length: 3000000 } });
    const pool = poolOf({ memoryMb: 16 });
    await expect(runIn(pool, big, { variables: {} })).rejects.toThrow(/memory limit/);
    expect(await runIn(pool, 'variables.ok = true;', { variables: {} })).toEqual({ variables: { ok: true } });
    expect((pool as TestPool).started).toHaveLength(2);
  });

  it('replaces a worker whose script failed, for the run waiting on it too', async () => {
    const pool = poolOf();
    const failing = runIn(pool, "throw new Error('nope')");
    const waiting = runIn(pool, 'variables.ok = true;', { variables: {} });
    await expect(failing).rejects.toThrow(/^nope$/);
    expect(await waiting).toEqual({ variables: { ok: true } });
    expect((pool as TestPool).started).toHaveLength(2);
  });

  it('replaces a worker that does not answer in its time, and the run waiting gets a new one', async () => {
    const pool = poolOf({ setupAllowance: 100 }) as TestPool;
    // A worker that takes runs and never answers.
    pool.next.push(() => new Worker('require("worker_threads").parentPort.on("message", () => {})', { eval: true }));
    const stuck = runIn(pool, '', {}, 200);
    const waiting = runIn(pool, 'variables.ok = true;', { variables: {} });
    await expect(stuck).rejects.toThrow('The script worker did not answer within 300ms');
    expect(await waiting).toEqual({ variables: { ok: true } });
    expect(pool.started).toHaveLength(2);
  });

  it('runs no more than its size at once, the next when one is free, its time counted from then', async () => {
    const pool = poolOf({ size: 2, setupAllowance: 1000 }) as TestPool;
    // Both workers started first, so that setting the host up under load does not count.
    await Promise.all([runIn(pool, ''), runIn(pool, '')]);
    const script = 'variables.start = Date.now(); await new Promise((resolve) => setTimeout(resolve, 4000)); variables.end = Date.now();';
    const results = await Promise.all([1, 2, 3].map(() => runIn(pool, script, { variables: {} }, 6000)));
    const [first, second, third] = results.map((result) => result.variables as Record<string, number>);
    expect(third.start).toBeGreaterThanOrEqual(Math.min(first.end, second.end));
    expect(third.start).toBeGreaterThan(Math.max(first.start, second.start));
    expect(pool.started).toHaveLength(2);
  });

  it('fails the run of a worker that exits, and replaces it', async () => {
    const pool = poolOf() as TestPool;
    const running = runIn(pool, 'await new Promise((resolve) => setTimeout(resolve, 5000));');
    await sleep(300);
    await pool.started[0].terminate();
    await expect(running).rejects.toThrow('Worker exited before sending a response');
    await runIn(pool, '');
    expect(pool.started).toHaveLength(2);
  });

  it('replaces a worker after its last run, and one idle too long', async () => {
    const pool = poolOf({ maxRuns: 2 }) as TestPool;
    for (let i = 0; i < 3; i++) {
      await runIn(pool, '');
    }
    expect(pool.started).toHaveLength(2);

    const idle = poolOf({ idleMs: 100 }) as TestPool;
    await runIn(idle, '');
    await runIn(idle, '');
    await sleep(300);
    await runIn(idle, '');
    expect(idle.started).toHaveLength(2);
  });

  describe('when a run leaves work pending', () => {
    it.each([
      ['a host call', `require('host').slow(300);`],
      ['a host call made after the script ends', `Promise.resolve().then(() => require('host').slow(300));`],
      ['a timer', 'setTimeout(() => {}, 1000);'],
      ['a host call made as its context is read', `variables = { get late() { require('host').slow(300); return 1; } };`],
    ])('retires the worker after %s it did not wait for', async (_what, script) => {
      const pool = poolOf() as TestPool;
      await runIn(pool, `${script} variables.done = true;`, { variables: {} });
      expect(await runIn(pool, 'variables.next = true;', { variables: {} })).toEqual({ variables: { next: true } });
      expect(pool.started).toHaveLength(2);
    });

    it('keeps the worker after a call and a timer it waited for', async () => {
      const pool = poolOf() as TestPool;
      await runIn(pool, `await require('host').slow(10);`);
      await runIn(pool, 'await new Promise((resolve) => setTimeout(resolve, 10));');
      await runIn(pool, '');
      expect(pool.started).toHaveLength(1);
    });

    it('refuses a call that comes in after its run has ended, which never reaches the host', async () => {
      const counter = { pending: 0 };
      const reached: number[] = [];
      const call = async () => reached.push(1);
      try {
        runtime.internals.runs.active = 2;
        await expect(runtime.internals.hostCall(1, counter, call)).rejects.toThrow('The script has ended: its call was not made');
        expect(counter.pending).toBe(0);
        expect(reached).toEqual([]);
        // The run in hand's own call goes.
        runtime.internals.runs.active = 1;
        await runtime.internals.hostCall(1, counter, call);
        expect(reached).toEqual([1]);
        expect(counter.pending).toBe(0);
      } finally {
        runtime.internals.runs.active = undefined;
      }
    });
  });

  describe('closed', () => {
    it('refuses the runs in hand and waiting', async () => {
      const pool = poolOf();
      const running = runIn(pool, 'await new Promise((resolve) => setTimeout(resolve, 5000));');
      const waiting = runIn(pool, '');
      const refused = Promise.all([
        expect(running).rejects.toThrow('The script workers were closed'),
        expect(waiting).rejects.toThrow('The script workers were closed'),
      ]);
      await sleep(100);
      await pool.close();
      await refused;
    });

    it('asks an idle worker, and one whose run ended, to end by itself, terminating none', async () => {
      const pool = poolOf({ size: 2 }) as TestPool;
      await Promise.all([runIn(pool, ''), runIn(pool, '')]);
      await expect(runIn(pool, "throw new Error('nope')")).rejects.toThrow('nope');
      const exits = pool.started.map((worker) => new Promise<number>((resolve) => worker.once('exit', resolve)));
      // The host's own `release`, before the worker ends.
      const released = pool.started.map((worker) => new Promise((resolve) => worker.on('message', (message) => message === 'released' && resolve(true))));
      const terminated = pool.started.map((worker) => jest.spyOn(worker, 'terminate'));
      await pool.close();
      // A worker that ends by itself exits with 0; one terminated, with 1.
      expect(await Promise.all(exits)).toEqual([0, 0]);
      expect(await Promise.all(released)).toEqual([true, true]);
      for (const spy of terminated) {
        expect(spy).not.toHaveBeenCalled();
      }
    });

    it('terminates a worker that does not end within its grace', async () => {
      const pool = poolOf({ closeGraceMs: 200 }) as TestPool;
      // A worker that answers a run and then ignores being asked to close.
      pool.next.push(
        () =>
          new Worker(
            `const { parentPort } = require('worker_threads');
             parentPort.on('message', (m) => m.type === 'run' && parentPort.postMessage({ type: 'result', runId: m.runId, text: '{}', pending: 0 }));`,
            { eval: true },
          ),
      );
      await runIn(pool, '');
      const exit = new Promise<number>((resolve) => pool.started[0].once('exit', resolve));
      const started = Date.now();
      await pool.close();
      expect(await exit).toBe(1);
      expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    });
  });

  describe('observed', () => {
    /** What an observer was told, in order. */
    const recorder = () => {
      const retired: RetireReason[] = [];
      const waits: number[] = [];
      const states: PoolState[] = [];
      const observer: PoolObserver = {
        retired: (reason) => retired.push(reason),
        waited: (ms) => waits.push(ms),
        state: (state) => states.push(state),
      };
      return { observer, retired, waits, states };
    };

    it.each([
      ['pending', 'a run that left work pending', `require('host').slow(300);`],
      ['error', 'a script that threw', `throw new Error('nope')`],
      ['timeout', 'a script that ran past its time', 'while (true) {}'],
    ])('counts the retirement for %s: %s', async (reason, _what, script) => {
      const { observer, retired } = recorder();
      const pool = poolOf({ observer });
      await runIn(pool, script, {}, 200).catch(() => undefined);
      expect(retired).toEqual([reason]);
    });

    it('counts a worker that does not answer as a timeout', async () => {
      const { observer, retired } = recorder();
      const pool = poolOf({ observer, setupAllowance: 100 }) as TestPool;
      pool.next.push(() => new Worker('require("worker_threads").parentPort.on("message", () => {})', { eval: true }));
      await expect(runIn(pool, '', {}, 200)).rejects.toThrow('did not answer');
      expect(retired).toEqual(['timeout']);
    });

    it('counts a worker that exits as a crash, in a run and idle', async () => {
      const { observer, retired } = recorder();
      const pool = poolOf({ observer }) as TestPool;
      const running = runIn(pool, 'await new Promise((resolve) => setTimeout(resolve, 5000));');
      await sleep(300);
      await pool.started[0].terminate();
      await expect(running).rejects.toThrow('Worker exited');
      expect(retired).toEqual(['crash']);
      await runIn(pool, '');
      await pool.started[1].terminate();
      await sleep(100);
      expect(retired).toEqual(['crash', 'crash']);
    });

    it('counts a worker that did its last run, one idle too long, and those a close ends', async () => {
      const { observer, retired } = recorder();
      const pool = poolOf({ observer, maxRuns: 2, idleMs: 200 });
      await runIn(pool, '');
      expect(retired).toEqual([]);
      await runIn(pool, '');
      expect(retired).toEqual(['max_runs']);
      await runIn(pool, '');
      await sleep(500);
      expect(retired).toEqual(['max_runs', 'idle']);
      await runIn(pool, '');
      await pool.close();
      expect(retired).toEqual(['max_runs', 'idle', 'closed']);
    });

    it('reports how long a run waited for a busy pool, and none that did not', async () => {
      const { observer, waits } = recorder();
      const pool = poolOf({ observer });
      await runIn(pool, '');
      expect(waits).toEqual([]);
      const first = runIn(pool, 'await new Promise((resolve) => setTimeout(resolve, 400));');
      await sleep(50);
      await Promise.all([first, runIn(pool, '')]);
      expect(waits).toHaveLength(1);
      expect(waits[0]).toBeGreaterThanOrEqual(250);
      expect(waits[0]).toBeLessThan(5000);
    });

    it('reports busy, idle and waiting as they change', async () => {
      const { observer, states } = recorder();
      const pool = poolOf({ observer });
      const first = runIn(pool, 'await new Promise((resolve) => setTimeout(resolve, 300));');
      const second = runIn(pool, '');
      expect(states.at(-1)).toEqual({ busy: 1, idle: 0, waiting: 1 });
      await Promise.all([first, second]);
      expect(states.at(-1)).toEqual({ busy: 0, idle: 1, waiting: 0 });
      expect(states.some((state) => state.busy === 1 && state.waiting === 0)).toBe(true);
      await pool.close();
      expect(states.at(-1)).toEqual({ busy: 0, idle: 0, waiting: 0 });
    });

    it('is not troubled by an observer that throws', async () => {
      const boom = () => {
        throw new Error('observer broke');
      };
      const pool = poolOf({ observer: { retired: boom, waited: boom, state: boom } });
      const first = runIn(pool, "throw new Error('nope')");
      const waiting = runIn(pool, 'variables.ok = true;', { variables: {} });
      await expect(first).rejects.toThrow(/^nope$/);
      expect(await waiting).toEqual({ variables: { ok: true } });
      await expect(pool.close()).resolves.toBeUndefined();
    });
  });
});
