# Changelog

All notable changes. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
follows [semantic versioning](https://semver.org/): until 1.0.0, a change to a default limit, the blocked ranges or
the threat model is a minor version.

## [Unreleased]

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
