// SPDX-License-Identifier: Apache-2.0
import ivm from 'isolated-vm';
import { DEFAULT_EXPRESSION_MEMORY_MB, DEFAULT_EXPRESSION_TIMEOUT } from './defaults';
import { IsolateLibrary, librariesSource } from './libraries';
import { wholeTimeout } from './timeout';

// Plain JavaScript, as the worker's runtime that shares it is.
const { OUTGOING } = require('./outgoing.js') as { OUTGOING: string };

export interface SandboxOptions {
  /** Libraries an expression may reach through what `prelude` defines with `__library(name)`. */
  libraries?: readonly IsolateLibrary[];
  /** Source run in each expression's isolate before it: globals of the caller's choice. It has no time limit. */
  prelude?: string;
  memoryMb?: number;
  /** An expression's time limit, unless `evaluate` is given one. */
  timeout?: number;
}

export interface Sandbox {
  /**
   * Runs `expression` in an isolate of its own, with each of `context`'s entries copied in as a global, and returns a
   * copy of its value: the value of its last statement, as it is then. Throws what it throws, and when it runs past
   * its timeout or out of memory. What it leaves for later (a promise's `then`) does not run.
   *
   * A few built-ins of V8 cannot be interrupted, and hold the caller past the timeout: see the README's threat model.
   */
  evaluate(expression: string, context?: Record<string, unknown>, options?: { timeout?: number }): unknown;
}

/** What `RUNNER` is called in a stack, where its frames are left out. */
const RUNNER_FILE = '<isocage>';

/** What the runner hands out: a value, something thrown that is no object, or the words of an error. */
type Failure = [kind: 'error', type?: string, message?: string, stack?: string, name?: string];
type Outcome = [kind: 'value', value: [unknown]] | [kind: 'thrown', value: unknown] | Failure;

/**
 * Run first in a context, this gives the function that runs an expression there.
 *
 * isolated-vm reads what a run throws, and what a promise was refused with, once the run and its time limit are over,
 * and reading either can run code of the expression's. So nothing leaves by itself: the value is built again as data of
 * a bounded size (`outgoing.js`), and an error's words are read, within the run, and handed to the host, which disposes
 * of the isolate there and then. isolated-vm then has nothing left to read, and no job of the expression's is left to run.
 *
 * What is used after the expression is taken before it, as it may change any built-in. Options have no prototype:
 * isolated-vm would read what they lack from `Object.prototype`. It is strict code: an expression finds the function that
 * called it, and the arguments of that, in sloppy code, and `hand` is one.
 */
export const RUNNER = `
(function () {
  'use strict';
  const { plain, wordsOf } = ${OUTGOING};
  const { apply } = Reflect;
  const TooLarge = RangeError;
  const COPIED = { __proto__: null, arguments: { __proto__: null, copy: true } };
  const RESULT = { __proto__: null, reference: true };
  /** What was thrown: a primitive as it is, but a text only so long; of anything else, its words. */
  const outcomeOf = (error) => {
    if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
      const { type, message, stack, name } = wordsOf(error);
      return ['error', type, message, stack, name];
    }
    if (typeof error === 'symbol') return ['error'];
    return ['thrown', typeof error === 'string' ? wordsOf({ __proto__: null, message: error }).message : error];
  };
  return function runExpression(script, context, hand, most) {
    const { runSync } = script;
    const { applySync } = hand;
    let taken = 0;
    const take = (size) => {
      taken += size;
      if (taken > most) throw new TooLarge('The value of an expression is more than it has memory for');
    };
    const give = (outcome) => apply(applySync, hand, [undefined, outcome, COPIED]);
    try {
      // In an array: by itself isolated-vm takes some kinds of bytes another way, and does not know all of them.
      give(['value', [plain(apply(runSync, script, [context, RESULT]).deref(), take, true)]]);
    } catch (error) {
      give(outcomeOf(error));
    }
    // Until it is stopped: once this returned, the jobs the expression left would run.
    for (;;);
  };
})()`;

/** An error thrown in an isolate, made again here as isolated-vm makes it. */
function errorOf([, type, message, stack, name]: Failure, caller: object): Error {
  const Known = [Error, RangeError, ReferenceError, SyntaxError, TypeError].find((kind) => kind.name === type);
  if (!Known && message === undefined && stack === undefined) {
    return new Error('An object was thrown from supplied code within isolated-vm, but that object was not an instance of `Error`.');
  }
  const error = new (Known ?? Error)(message ?? '');
  const hidden = { enumerable: false, configurable: true, writable: true };
  if (!Known && name !== undefined) {
    Object.defineProperty(error, 'name', { ...hidden, value: name });
  }
  if (stack !== undefined) {
    const here: { stack?: string } = {};
    Error.captureStackTrace(here, caller as never);
    const runner = stack.indexOf(`\n    at runExpression (${RUNNER_FILE}`);
    const inside = runner < 0 ? stack : stack.slice(0, runner);
    Object.defineProperty(error, 'stack', {
      ...hidden,
      value: `${inside}\n    at (<isolated-vm boundary>)${here.stack?.slice(here.stack.indexOf('\n')) ?? ''}`,
    });
  }
  return error;
}

/** A script run first in each isolate: compiled once, as what V8 made of it is kept. */
function kept(source: () => string, filename?: string): (isolate: ivm.Isolate) => ivm.Script {
  let made: { source: string; cachedData?: ivm.ExternalCopy<ArrayBuffer> } | undefined;
  return (isolate) => {
    if (made) {
      return isolate.compileScriptSync(made.source, { filename, cachedData: made.cachedData });
    }
    const text = source();
    const script = isolate.compileScriptSync(text, { filename, produceCachedData: true });
    made = { source: text, cachedData: (script as ivm.Script & ivm.CachedDataResult).cachedData };
    return script;
  };
}

const runnerIn = kept(() => RUNNER, RUNNER_FILE);

/**
 * Where expressions run: for each, a new isolate with no Node, nothing of the process and a memory cap, disposed of
 * after it, so one leaves nothing behind for the next. The context is copied in as data; the result is copied out.
 */
export function createSandbox(options: SandboxOptions = {}): Sandbox {
  const memoryLimit = options.memoryMb ?? DEFAULT_EXPRESSION_MEMORY_MB;
  const defaultTimeout = options.timeout ?? DEFAULT_EXPRESSION_TIMEOUT;
  const preparationIn = kept(() => librariesSource(options.libraries) + (options.prelude ?? ''));

  function evaluate(expression: string, context: Record<string, unknown> = {}, { timeout = defaultTimeout }: { timeout?: number } = {}): unknown {
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new RangeError(`An expression's timeout must be a positive number of milliseconds, not ${String(timeout)}`);
    }
    if (typeof expression !== 'string') {
      throw new TypeError('An expression must be a string');
    }
    const isolate = new ivm.Isolate({ memoryLimit });
    let outcome: Outcome | undefined;
    try {
      const script = isolate.compileScriptSync(expression);
      const vmContext = isolate.createContextSync();
      const run = runnerIn(isolate).runSync(vmContext, { reference: true });
      for (const [name, value] of Object.entries(context)) {
        if (value !== undefined) {
          vmContext.global.setSync(name, new ivm.ExternalCopy(value).copyInto({ release: true }));
        }
      }
      preparationIn(isolate).runSync(vmContext);
      const hand = new ivm.Reference((...given: unknown[]) => {
        outcome = given as Outcome;
        isolate.dispose();
      });
      run.applySync(undefined, [script, vmContext, hand, memoryLimit * 2 ** 20], { timeout: wholeTimeout(timeout) });
    } catch (error) {
      // That the isolate was disposed of is how a run ends. Any other is of isolated-vm's own: the time or the memory was over.
      if (!outcome) {
        throw error;
      }
    } finally {
      if (!isolate.isDisposed) {
        isolate.dispose();
      }
    }
    // A run ends by what it hands out, or by an error above.
    const [kind, value] = outcome as unknown as Outcome;
    if (kind === 'value') {
      return (value as [unknown])[0];
    }
    if (kind === 'thrown') {
      throw value;
    }
    throw errorOf(outcome as unknown as Failure, evaluate);
  }

  return { evaluate };
}
