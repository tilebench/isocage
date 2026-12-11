// SPDX-License-Identifier: Apache-2.0
/**
 * isocage's worker: runs scripts for the pool (`pool.ts`), one at a time,
 * each in a new isolate with no Node, a memory cap and a time limit, disposed
 * after it.
 *
 * The worker is trusted: it holds whatever its host module gives it (a client
 * with a token, an account). The script is not: it reaches the host only
 * through the functions the host names, which copy data across and nothing
 * else, and, when the pool turns it on, through an HTTP client whose calls are
 * made here and refused any blocked address (the egress guard).
 *
 * A run that leaves a host call or a timer pending on this side could act on
 * the next run's data, so the worker says how many are pending with its
 * result, and the pool keeps it only when none is; a call that comes in after
 * its run has ended is refused.
 *
 * CommonJS JavaScript, loadable by path in a worker thread without a build.
 * A host module requires this file and calls `serve(setup)`; `worker.js` is
 * the entry with no host.
 */
const { parentPort, workerData } = require('worker_threads');
const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');

/** What the pool gave this worker: `{ libraries, memoryLimit, egress }`. */
const options = workerData?.isocage ?? {};

/**
 * Addresses a script's HTTP calls may not reach, from `egress.ranges` as
 * `[address, prefix, family]` entries. A worker given none refuses every
 * address, so that a missing list never lets one through. IPv4 written as
 * IPv6 (`::ffff:127.0.0.1`) is checked as IPv4 by BlockList.
 */
let internal;

function useInternalRanges(ranges) {
  if (!Array.isArray(ranges) || ranges.length === 0) {
    internal = undefined;
    return;
  }
  const list = new net.BlockList();
  for (const [address, prefix, family] of ranges) {
    list.addSubnet(address, prefix, family);
  }
  internal = list;
}

function isInternalAddress(address) {
  return internal === undefined || internal.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');
}

useInternalRanges(options.egress?.ranges);

/** Addresses the pool lets a script reach although they are blocked (`egress.allow`). */
const allowed = options.egress?.allow ?? [];

/** Ranges the pool lets a script reach although they are blocked (`egress.allowRanges`, `[address, prefix, family]`). */
const allowedRanges = new net.BlockList();
for (const [address, prefix, family] of options.egress?.allowRanges ?? []) {
  allowedRanges.addSubnet(address, prefix, family);
}

const isInternalForScripts = (address) =>
  !allowed.includes(address) &&
  !allowedRanges.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4') &&
  isInternalAddress(address);

function refusal(host, address) {
  const error = new Error(
    `${host}${address && address !== host ? ` (${address})` : ''} is an internal address, which a script may not reach`,
  );
  error.code = 'EINTERNALADDRESS';
  return error;
}

/** A host as a URL writes it, without an IPv6 address's brackets. */
function bareHost(hostname) {
  return (hostname ?? '').replace(/^\[|\]$/g, '');
}

/** An address written in the URL is never looked up, so it is checked here. */
function checkLiteralHost(hostname, isInternal) {
  const host = bareHost(hostname);
  if (net.isIP(host) && isInternal(host)) {
    throw refusal(host);
  }
}

/** A name is checked on what it resolves to, as the connection will use it. */
function guardedLookup(isInternal) {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) {
        return callback(error);
      }
      const found = addresses.find(({ address }) => isInternal(address));
      if (found) {
        return callback(refusal(hostname, found.address));
      }
      return options.all
        ? callback(null, addresses)
        : callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

/**
 * A connection about to be opened, as Node's agents describe it: what to
 * connect with, or a refusal. No local socket, and no blocked address, by
 * number or by what the name resolves to, but `exempt` (`{ host, port }`, or
 * none), at that host and port exactly.
 */
function checkedConnection(options, isInternal, exempt) {
  if (options.socketPath) {
    throw refusal(options.socketPath);
  }
  const host = bareHost(options.host);
  if (exempt && host === exempt.host && Number(options.port) === exempt.port) {
    return options;
  }
  checkLiteralHost(host, isInternal);
  return { ...options, lookup: guardedLookup(isInternal) };
}

/**
 * http and https agents that open only what `checkedConnection` lets through,
 * keeping connections alive as Node's own global agents do (a pooled one is
 * reused only for the host and port it was checked for). A request made with
 * `agent: false` gets a new agent of the same class. `exempt()` is read at each
 * connection. A host module can make them Node's global agents, so that the
 * libraries it calls for a script are checked too.
 */
function guardedAgents(isInternal, exempt) {
  const guarded = (Agent) =>
    class extends Agent {
      createConnection(options, callback) {
        let checked;
        try {
          checked = checkedConnection(options, isInternal, exempt());
        } catch (error) {
          if (typeof callback !== 'function') {
            throw error;
          }
          // As a connection that failed: the request gets the error.
          callback(error);
          return undefined;
        }
        return super.createConnection(checked, callback);
      }
    };
  const options = { keepAlive: true, scheduling: 'lifo', timeout: 5000 };
  return { http: new (guarded(http.Agent))(options), https: new (guarded(https.Agent))(options) };
}

const MAX_REDIRECTS = 5;

/** What crosses into the isolate: data, with bytes as bytes. */
function toIsolate(value) {
  if (value === undefined) {
    return undefined;
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return new Uint8Array(value);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value.slice(0));
  }
  return JSON.parse(JSON.stringify(value));
}

/** What crosses out of it: bytes become a Buffer, as Node's libraries expect. */
function toHost(value) {
  if (value instanceof Uint8Array) {
    return Buffer.from(value);
  }
  if (Array.isArray(value)) {
    return value.map(toHost);
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toHost(item)]));
  }
  return value;
}

function responseOf(response) {
  return {
    status: response.status,
    statusText: response.statusText,
    headers: { ...response.headers },
    data: toIsolate(response.data),
  };
}

/**
 * A script's HTTP call (axios's request config), made here with what the
 * script may set: no agent, proxy, socket or adapter of its own, a capped time
 * and number of redirects, and no blocked address on any hop.
 */
async function httpRequest(config, isInternal = isInternalAddress, runLimit = 10000) {
  const axios = require('axios');
  // No call outlasts the run it belongs to: `runLimit` is its timeout.
  const {
    method,
    url,
    baseURL,
    headers,
    params,
    data,
    timeout,
    responseType,
    auth,
    maxRedirects,
  } = config ?? {};
  const request = {
    method,
    url,
    baseURL,
    headers,
    params,
    data: toHost(data),
    auth,
    timeout: Math.min(Number(timeout) || runLimit, runLimit),
    responseType: ['arraybuffer', 'text'].includes(responseType) ? responseType : 'json',
    maxRedirects: Math.min(maxRedirects ?? MAX_REDIRECTS, MAX_REDIRECTS),
    proxy: false,
    lookup: guardedLookup(isInternal),
    beforeRedirect: (options) => checkLiteralHost(options.hostname, isInternal),
  };
  try {
    const target = new URL(axios.getUri(request));
    if (!['http:', 'https:'].includes(target.protocol)) {
      throw new Error(`A script may call http and https addresses only, not ${target.protocol}`);
    }
    checkLiteralHost(target.hostname, isInternal);
    return { response: responseOf(await axios.request(request)) };
  } catch (error) {
    return {
      error: {
        message: error.message,
        code: error.code,
        response: error.response && responseOf(error.response),
      },
    };
  }
}

/** For a worker started without `workerData.isocage`: an unknown name is still "Cannot find module". */
const NO_LIBRARIES = `globalThis.__library = (name) => { throw new Error('Cannot find module ' + name); };`;

/**
 * Inside the isolate: `require` of the host's modules, of the HTTP client and
 * of the libraries, `console`, and timers, as stubs that call out.
 */
const SCRIPT_GLOBALS = `
(function () {
  // Kept here: the globals they came in by are deleted below.
  const [modules, hostCall, httpModule, httpCall, consoleCall, sleep] = [__hostModules, __host, __httpModule, __http, __console, __sleep];
  const call = (reference, args) =>
    reference.apply(undefined, args, { arguments: { copy: true }, result: { promise: true, copy: true } });
  const loaded = {};
  for (const [name, functions] of Object.entries(modules)) {
    const stubs = {};
    for (const path of functions) {
      const keys = path.split('.');
      let parent = stubs;
      for (const key of keys.slice(0, -1)) {
        parent = parent[key] ??= {};
      }
      parent[keys[keys.length - 1]] = (...args) => call(hostCall, [name, path, args]);
    }
    loaded[name] = stubs;
  }
  if (httpModule) {
    const request = (config) =>
      call(httpCall, [config]).then(({ response, error }) => {
        if (error) {
          const thrown = new Error(error.message);
          thrown.code = error.code;
          thrown.response = error.response;
          throw thrown;
        }
        return response;
      });
    const axios = (urlOrConfig, config) =>
      typeof urlOrConfig === 'string' ? request({ ...config, url: urlOrConfig }) : request(urlOrConfig);
    axios.request = request;
    for (const method of ['get', 'delete', 'head', 'options']) {
      axios[method] = (url, config) => request({ ...config, method, url });
    }
    for (const method of ['post', 'put', 'patch']) {
      axios[method] = (url, data, config) => request({ ...config, method, url, data });
    }
    axios.default = axios;
    loaded[httpModule] = axios;
  }
  globalThis.require = (name) => (Object.hasOwn(loaded, name) ? loaded[name] : __library(name));
  const clone = (arg) => {
    if (arg instanceof Error) return arg.toString();
    try {
      return JSON.parse(JSON.stringify(arg)) ?? String(arg);
    } catch {
      return String(arg);
    }
  };
  // Timers, as Node gave them; the callback runs in here.
  const cleared = new Set();
  let lastTimer = 0;
  globalThis.setTimeout = (callback, ms, ...args) => {
    const id = ++lastTimer;
    sleep.apply(undefined, [Number(ms) || 0], { result: { promise: true } }).then(() => {
      if (!cleared.delete(id)) callback(...args);
    });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    if (id) cleared.add(id);
  };
  globalThis.console = {};
  for (const level of ['log', 'info', 'warn', 'error']) {
    globalThis.console[level] = (...args) =>
      consoleCall.applyIgnored(undefined, [level, args.map(clone)], { arguments: { copy: true } });
  }
  for (const name of ['__hostModules', '__host', '__httpModule', '__http', '__console', '__sleep']) {
    delete globalThis[name];
  }
})();
`;

/**
 * Calls the function at `path` (`Class.method`) of the host's module `name`,
 * on its parent, as the module has it now. Only a function the host named.
 */
function callHost(modules, name, path, args) {
  const module = Object.hasOwn(modules, name) ? modules[name] : undefined;
  if (!module || !module.functions.includes(path)) {
    throw new Error(`${name} has no function ${path}`);
  }
  const keys = path.split('.');
  const parent = keys.slice(0, -1).reduce((value, key) => value[key], module.target);
  return parent[keys[keys.length - 1]](...args);
}

/** The run this worker has in hand, if any. */
const runs = { active: undefined };

/** A call this side makes for a script, counted in `counter.pending` until it settles. */
async function counted(counter, start) {
  counter.pending++;
  try {
    return await start();
  } finally {
    counter.pending--;
  }
}

/**
 * A call to the host or the network for run `runId`. Refused once that run
 * has ended: a host that reads its state when a call executes would act with
 * the next run's.
 */
async function hostCall(runId, counter, start) {
  if (runs.active !== runId) {
    throw new Error('The script has ended: its call was not made');
  }
  return counted(counter, start);
}

/**
 * Whether `error` is isolated-vm's own timeout of an eval, which can fire
 * before the run's deadline does when the worker's event loop is slow: the
 * same event, reported in isocage's words. A script that throws that text
 * itself, before its time is up, keeps its message.
 */
function isolateTimedOut(error, begun, timeout) {
  return error?.message === 'Script execution timed out.' && Date.now() - begun >= timeout;
}

/**
 * One run: `{ runId, script, context, data, timeout }`. Every message it
 * sends carries the run's id, and its result says how many calls and timers
 * it left pending on this side.
 */
async function run(ivm, host, shapes, { runId, script, context, data, timeout }) {
  runs.active = runId;
  const counter = { pending: 0 };
  let isolate;
  let timedOut = false;
  let deadline;
  let begun;
  let message;
  try {
    host.beforeRun?.(data);
    isolate = new ivm.Isolate({ memoryLimit: options.memoryLimit });
    begun = Date.now();
    // A timeout on eval covers only what runs before the first await.
    deadline = setTimeout(() => {
      timedOut = true;
      isolate.dispose();
    }, timeout);
    const vmContext = await isolate.createContext();
    const global = vmContext.global;
    for (const [name, value] of Object.entries(context)) {
      if (value !== undefined) {
        await global.set(name, new ivm.ExternalCopy(value).copyInto({ release: true }));
      }
    }
    await global.set('__hostModules', shapes.copyInto());
    await global.set(
      '__host',
      new ivm.Reference((name, path, args) =>
        hostCall(runId, counter, async () => toIsolate(await callHost(host.modules, name, path, toHost(args)))),
      ),
    );
    await global.set('__httpModule', options.egress?.module);
    await global.set(
      '__http',
      new ivm.Reference((request) => hostCall(runId, counter, () => httpRequest(request, isInternalForScripts, timeout))),
    );
    await global.set(
      '__console',
      new ivm.Reference((level, args) => parentPort.postMessage({ type: 'console', level, runId, data: args })),
    );
    await global.set(
      '__sleep',
      new ivm.Reference((ms) => counted(counter, () => new Promise((resolve) => setTimeout(resolve, Math.min(ms, timeout))))),
    );
    await vmContext.eval((options.libraries ?? NO_LIBRARIES) + SCRIPT_GLOBALS, { timeout });
    await vmContext.eval(`(async () => {\n${script}\n})().then(() => undefined)`, { promise: true, timeout });
    // What it left in the names it was given, as the caller reads them back.
    const result = await vmContext.eval(
      `JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(context))}.map((name) => [name, globalThis[name]])))`,
      { timeout },
    );
    message = { type: 'result', runId, data: JSON.parse(result) };
  } catch (error) {
    const timeoutReached = timedOut || isolateTimedOut(error, begun, timeout);
    message = {
      type: 'error',
      runId,
      message: timeoutReached ? `Script execution timed out after ${timeout}ms` : error?.message ?? String(error),
      // The pool counts it as a timeout, not an error.
      timedOut: timeoutReached,
    };
  } finally {
    clearTimeout(deadline);
    if (isolate && !isolate.isDisposed) {
      isolate.dispose();
    }
  }
  // A call the script made last may reach this side only now.
  await new Promise((resolve) => setImmediate(resolve));
  runs.active = undefined;
  parentPort.postMessage({ ...message, pending: counter.pending });
}

/**
 * Refuses a host that would be read wrongly: modules and functions are checked once here, not at a script's call.
 * A name is one thing: a host module, the HTTP client's name or a library.
 */
function checkModules(modules, { egress, libraryNames = [] }) {
  const taken = new Set(libraryNames);
  if (egress) {
    taken.add(egress.module);
    try {
      require.resolve('axios');
    } catch {
      throw new Error('The egress guard needs the axios package, which is an optional peer dependency of isocage: install it');
    }
  }
  for (const [name, module] of Object.entries(modules)) {
    if (taken.has(name)) {
      throw new Error(`The host module ${name} has the name of a library or of the HTTP client`);
    }
    taken.add(name);
    if (!Array.isArray(module?.functions)) {
      throw new Error(`The host module ${name} needs a functions array`);
    }
    for (const path of module.functions) {
      if (module.functions.some((other) => other !== path && other.startsWith(`${path}.`))) {
        throw new Error(`The host module ${name} names ${path} as a function and as a parent of another`);
      }
      const keys = path.split('.');
      const parent = keys.slice(0, -1).reduce((value, key) => value?.[key], module.target);
      if (typeof parent?.[keys[keys.length - 1]] !== 'function') {
        throw new Error(`The host module ${name} names ${path}, which its target has no function of`);
      }
    }
  }
}

/**
 * Sets the host up once, then takes runs, one at a time. `setup` is called
 * with `{ ivm, memoryLimit, isInternal }` before the first run (`isInternal`
 * is the egress check with the pool's allowed addresses, for the host's own
 * `guardedAgents`) and returns the host:
 *
 * - `modules`: `{ [name]: { target, functions } }`, what `require(name)` gives
 *   a script: a stub for each dotted path of `functions` (`'Record.getOne'`),
 *   which calls that function of `target`, its arguments and its result copied
 *   (bytes as a Buffer here and a Uint8Array there);
 * - `beforeRun(data)`: called with each run's `data` before its script runs;
 *   a throw fails the run;
 * - `release()`: called when the pool asks the worker to close, to let go of
 *   anything of isolated-vm the host still holds: a worker that ends with such
 *   a handle in its heap can abort the whole process.
 */
function serve(setup = () => ({})) {
  const ivm = require('isolated-vm');
  const host = setup({ ivm, memoryLimit: options.memoryLimit, isInternal: isInternalForScripts }) ?? {};
  host.modules ??= {};
  checkModules(host.modules, options);
  // The host's functions do not change in the worker's life: copied in each run, made once.
  const shapes = new ivm.ExternalCopy(
    Object.fromEntries(Object.entries(host.modules).map(([name, module]) => [name, module.functions])),
  );
  parentPort.on('message', (message) => {
    if (message?.type === 'close') {
      // Nothing of isolated-vm is left in this thread's heap when it ends by
      // itself: a worker terminated with a handle of it still there, or an
      // isolate's thread still to wake it, aborted the whole process.
      host.release?.();
      shapes.release();
      parentPort.close();
    } else if (message?.type === 'run') {
      run(ivm, host, shapes, message).catch((error) => {
        runs.active = undefined;
        parentPort.postMessage({ type: 'error', runId: message.runId, message: error?.message ?? String(error) });
      });
    }
  });
}

module.exports = {
  serve,
  guardedAgents,
  bareHost,
  isInternalAddress,
  // Not API: for isocage's own specs, and free to change in any release.
  internals: { useInternalRanges, isInternalForScripts, httpRequest, runs, hostCall, checkModules },
};
