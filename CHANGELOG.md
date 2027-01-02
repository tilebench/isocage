# Changelog

All notable changes. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
follows [semantic versioning](https://semver.org/): until 1.0.0, a change to a default limit, the blocked ranges or
the threat model is a minor version.

## [Unreleased]

## [0.3.0]

Fixed:

- What an expression gives, and the words of its error, are built again as plain data of a bounded size within its timed
  run, and nothing it left for later runs. A small value could also take the caller many seconds to take in, after the
  timeout.
- A pool's worker reads a script's result and log lines with the built-ins as they were before the script, which could
  forge the result's shape by changing them. What a script leaves, logs and passes to host functions is counted in the
  script's own time: some small values kept the worker busy long after the timeout, or filled the process's memory.
- A pool rejects a run at its timeout also when the script is in a built-in function that V8 cannot interrupt. It took
  `setupAllowance` (5 seconds) more.
- `IsolatePool.close()` stops the scripts in hand before their workers end. With host calls open a worker often never
  ended, and the process could not exit; or the process was aborted. It no longer waits for a worker that cannot be ended.
- `evaluate('new Float16Array(1)')` aborted the process.
- A timeout with a fraction was refused by `evaluate`, and one of more than 24 days ended a pool's run at once.
- An `onConsole` that throws, and an observer that gives a promise that is refused, no longer reach the process.

Changed:

- Each expression has an isolate of its own, where all of a sandbox's shared one. It costs one to two milliseconds more
  for each, and some milliseconds more for one that loads a large library.
- What an expression leaves for later (a promise's `then`) no longer runs, and a promise refused with no handler no longer
  fails it.
- The value of an expression is limited to about `memoryMb`, and a `Map` or `Set` in it to about 10,000 numbers as keys
  (at the default memory). Only the kinds of values that the README names leave, and all others are refused, shared memory
  and WebAssembly modules among them. Arrays can be nested some 1,500 deep, maps and sets 1,100, where it was over 3,000.
  The words of an error are cut at 65,536 characters. A getter is read, where the value was refused, and a `Proxy` taken
  as what it shows.
- A value, and the arguments of a call, need about twice their memory, as they are built again before they leave. An object
  of 400,000 keys ends the process at the default 64 MB, where some 650,000 were given back: raise `memoryMb`.
- An error in the old style (`E.prototype = Object.create(Error.prototype)`), and any object with a native function on a
  prototype of its own that has no constructor, is refused as a value and as an argument. Thrown, it is an error as before.
- New limits of a pool, each counted as if nothing were shared: what a script leaves, a line of its log, and the
  arguments of the calls that wait together, each about `memoryMb`. 10,000 host calls, HTTP calls and timers waiting at
  once.
- New limits of a script's HTTP calls: 1,000 headers, 10,000 query parameters and 10,000 form fields, an address,
  parameters and headers of a mebibyte each, a form of 16, and **answers of 16 MiB** (`egress.maxResponseBytes`).
- `console` in a script waits until a line is taken, and now and then until the owner has taken all there are.
- A getter in a host call's arguments is read, where the call was refused. Large arguments are slower, as they are built
  again before they leave.
- The threat model says what the limits do not hold: built-in functions that V8 cannot interrupt, and memory that ends the
  process. Run scripts you do not trust in a process of their own.

Added:

- `observer.stuck(workers)`: how many retired workers could not be ended.
- `egress.maxResponseBytes`.

## [0.2.0]

- `egress.allowRanges`: ranges of addresses (`[address, prefix, family]`, as `ranges`) that scripts may reach although a
  blocked range holds them, checked on the address a name resolves to, on every hop. A value that is not an array of
  well-formed ranges is refused when the pool is made.
- `IsolatePool`'s `observer` option, with the `PoolObserver`, `PoolState` and `RetireReason` types: `retired(reason)`
  when a worker is retired (`pending`, `error`, `timeout`, `crash`, `max_runs`, `idle` or `closed`), `waited(ms)` for how
  long a run that found every worker busy waited, and `state({ busy, idle, waiting })` when the counts change. An
  observer that throws is ignored; one that is not an object, or a member that is not a function, is refused when the
  pool is made.

## [0.1.1]

No change to the code. The first release made by the release workflow, so the package carries npm's
provenance for its build.

## [0.1.0]

First release.

- A package library's module keys use `/` on every platform, so `commonJsLibrary` loads its files on Windows.
- `createSandbox`: one isolate with a memory cap, a fresh context for each expression, the context copied in and the
  value copied out, a new isolate after one ran out of memory; the libraries an expression may reach are an option.
- `IsolatePool`: scripts on pooled worker threads, each in a fresh isolate; a worker is replaced after `maxRuns`,
  closed after `idleMs`, discarded when calls are still pending at the end of a run, and terminated at the run's
  timeout plus `setupAllowance`.
- A host-function bridge: a host module names the functions a script may call; arguments and results are copied, and
  a call that arrives after its run ended is refused.
- An opt-in HTTP client for scripts (the egress guard) that refuses loopback, private, link-local and reserved
  addresses, IPv4 written as IPv6 included, on every redirect; the ranges are the caller's to change.
- Options are checked when given: a pool size below 1 or not whole, a timeout that is not a positive number, two
  libraries or modules of one name, a host module with no `functions` array, a path that a longer one shadows, a
  function the target lacks, and `egress.allow` that is not an array.
- `@tilebench/isocage/worker-runtime`, the file a host module's worker entry requires to call `serve(setup)`.
