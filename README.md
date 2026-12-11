# isocage

[![CI](https://github.com/tilebench/isocage/actions/workflows/ci.yml/badge.svg)](https://github.com/tilebench/isocage/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/tilebench/isocage/badge)](https://scorecard.dev/viewer/?uri=github.com/tilebench/isocage)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Run untrusted JavaScript in [isolated-vm](https://github.com/laverdet/isolated-vm) from Node.

- **Expressions**: one isolate with a memory cap, a fresh context for each expression, the context copied in and the
  result copied out. Nothing one expression does is there for the next.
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
  to proxy. Data crosses by copy. isocage adds what a host needs around that: limits that hold, a new isolate for each
  script, workers that do not carry state from one run to the next, and a guarded network.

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

## Expressions

```js
const { createSandbox } = require('@tilebench/isocage');

const sandbox = createSandbox({ memoryMb: 64, timeout: 1000 });

sandbox.evaluate('price * quantity', { price: 3, quantity: 4 }); // 12
sandbox.evaluate('typeof process + typeof require'); // 'undefinedundefined'
sandbox.evaluate('while (true) {}', {}, { timeout: 50 }); // throws: Script execution timed out.
```

`evaluate(expression, context, { timeout })` runs the expression in a new context of the sandbox's isolate, with each
entry of `context` copied in as a global, and returns a copy of the value of its last statement. It throws what the
expression throws, and when it runs past its timeout or out of memory (the isolate is then replaced).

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

Define functions in a `prelude` with a declaration (`function now() {}`), not as `globalThis.now = () => ...`: an
arrow assigned to the global kept each expression's context alive, and after some 400 expressions the isolate ran out
of memory and was disposed, failing the expression that was running.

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

Pool options: `size` (default 4, a whole number of at least 1), `memoryMb` (128), `maxRuns` (200: a worker is
replaced after that many runs), `idleMs` (five minutes: an idle worker is closed), `setupAllowance` (5000 ms: added
to a run's timeout before a worker that never answers is terminated), `closeGraceMs`, `libraries`, `egress`,
`observer`, `worker` and `workerData`. A worker that ended a run with an error, a timeout, or calls still pending is
discarded: a script's leftovers never reach the next one.

### Watching a pool

Give `observer` to count what the pool does with the metrics library you use. Each member is optional and is called
synchronously; one that throws is ignored, and never reaches a run.

```js
new IsolatePool({
  observer: {
    retired: (reason) => retirements.inc({ reason }),
    waited: (ms) => waitTime.observe(ms),
    state: ({ busy, idle, waiting }) => { /* set your gauges */ },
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

Arguments and results are copied (a `Buffer` here is a `Uint8Array` there). A call that arrives after its run ended
is refused, and a worker that has calls pending at the end of a run is discarded. Host functions run with the host's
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

`allow` and `allowRanges` open a hole in the guard: an address, or a range, that a script may reach although a blocked
range holds it. `allowRanges` takes `[address, prefix, family]` entries like `ranges` does, and is checked on the
address a name resolves to, on every hop, so a redirect to an address outside the ranges is still refused. It does not
widen the blocked ranges themselves: an address in no blocked range needs no entry. `allowRanges` that is not an array
of well-formed ranges is refused when the pool is made.

## Threat model

isocage defends against:

- a script reaching Node, `process`, `require` or the host's objects;
- one run's state (globals, prototypes, libraries it changed) reaching the next;
- a run exceeding its memory or its time;
- a script's HTTP reaching loopback, private, link-local or reserved addresses, when the egress guard is on;
- a host call that arrives after its run ended.

It does **not** defend against:

- Spectre-class side channels;
- time or I/O spent inside the host functions you register: they run with your rights;
- bugs in isolated-vm or V8 themselves;
- denial of service by exhausting the worker pool (a pool of 4 serves 4 scripts at once; others wait);
- anything you copy into the context: the script can read all of it.

Report a flaw privately: [SECURITY.md](SECURITY.md).

## Status and maintainers

0.x: the API may still change in a minor version. The project is maintained by its owner alone for now; a second
maintainer is to be named before the first release. Contributions are welcome under a DCO: see
[CONTRIBUTING.md](CONTRIBUTING.md). Changes are in [CHANGELOG.md](CHANGELOG.md).

## License

Apache-2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE). isolated-vm is ISC.
