# isocage

[![CI](https://github.com/tilebench/isocage/actions/workflows/ci.yml/badge.svg)](https://github.com/tilebench/isocage/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/tilebench/isocage/badge)](https://scorecard.dev/viewer/?uri=github.com/tilebench/isocage)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Run untrusted JavaScript in [isolated-vm](https://github.com/laverdet/isolated-vm) from Node.

- **Expressions**: a fresh isolate with a memory cap for each expression, the context copied in and the result copied
  out. Nothing one expression does is there for the next.
- **Scripts**: a pool of worker threads, a fresh isolate for each script, and a time and memory limit enforced from
  outside. A script reaches your code only through the functions you name, and (if you turn it on) an HTTP client that
  refuses internal addresses.

It is a replacement for `vm2`, whose sandbox has had known escapes.

## Why not vm2 or `node:vm`

- `node:vm` is not a security boundary, and its documentation says so: code in a context reaches the host's
  `process` through the constructor chain of any object that crosses in.
- `vm2` tried to be one by wrapping host objects in proxies, inside the same V8 isolate. Escapes were found again and
  again.
- isolated-vm uses V8's isolates: a separate heap with no Node, no `require` and no host object, so there is nothing
  to proxy. Data crosses by copy. isocage adds what a host needs around that: a time limit that covers what a script
  returns, throws and leaves behind ([with exceptions](#what-the-limits-do-not-hold)), a new isolate for each script, workers that do not carry state from one run to the next, and a guarded network.

## Install

```bash
npm install @tilebench/isocage
```

Needs Node 24 or later (the range isolated-vm 7 supports: even-numbered lines only). The HTTP client for scripts
needs `axios` (an optional peer dependency): `npm install axios`.

### isolated-vm's own caveats

- It is a **native module**. It ships prebuilt binaries for Linux x64 and arm64, macOS arm64 and Windows x64; on
  another platform it builds from source and needs a C++ toolchain and Python.
- Run Node with **`--no-node-snapshot`** (for example `NODE_OPTIONS=--no-node-snapshot`): isolated-vm asks for it on
  Node 20 and later, and without it the process can crash.
- It is **not a defence against Spectre-class side channels**: code in an isolate shares the process, and so the CPU
  caches, with your host.
- Its security rests on V8 and isolated-vm being free of bugs: keep both current, and treat a sandbox as one layer.
  Run what you cannot afford to have escape in a container or a separate process too.
- It shares your process: a script can hold a thread of it, or end it, in the ways under
  [What the limits do not hold](#what-the-limits-do-not-hold).

## Expressions

```js
const { createSandbox } = require('@tilebench/isocage');

const sandbox = createSandbox({ memoryMb: 64, timeout: 1000 });

sandbox.evaluate('price * quantity', { price: 3, quantity: 4 }); // 12
sandbox.evaluate('typeof process + typeof require'); // 'undefinedundefined'
sandbox.evaluate('while (true) {}', {}, { timeout: 50 }); // throws: Script execution timed out.
```

`evaluate(expression, context, { timeout })` runs the expression in a new isolate, with each entry of `context` copied
in as a global, and returns a copy of the value of its last statement. It throws what the expression throws (an error's
kind, message and stack), and when it runs past its timeout or out of memory. The timeout covers the reading of the value
and of the error too.

The value is built again as plain data before it leaves. Arrays, plain objects (an instance of a class becomes one),
`Date`, `Map`, `Set`, `RegExp`, errors, bytes and boxed primitives keep their kind, and an object met twice is one object.
A getter is read, and a `Proxy` is taken as what it shows. Anything else (a function, a symbol, a promise, a `WeakMap`,
shared memory) is refused with a `TypeError`. A value larger than `memoryMb` is refused with a `RangeError`, and so is a
`Map` or a `Set` with more than about 10,000 numbers for its keys (at the default memory): they can be chosen to take long.

An expression is synchronous: its value is what it is when the last statement ends. What it leaves for later, such as a
promise's `then`, does not run, and a promise refused with no handler is not reported. `evaluate` is synchronous too, so
it holds your thread while it runs. A new isolate costs about two milliseconds, and under load leaves V8's sleeping
threads behind, up to some two hundred, each for some ten seconds.

Options: `memoryMb` (default 64), `timeout` (default 1000 ms), `libraries` and `prelude`.

### Libraries and a prelude

There is no Node in an isolate, so a library is evaluated from its source. `fileLibrary(name, path)` takes a
CommonJS file that sets `module.exports` itself, and `commonJsLibrary(name, root, entry)` a package of many files. A
library is loaded on first use, with `__library(name)`, which `prelude` (source run before each expression) can
expose:

```js
const { createSandbox, fileLibrary } = require('@tilebench/isocage');

const sandbox = createSandbox({
  libraries: [fileLibrary('lodash', require.resolve('lodash/lodash.js'))],
  prelude: 'const _ = __library("lodash");',
});
sandbox.evaluate('_.sum(values)', { values: [1, 2, 3] }); // 6
```

The `prelude` is your code: it has no time limit.

## Scripts

```js
const { IsolatePool } = require('@tilebench/isocage');

const pool = new IsolatePool({ size: 4, memoryMb: 128 });

const { total } = await pool.run('total = items.reduce((sum, item) => sum + item.price, 0);', { items: [{ price: 2 }, { price: 3 }], total: 0 }, { timeout: 5000 });
// total === 5

await pool.close();
```

`run(script, context, { timeout, onConsole, data })` runs `script` as the body of an async function, with each entry
of `context` (plain data) as a global, and resolves to what the script left in those names. It rejects with the
script's error, or when it runs past `timeout`. `onConsole(level, args)` receives the script's `console` calls.

Two limits throw a `RangeError` in the script, at the call: 10,000 host calls, HTTP calls and timers waiting for an
answer at once, and, for the arguments of all calls that wait together and for a line of `console`, about the script's
memory (`memoryMb`), counted as if nothing in them were shared. What a script leaves in its names is bound the same way:
more rejects the run.

Pool options: `size` (default 4, a whole number of at least 1), `memoryMb` (128), `maxRuns` (200: a worker is
replaced after that many runs), `idleMs` (five minutes: an idle worker is closed), `setupAllowance` (5000 ms: added
to a run's timeout before a worker that never answers is terminated), `closeGraceMs`, `libraries`, `egress`,
`observer`, `worker` and `workerData`. `closeGraceMs` (2000) is what host calls and HTTP calls that are still open get to
end in when a worker is done with. A worker that ended a run with an error, a timeout, or calls still pending is
discarded: a script's leftovers never reach the next one.

### Watching a pool

Give `observer` to count what the pool does with the metrics library you use. Each member is optional and is called
synchronously; one that throws, or gives a promise that is refused, is ignored, and never reaches a run. `onConsole` is
treated the same.

```js
new IsolatePool({
  observer: {
    retired: (reason) => retirements.inc({ reason }),
    waited: (ms) => waitTime.observe(ms),
    state: ({ busy, idle, waiting }) => { /* set your gauges */ },
    stuck: (workers) => { /* set your gauge, and alert above 0 */ },
  },
});
```

- `retired(reason)`: a worker was retired. `reason` is `'pending'` (the run left calls pending), `'error'` (the script
  threw), `'timeout'` (the script ran past its time, or the worker never answered), `'crash'` (the worker errored or
  exited), `'max_runs'` (it did its last run), `'idle'` (it sat idle for `idleMs`) or `'closed'` (the pool was closed).
- `waited(ms)`: a run that found every worker busy has got one, after `ms` milliseconds. A run that did not wait is
  not reported.
- `state({ busy, idle, waiting })`: the counts changed. `busy` workers are running a script or about to, `idle` ones
  are free, and `waiting` runs are queued for a worker.
- `stuck(workers)`: how many retired workers have not ended although they were terminated, when that changes. Most hold a
  processor until their script's built-in is done; one that was terminated in the middle of its own work can stay for
  good, doing nothing. Each keeps the process from exiting; see [What the limits do not hold](#what-the-limits-do-not-hold).

An `observer` that is not an object, or a member that is not a function, is refused when the pool is made.

### Host functions

A script reaches your code only through the functions a host module names. Write a worker entry that requires the
runtime and calls `serve`:

```js
// my-worker.js
const { isMainThread } = require('worker_threads');
const { serve } = require('@tilebench/isocage/worker-runtime');

if (!isMainThread) {
  serve(() => {
    const store = { get: async (key) => lookup(key) };
    return {
      // What `require('store')` gives a script: stubs for these dotted paths, calling `target`.
      modules: { store: { target: store, functions: ['get'] } },
      beforeRun: (data) => { /* the run's `data`; a throw fails the run */ },
      release: () => { /* when the pool closes the worker */ },
    };
  });
}
```

```js
const pool = new IsolatePool({ worker: require.resolve('./my-worker.js') });
await pool.run(`out = await require('store').get('a');`, { out: null }, { timeout: 5000 });
```

Arguments and results are copied as plain data (a `Buffer` here is a `Uint8Array` there; a `Map`, a `Set` or an error
arrives empty, and all that is refused as the value of an expression is refused here). A call that arrives after
its run ended is refused, and a worker that has calls pending at the end of a run is discarded. Host functions run with the host's
rights: they are yours to make safe. Names are checked when the worker starts: a module with no `functions` array, a
function its target lacks, a path that a longer one shadows, or a name used twice is an error.

### An HTTP client for scripts

Off unless you give `egress`. A script then has `require('axios')` (or the name you give as `module`), an axios-like
client whose calls are made in the worker, with no agent, proxy, socket or adapter of the script's choosing, a capped
time and number of redirects, and no blocked address on any hop, by number or by what a name resolves to.

```js
const { IsolatePool, DEFAULT_BLOCKED_RANGES } = require('@tilebench/isocage');

new IsolatePool({ egress: {} }); // refuses DEFAULT_BLOCKED_RANGES
new IsolatePool({ egress: { allow: ['10.0.0.5'] } }); // and lets this address through
new IsolatePool({ egress: { allowRanges: [['10.1.0.0', 16, 'ipv4']] } }); // and every address in this range
new IsolatePool({ egress: { ranges: [...DEFAULT_BLOCKED_RANGES, ['203.0.113.0', 24, 'ipv4']] } });
```

The default ranges are the unspecified, private, shared, loopback, link-local (cloud metadata), reserved and
multicast IPv4 ranges and the unspecified, loopback, NAT64, unique-local, link-local and multicast IPv6 ones; IPv4
written as IPv6 (`::ffff:127.0.0.1`) is checked as IPv4. A list you give replaces the default, and an empty list
refuses every address.

A call may have 1,000 headers, 10,000 query parameters and, sent as a form, 10,000 fields; its address and its
parameters, and its headers, may each be a mebibyte long, and a form 16. A body sent as JSON or as bytes has none of these
limits. An answer may have 16 MiB once it is unpacked; `maxResponseBytes` changes that.

`allow` and `allowRanges` open a hole in the guard: an address, or a range, that a script may reach although a blocked
range holds it. `allowRanges` takes `[address, prefix, family]` entries like `ranges` does, and is checked on the
address a name resolves to, on every hop, so a redirect to an address outside the ranges is still refused. It does not
widen the blocked ranges themselves: an address in no blocked range needs no entry. `allowRanges` that is not an array
of well-formed ranges is refused when the pool is made.

## Threat model

isocage defends against:

- a script reaching Node, `process`, `require` or the host's objects;
- one run's state (globals, prototypes, libraries it changed) reaching the next;
- a run exceeding its time, whatever it returns, throws, logs, passes to a host function or leaves behind, and one
  exceeding its memory, but for what the next section says;
- a script's HTTP reaching loopback, private, link-local or reserved addresses, when the egress guard is on;
- a host call that arrives after its run ended.

It does **not** defend against:

- Spectre-class side channels;
- what the next section says of time and memory;
- time or I/O spent inside the host functions you register: they run with your rights;
- bugs in isolated-vm or V8 themselves;
- denial of service by exhausting the worker pool (a pool of 4 serves 4 scripts at once; others wait);
- anything you copy into the context: the script can read all of it.

Report a flaw privately: [SECURITY.md](SECURITY.md).

### What the limits do not hold

Two things are V8's, and no code in the same process can hold them:

- **Some of V8's built-in functions cannot be interrupted**, and on very large inputs one can take seconds, or minutes.
  - `evaluate` returns only when it is done, and then throws: that the time is over, or that the memory was. Until then
    your thread is held.
  - A pool rejects the run about a quarter of a second after its timeout, and a new worker takes the old one's place. But
    the old thread cannot be ended, not by `worker.terminate()` either: it holds a processor until the built-in is done,
    and keeps the process from exiting until then, by `process.exit()` too (`SIGKILL` still ends it).
    `observer.stuck` tells how many there are. `size` bounds the runs at once, not the threads a hostile script leaves.
- **The memory cap is not a wall.** It is checked when V8 collects garbage. A script can pass it by far before that, and
  when V8 cannot find the memory it needs it ends the whole process, not the isolate.

Some are isocage's own:

- A value, a result or an answer is bounded, and taking it in still takes time: up to about a second on your thread for
  the largest that fit the default memory, outside the timeout for a pool's result. Lower `memoryMb` and it is less. The
  worker also holds copies of its own of what passes through it, beside the script's memory.
- A worker whose own thread is busy, as in a host function that does not return, answers only `setupAllowance` after the
  timeout. It is terminated then, in the middle of its work, which isolated-vm is not made for: about half of the workers
  terminated while a host function is busy never end, which `observer.stuck` counts, and now and then the whole process
  is aborted. It was so in every version.
- HTTP can outrun the timeout: taking in an answer near the limit, making a form near its own, or very many calls at once
  hold the worker's thread for seconds. The run is answered after that, and by `setupAllowance` after its timeout at the
  latest: then the worker is terminated, as in the point above. The size of an answer is bounded for each, and not for all
  that a script asks for at once: eight of 16 MiB took nearly 4 GB. Lower `maxResponseBytes` where scripts are not trusted.
- What a script of a pool throws is read by isolated-vm before isocage can cut it: its words can take the worker up to
  about three gigabytes for a moment (text with characters outside Latin-1 takes twice what other text does). Your thread
  gets 65,536 characters at most. (Of an expression they are cut before they leave.)
- The value of an expression and the arguments of a call are built again before they leave, beside what the script has:
  they need about twice their memory. An object of 400,000 keys ends the process at the default 64 MB, where the version
  before this rule (0.2.0) gave back one of some 650,000. Raise `memoryMb` where values are large.

So where the code is a stranger's, **run isocage in a process of its own**: one that holds nothing but what the scripts
need, that you give a memory limit (a container's, or the system's), and that you end with `SIGKILL` when it has not
answered a little after the timeout, then start again. Give up only the runs it had. A pool in such a process can be
watched from inside by `observer.stuck`; for `evaluate` the watch must be in the parent.

## Status and maintainers

0.x: the API may still change in a minor version. The project is maintained by its owner alone for now; a second
maintainer is to be named. Contributions are welcome under a DCO: see
[CONTRIBUTING.md](CONTRIBUTING.md). Changes are in [CHANGELOG.md](CHANGELOG.md).

## License

Apache-2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE). isolated-vm is ISC.
