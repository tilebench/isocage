// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { join } from 'path';

/**
 * A library code inside an isolate may use. There is no Node there, so a library is evaluated from its source:
 * `factory` is a JavaScript function expression, called once, on first use, as `factory.call(exports, module,
 * exports)`, which sets `module.exports`. Declare only the parameters the library's file should see: a UMD build
 * that finds `exports` takes another path than one that does not.
 */
export interface IsolateLibrary {
  /** What `require(name)` takes in a script, and `__library(name)` everywhere. */
  name: string;
  factory: string;
}

/** A CommonJS file that sets `module.exports` or `exports` itself, such as lodash's single-file build. */
export function fileLibrary(name: string, path: string): IsolateLibrary {
  return { name, factory: `function (module, exports) {\n${readFileSync(path, 'utf8')}\n}` };
}

/**
 * A CommonJS package of many files, every `.js` under `root`, loaded through a small `require` of its own from
 * `entry`. A bare name it requires (`date-fns/addDays`) is another library, whole, by the name before the first `/`.
 */
export function commonJsLibrary(name: string, root: string, entry = 'index.js'): IsolateLibrary {
  const files = listJs(root).map(
    (file) => `${JSON.stringify(moduleKey(root, file))}: function (exports, require, module) {\n${readFileSync(file, 'utf8')}\n}`,
  );
  return { name, factory: `function (module) {\n  module.exports = commonJs({ ${files.join(',\n')} }, ${JSON.stringify(entry)});\n}` };
}

/** A file's key in a package: its path under `root`, always with `/`, which is what the isolate's `require` splits on. */
export function moduleKey(root: string, file: string, api: Pick<typeof path, 'relative' | 'sep'> = path): string {
  return api.relative(root, file).split(api.sep).join('/');
}

const built = new WeakMap<readonly IsolateLibrary[], string>();
const NONE: readonly IsolateLibrary[] = [];

/**
 * Source that, run in a context, defines `__library(name)`, which loads one of `libraries` on first use: code that
 * touches none of them compiles none of them. Built once per list.
 */
export function librariesSource(libraries: readonly IsolateLibrary[] = NONE): string {
  let source = built.get(libraries);
  if (source === undefined) {
    source = build(libraries);
    built.set(libraries, source);
  }
  return source;
}

function build(libraries: readonly IsolateLibrary[]): string {
  const factories = libraries.map(({ name, factory }) => `${JSON.stringify(name)}: ${factory}`);
  return `(function () {
  const loaded = {};
  const factories = {
${factories.join(',\n')}
  };
  function commonJs(files, entry) {
    const cache = {};
    function normalize(path) {
      const parts = [];
      for (const part of path.split('/')) {
        if (part === '..') parts.pop();
        else if (part !== '.' && part !== '') parts.push(part);
      }
      return parts.join('/');
    }
    function load(path) {
      if (cache[path]) return cache[path].exports;
      if (!files[path]) throw new Error('Cannot find module ' + path);
      const module = { exports: {} };
      cache[path] = module;
      const base = path.split('/').slice(0, -1).join('/');
      files[path].call(module.exports, module.exports, function (request) {
        // A package is another library, whole: one may reach into another by
        // name and by subpaths, each of which exports the function of its name.
        if (!request.startsWith('.')) return __library(request.split('/')[0]);
        return load(normalize(base + '/' + request));
      }, module);
      return module.exports;
    }
    return load(entry);
  }
  globalThis.__library = function (name) {
    if (!(name in factories)) throw new Error('Cannot find module ' + name);
    if (!(name in loaded)) {
      const module = { exports: {} };
      factories[name].call(module.exports, module, module.exports);
      loaded[name] = module.exports;
    }
    return loaded[name];
  };
})();`;
}

function listJs(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return listJs(path);
    return entry.name.endsWith('.js') ? [path] : [];
  });
}
