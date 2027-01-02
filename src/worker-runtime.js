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
const { OUTGOING } = require('./outgoing.js');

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
/** More than these would keep this thread busy past any timeout: axios goes over the others for each. */
const MAX_HEADERS = 1000;
const MAX_FIELDS = 10000;
/** How long an address with its parameters, or all the headers, may be: far more than servers take. */
const MAX_HEAD_LENGTH = 2 ** 20;
const MAX_FORM_LENGTH = 2 ** 24;
/** How large an answer may be, unless the pool says otherwise. */
const MAX_RESPONSE_BYTES = 2 ** 24;

/**
 * Refuses `value` when it holds more than `most` entries, those of what it holds included, or when they are longer
 * than `longest` as axios writes them: each with the names of all it is in.
 */
function checkEntries(what, value, most, longest) {
  let count = 0;
  let length = 0;
  const visit = (held, path) => {
    if (held === null || typeof held !== 'object' || held instanceof Uint8Array || held instanceof Date) {
      length += path + (held instanceof Uint8Array || typeof held === 'string' ? held.length : 24);
      if (length > longest) {
        throw new Error(`The ${what} of a script's HTTP call may be ${longest} characters long at most`);
      }
      return;
    }
    for (const key in held) {
      if (++count > most) {
        throw new Error(`A script's HTTP call may have ${most} ${what} at most`);
      }
      visit(held[key], path + key.length + 2);
    }
  };
  visit(value, 0);
}

/** Of the parts of a call, axios takes the longest for these. A body sent as JSON or as bytes is not among them. */
function checkParts({ method, url, baseURL, auth, headers, params, data }) {
  checkEntries('address', { method, url, baseURL, auth }, 20, MAX_HEAD_LENGTH);
  // Given as text, a header is a line.
  checkEntries('headers', typeof headers === 'string' ? headers.split('\n', MAX_HEADERS + 1) : headers, MAX_HEADERS, MAX_HEAD_LENGTH);
  checkEntries('parameters', params, MAX_FIELDS, MAX_HEAD_LENGTH);
  if (/form-(data|urlencoded)/i.test(JSON.stringify(headers))) {
    checkEntries('form fields', data, MAX_FIELDS, MAX_FORM_LENGTH);
  }
}

/** What crosses into the isolate: data, with bytes as bytes. */
function toIsolate(value) {
  if (value === undefined || typeof value === 'string') {
    return value;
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
    maxRedirects: Number.isInteger(maxRedirects) ? Math.min(Math.max(maxRedirects, 0), MAX_REDIRECTS) : MAX_REDIRECTS,
    // Of the answer as it is once it is unpacked.
    maxContentLength: options.egress?.maxResponseBytes ?? MAX_RESPONSE_BYTES,
    proxy: false,
    lookup: guardedLookup(isInternal),
    beforeRedirect: (options) => checkLiteralHost(options.hostname, isInternal),
  };
  try {
    checkParts(request);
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

/** For a worker started without `workerData.isocage`: isolated-vm's own default, and an unknown name is still "Cannot find module". */
const DEFAULT_MEMORY_MB = 128;
const NO_LIBRARIES = `globalThis.__library = (name) => { throw new Error('Cannot find module ' + name); };`;

/** How many calls to the host and timers a script can have waiting for an answer. */
const MOST_WAITING = 10000;

/** How much of a log, a line counted as a kilobyte and its data, goes to the owner before it must have taken it. */
const LOG_IN_A_TURN = 2 ** 20;

/**
 * Inside the isolate: `require` of the host's modules, of the HTTP client and
 * of the libraries, `console`, and timers, as stubs that call out. Its value
 * is the function that reads what the script left in the names it was given.
 *
 * What is used once the script runs is taken before it, as it may change any
 * built-in. Options have no prototype, so that nothing is read from one the
 * script changed. What a script hands over goes by `outgoing.js`: as plain
 * data, built again and counted in here. More than the isolate's memory holds
 * is refused: in the arguments of all the calls that wait together, in a line
 * of the log, and in what the script left in its names.
 */
const scriptGlobals = (memoryLimit) => `
(function () {
  'use strict';
  // Kept here: the globals they came in by are deleted below.
  const [modules, hostCall, httpModule, httpCall, consoleCall, sleep] = [__hostModules, __host, __httpModule, __http, __console, __sleep];
  const { plain, sizeOfJson, wordsOf } = ${OUTGOING};
  const root = globalThis;
  const { create, defineProperty: define, hasOwn, keys: keysOf, setPrototypeOf } = Object;
  const { parse, stringify } = JSON;
  const [TooLarge, Text, Numeric, Failure] = [RangeError, String, Number, Error];
  const refused = Promise.reject.bind(Promise);
  const answers = new BigInt64Array(__answers, 0, 2);
  const taken = new Int32Array(__answers, 16, 1);
  const { load, wait } = Atomics;
  const { apply } = Reflect;
  const { then } = Promise.prototype;
  const { add: putInSet, delete: takeFromSet } = Set.prototype;
  const isInstance = Function.prototype[Symbol.hasInstance];
  const COPY = { __proto__: null, copy: true };
  const CALL = { __proto__: null, arguments: COPY, result: { __proto__: null, promise: true, copy: true } };
  const TELL = { __proto__: null, arguments: COPY };
  const WAIT = { __proto__: null, result: { __proto__: null, promise: true } };
  const MOST = ${memoryLimit * 2 ** 20};
  /** A property of \`held\` itself: what it lacks is read from no prototype. */
  const ownOf = (held, name) => (hasOwn(held, name) ? held[name] : undefined);
  // Calls and timers still to be answered, and the size of their arguments: a script that makes them without end, waiting
  // for none, would fill the host's side with them faster than it gets to its clock. The host's side counts what it has
  // answered where both can read it: a \`then\` here on each answer would count too, but made a worker that is terminated
  // in a call far likelier to hang.
  let [made, sent, answeredSize] = [0, 0, 0];
  const waited = (start, args) => {
    if (made - Numeric(load(answers, 0)) >= ${MOST_WAITING}) throw new TooLarge('A script may have ${MOST_WAITING} calls and timers waiting at once');
    answeredSize = Numeric(load(answers, 1));
    // This call's own: reading its arguments can run code that makes another.
    let taken = 0;
    let tooMuch = false;
    const take = (size) => {
      taken += size;
      sent += size;
      tooMuch = sent - answeredSize > MOST;
      if (tooMuch) throw new TooLarge('The arguments of calls are more than the script has memory for');
    };
    try {
      const copied = plain(args, take, false);
      const answer = start(taken, copied);
      made++;
      return answer;
    } catch (error) {
      sent -= taken;
      if (tooMuch) throw error;
      return refused(error);
    }
  };
  const loaded = create(null);
  for (const [name, functions] of Object.entries(modules)) {
    const stubs = {};
    for (const path of functions) {
      const keys = path.split('.');
      let parent = stubs;
      for (const key of keys.slice(0, -1)) {
        parent = parent[key] ??= {};
      }
      parent[keys[keys.length - 1]] = (...args) => waited((size, copied) => hostCall.apply(undefined, [size, name, path, copied], CALL), args);
    }
    loaded[name] = stubs;
  }
  if (httpModule) {
    const request = (config) =>
      apply(then, waited((size, copied) => httpCall.apply(undefined, [size, copied], CALL), config), [
        (answer) => {
          const error = ownOf(answer, 'error');
          if (!error) return ownOf(answer, 'response');
          const thrown = new Failure(ownOf(error, 'message'));
          for (let i = 0; i < 2; i++) {
            const name = i ? 'response' : 'code';
            define(thrown, name, { __proto__: null, value: ownOf(error, name), writable: true, enumerable: true, configurable: true });
          }
          throw thrown;
        },
      ]);
    // The config a script gave, with what its call said besides.
    const withParts = (config, parts) => {
      const all = setPrototypeOf({}, null);
      for (let i = 0; i < 2; i++) {
        const from = i ? parts : config;
        const names = from === undefined || from === null ? [] : keysOf(from);
        for (let j = 0; j < names.length; j++) all[names[j]] = from[names[j]];
      }
      return all;
    };
    const axios = (urlOrConfig, config) =>
      typeof urlOrConfig === 'string' ? request(withParts(config, { url: urlOrConfig })) : request(urlOrConfig);
    axios.request = request;
    for (const method of ['get', 'delete', 'head', 'options']) {
      axios[method] = (url, config) => request(withParts(config, { method, url }));
    }
    for (const method of ['post', 'put', 'patch']) {
      axios[method] = (url, data, config) => request(withParts(config, { method, url, data }));
    }
    axios.default = axios;
    loaded[httpModule] = axios;
  }
  const library = __library;
  root.require = (name) => (hasOwn(loaded, name) ? loaded[name] : library(name));
  let [untaken, turns] = [0, 0];
  const tooLong = () => {
    throw new TooLarge('A line of the log is more than the script has memory for');
  };
  const clone = (arg) => {
    if (typeof arg === 'string') return arg;
    if (apply(isInstance, Failure, [arg])) return Text(arg.toString());
    let text;
    try {
      text = stringify(arg);
    } catch {
      return Text(arg);
    }
    if (text === undefined) return Text(arg);
    if (sizeOfJson(text, MOST) > MOST) tooLong();
    return parse(text) ?? Text(arg);
  };
  // Timers, as Node gave them; the callback runs in here.
  const cleared = new Set();
  let lastTimer = 0;
  root.setTimeout = (callback, ms, ...args) => {
    const id = ++lastTimer;
    apply(then, waited((size, copied) => sleep.apply(undefined, [size, copied], WAIT), Numeric(ms) || 0), [
      () => {
        if (!apply(takeFromSet, cleared, [id])) apply(callback, undefined, args);
      },
    ]);
    return id;
  };
  root.clearTimeout = (id) => {
    if (id) apply(putInSet, cleared, [id]);
  };
  root.console = {};
  for (const level of ['log', 'info', 'warn', 'error']) {
    root.console[level] = (...args) => {
      let size = 0;
      const take = (more) => {
        size += more;
        if (size > MOST) tooLong();
      };
      const data = setPrototypeOf([], null);
      for (let i = 0; i < args.length; i++) data[i] = plain(clone(args[i]), take, false);
      // A script that logs without end fills no queue: it waits until this side has each line, and now and then until the
      // owner has taken them, who can be slower than the script is.
      untaken += 1024 + size;
      const full = untaken >= ${LOG_IN_A_TURN};
      consoleCall.applySync(undefined, [level, data, full], TELL);
      if (full) {
        untaken = 0;
        wait(taken, 0, turns++);
      }
    };
  }
  for (const name of ['__answers', '__hostModules', '__host', '__httpModule', '__http', '__console', '__sleep']) {
    delete root[name];
  }
  // An error as it leaves: isolated-vm would read one of the script's itself, whatever its words are and however long.
  const NO_ERROR = 'An object was thrown from supplied code within isolated-vm, but that object was not an instance of \`Error\`.';
  const worded = (error) => {
    if (error === null || (typeof error !== 'object' && typeof error !== 'function')) {
      if (typeof error === 'symbol') return new Failure(NO_ERROR);
      return typeof error === 'string' ? wordsOf({ __proto__: null, message: error }).message : error;
    }
    const { message, stack } = wordsOf(error);
    return define(new Failure(message ?? (stack === undefined ? NO_ERROR : '')), 'stack', { __proto__: null, value: stack ?? '' });
  };
  // An async function gives a promise of V8's own, and nothing of the script's, whatever it made of the built-ins. What the
  // script throws goes as it is, for isolated-vm to read: a \`catch\` here runs as a worker that was terminated in a host
  // call ends, and then half of them never did.
  root.__begin = async (script) => {
    delete root.__begin;
    await script();
  };
  return (names) => {
    try {
      let text = '';
      for (let i = 0; i < names.length; i++) {
        // One by one: of an object with them all, a name \`toJSON\` would be its method.
        const left = stringify(root[names[i]]);
        if (left !== undefined) text += (text && ',') + stringify(names[i]) + ':' + left;
      }
      if (sizeOfJson(text, MOST) > MOST) throw new TooLarge('What the script left is more than it has memory for');
      return '{' + text + '}';
    } catch (error) {
      throw worded(error);
    }
  };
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
const runs = { active: undefined, stop: undefined, taken: undefined };

/** The host calls and HTTP calls that are open, and what to do when none is. */
const calls = { open: 0, whenNone: undefined };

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
  calls.open++;
  try {
    return await counted(counter, start);
  } finally {
    if (--calls.open === 0) {
      calls.whenNone?.();
    }
  }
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

/** How many answers a script is sent before it must take them in; one to a call with a megabyte of arguments counts as two. */
const ANSWERS_IN_A_TURN = 100;

/** What a host does as its last call ends has this long. */
const LAST_TURNS_MS = 50;

/** The most of an error's message that goes to the owner. */
const MOST_WORDS = 2 ** 16 + 3;

/** How long a script stopped at its timeout has to end, before its run is answered without it. */
const STOP_GRACE_MS = 250;

/**
 * One run: `{ runId, script, context, data, timeout }`. Every message it
 * sends carries the run's id, and its result says how many calls and timers
 * it left pending on this side.
 *
 * Whatever reads something of the script's does it in the isolate, before the
 * deadline is cleared. A few built-ins of V8 cannot be interrupted: a script
 * in one is not waited for, and the pool, which sees that this worker does not
 * end, tells its observer.
 */
async function run(ivm, host, shapes, { runId, script, context, data, timeout }) {
  runs.active = runId;
  const counter = { pending: 0 };
  let isolate;
  let timedOut = false;
  let deadline;
  let begun;
  let message;
  let stopWaiting;
  const unstoppable = new Promise((resolve, reject) => {
    stopWaiting = () => {
      timedOut = true;
      reject(new Error('The script does not stop'));
    };
  });
  let closed = false;
  runs.stop = () => {
    closed = true;
    if (isolate && !isolate.isDisposed) {
      isolate.dispose();
    }
    stopWaiting();
  };
  const work = async () => {
    isolate = new ivm.Isolate({ memoryLimit: options.memoryLimit });
    begun = Date.now();
    // A timeout on eval covers only what runs before the first await.
    deadline = setTimeout(() => {
      // Unless it is gone already, as when its memory was over.
      if (!isolate.isDisposed) {
        timedOut = true;
        isolate.dispose();
      }
      deadline = setTimeout(stopWaiting, STOP_GRACE_MS);
    }, timeout);
    const vmContext = await isolate.createContext();
    const global = vmContext.global;
    for (const [name, value] of Object.entries(context)) {
      if (value !== undefined) {
        await global.set(name, new ivm.ExternalCopy(value).copyInto({ release: true }));
      }
    }
    // How many of its calls and timers were answered, and the size of their arguments, which the script's side reads.
    const shared = new SharedArrayBuffer(24);
    const answers = new BigInt64Array(shared, 0, 2);
    // How often the owner has taken the log that there was.
    const taken = new Int32Array(shared, 16, 1);
    runs.taken = () => {
      Atomics.add(taken, 0, 1);
      Atomics.notify(taken, 0);
    };
    // A script that runs on without waiting takes no answer in, and they would pile up: some go, and the rest once it has
    // answered too, which it does between two of its turns.
    let room = ANSWERS_IN_A_TURN;
    let turn;
    let readLeft;
    const answering = async (size, answer) => {
      try {
        return await answer;
      } finally {
        while (room <= 0) {
          turn ??= readLeft.apply(undefined, [[]], { arguments: { copy: true } }).finally(() => {
            room = ANSWERS_IN_A_TURN;
            turn = undefined;
          });
          await turn;
        }
        room -= 1 + size / 2 ** 20;
        Atomics.add(answers, 1, BigInt(size));
        Atomics.add(answers, 0, 1n);
      }
    };
    await global.set('__answers', new ivm.ExternalCopy(shared).copyInto({ release: true }));
    await global.set('__hostModules', shapes.copyInto());
    await global.set(
      '__host',
      new ivm.Reference((size, name, path, args) =>
        answering(size, hostCall(runId, counter, async () => toIsolate(await callHost(host.modules, name, path, toHost(args))))),
      ),
    );
    await global.set('__httpModule', options.egress?.module);
    await global.set(
      '__http',
      new ivm.Reference((size, request) =>
        answering(size, hostCall(runId, counter, () => httpRequest(request, isInternalForScripts, timeout))),
      ),
    );
    await global.set(
      '__console',
      new ivm.Reference((level, args, wait) => parentPort.postMessage({ type: 'console', level, runId, data: args, wait })),
    );
    await global.set(
      '__sleep',
      new ivm.Reference((size, ms) =>
        answering(size, counted(counter, () => new Promise((resolve) => setTimeout(resolve, Math.min(ms, timeout))))),
      ),
    );
    readLeft = await vmContext.eval((options.libraries ?? NO_LIBRARIES) + scriptGlobals(options.memoryLimit ?? DEFAULT_MEMORY_MB), {
      timeout,
      reference: true,
    });
    await vmContext.eval(`__begin(async () => {\n${script}\n})`, { promise: true, timeout });
    // What it left in the names it was given, as the caller reads them back.
    return readLeft.apply(undefined, [Object.keys(context)], { arguments: { copy: true }, timeout });
  };
  try {
    host.beforeRun?.(data);
    // As text: where it is read, parsing it holds that thread for half as long as taking in a copy of the data would.
    message = { type: 'result', runId, text: await Promise.race([work(), unstoppable]) };
  } catch (error) {
    const timeoutReached = timedOut || isolateTimedOut(error, begun, timeout);
    message = {
      type: 'error',
      runId,
      // isolated-vm itself reads what a script throws: that is cut only here.
      message: timeoutReached ? `Script execution timed out after ${timeout}ms` : String(error?.message ?? error).slice(0, MOST_WORDS),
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
  runs.stop = undefined;
  if (closed) {
    return;
  }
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
    if (message?.type === 'taken') {
      runs.taken?.();
    } else if (message?.type === 'close') {
      // A script in hand is stopped: a thread that ends with an isolate at work can hang, or abort the process.
      runs.stop?.();
      // Nothing of isolated-vm is left in this thread's heap when it ends by
      // itself: a worker terminated with a handle of it still there, or an
      // isolate's thread still to wake it, aborted the whole process.
      host.release?.();
      shapes.release();
      parentPort.close();
      // A call that is open is given its time: the host may be half through what it does. Nothing else keeps the thread.
      const end = () => setTimeout(() => process.exit(), LAST_TURNS_MS).unref();
      calls.whenNone = end;
      if (calls.open === 0) {
        end();
      }
      setTimeout(() => process.exit(), message.grace ?? 0).unref();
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
  internals: { useInternalRanges, isInternalForScripts, httpRequest, runs, hostCall, checkModules, scriptGlobals },
};
