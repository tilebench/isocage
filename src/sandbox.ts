// SPDX-License-Identifier: Apache-2.0
import ivm from 'isolated-vm';
import { DEFAULT_EXPRESSION_MEMORY_MB, DEFAULT_EXPRESSION_TIMEOUT } from './defaults';
import { IsolateLibrary, librariesSource } from './libraries';

export interface SandboxOptions {
  /** Libraries an expression may reach through what `prelude` defines with `__library(name)`. */
  libraries?: readonly IsolateLibrary[];
  /**
   * Source run in each expression's context before it: globals of the caller's choice. Define functions with a
   * declaration (`function now() { ... }`), not as `globalThis.now = () => ...`: an arrow assigned to the global
   * kept each context alive, and after some 400 expressions the isolate ran out of memory and was disposed, failing
   * the one running then.
   */
  prelude?: string;
  memoryMb?: number;
  /** An expression's time limit, unless `evaluate` is given one. */
  timeout?: number;
}

export interface Sandbox {
  /**
   * Runs `expression` in a fresh context of the sandbox's isolate, with each of `context`'s entries copied in as a
   * global, and returns a copy of its value: the value of its last statement. Throws what it throws, and when it
   * runs past its timeout or out of memory.
   */
  evaluate(expression: string, context?: Record<string, unknown>, options?: { timeout?: number }): unknown;
}

/**
 * Where expressions run: an isolate with no Node, nothing of the process and a memory cap, made on the first
 * expression, and a fresh context for each, so one leaves nothing behind for the next. The context is copied in as
 * data; the result is copied out. An isolate that ran out of memory is disposed: the next expression gets another.
 */
export function createSandbox(options: SandboxOptions = {}): Sandbox {
  const memoryLimit = options.memoryMb ?? DEFAULT_EXPRESSION_MEMORY_MB;
  const defaultTimeout = options.timeout ?? DEFAULT_EXPRESSION_TIMEOUT;
  let state: { isolate: ivm.Isolate; prelude: ivm.Script } | undefined;

  function ready(): { isolate: ivm.Isolate; prelude: ivm.Script } {
    if (!state || state.isolate.isDisposed) {
      const isolate = new ivm.Isolate({ memoryLimit });
      state = { isolate, prelude: isolate.compileScriptSync(librariesSource(options.libraries) + (options.prelude ?? '')) };
    }
    return state;
  }

  return {
    evaluate(expression, context = {}, { timeout = defaultTimeout } = {}) {
      if (!Number.isFinite(timeout) || timeout <= 0) {
        throw new RangeError(`An expression's timeout must be a positive number of milliseconds, not ${String(timeout)}`);
      }
      const sandbox = ready();
      const vmContext = sandbox.isolate.createContextSync();
      try {
        for (const [name, value] of Object.entries(context)) {
          if (value !== undefined) {
            vmContext.global.setSync(name, new ivm.ExternalCopy(value).copyInto({ release: true }));
          }
        }
        sandbox.prelude.runSync(vmContext);
        return vmContext.evalSync(expression, { timeout, copy: true });
      } finally {
        vmContext.release();
      }
    },
  };
}
