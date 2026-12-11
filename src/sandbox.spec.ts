// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { commonJsLibrary, createSandbox, fileLibrary, IsolateLibrary } from './index';

/** isocage's expression sandbox: an isolate with no Node and a fresh context per expression. */
describe('isocage: createSandbox', () => {
  let dir: string;
  let libraries: IsolateLibrary[];

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'isocage-'));
    writeFileSync(join(dir, 'single.js'), 'module.exports = { shout: (text) => text.toUpperCase() + "!" };');
    mkdirSync(join(dir, 'tree', 'lib'), { recursive: true });
    writeFileSync(join(dir, 'tree', 'index.js'), 'const twice = require("./lib/twice.js"); module.exports = { quad: (x) => twice(twice(x)), shout: require("single/x").shout };');
    writeFileSync(join(dir, 'tree', 'lib', 'twice.js'), 'module.exports = (x) => x * 2;');
    libraries = [
      { name: 'inline', factory: 'function (module) { module.exports = { loaded: Date.now() }; }' },
      fileLibrary('single', join(dir, 'single.js')),
      commonJsLibrary('tree', join(dir, 'tree')),
    ];
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reads its context, and its last statement is its value', () => {
    const sandbox = createSandbox();
    expect(sandbox.evaluate('user.name + " " + user.groups.length', { user: { name: 'Ada', groups: [1, 2] } })).toBe('Ada 2');
    expect(sandbox.evaluate('if (count > 1) { "many" } else { "one" }', { count: 2 })).toBe('many');
    expect(sandbox.evaluate('typeof missing', { missing: undefined })).toBe('undefined');
  });

  it('reaches nothing of the process', () => {
    const sandbox = createSandbox();
    expect(sandbox.evaluate('[typeof require, typeof process, typeof module, typeof Buffer, typeof setTimeout].join()')).toBe(
      'undefined,undefined,undefined,undefined,undefined',
    );
    expect(sandbox.evaluate('this.constructor.constructor("return typeof process")()')).toBe('undefined');
    expect(sandbox.evaluate('Function("return typeof globalThis.process")()')).toBe('undefined');
    expect(sandbox.evaluate('eval("typeof process")')).toBe('undefined');
  });

  it('works on a copy, and leaves nothing for the next', () => {
    const sandbox = createSandbox({ libraries, prelude: 'function lib(name) { return __library(name); }' });
    const user = { name: 'Ada' };
    sandbox.evaluate('user.name = "Eve"; globalThis.left = 1; lib("single").left = 1; Object.prototype.polluted = 1', { user });
    expect(user.name).toBe('Ada');
    expect(sandbox.evaluate('[typeof left, typeof lib("single").left, typeof ({}).polluted].join()')).toBe('undefined,undefined,undefined');
    // The context is data: a function in it is refused, not handed in.
    expect(() => sandbox.evaluate('1', { given: { fn: () => 1 } })).toThrow();
  });

  it('loads its libraries, by their names, on first use only', () => {
    const sandbox = createSandbox({ libraries, prelude: 'function lib(name) { return __library(name); }\nfunction now() { return new Date(); }' });
    expect(sandbox.evaluate('lib("single").shout("hi")')).toBe('HI!');
    expect(sandbox.evaluate('lib("tree").quad(3) + " " + lib("tree").shout("a")')).toBe('12 A!');
    expect(Object.prototype.toString.call(sandbox.evaluate('now()'))).toBe('[object Date]');
    expect(() => sandbox.evaluate('lib("fs")')).toThrow('Cannot find module fs');
    expect(sandbox.evaluate('typeof lib("inline").loaded')).toBe('number');
  });

  it('stops an expression at its timeout, the one it is given or the sandbox\'s, and the next one runs', () => {
    const sandbox = createSandbox({ timeout: 3000 });
    let started = Date.now();
    expect(() => sandbox.evaluate('while (true) {}', {}, { timeout: 50 })).toThrow(/timed out/);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(sandbox.evaluate('1 + 1')).toBe(2);

    const short = createSandbox({ timeout: 50 });
    started = Date.now();
    expect(() => short.evaluate('while (true) {}')).toThrow(/timed out/);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('stops one that takes more memory than its cap, and the next runs in a new isolate', () => {
    // Some 24 MB: within isocage's default of 64 and isolated-vm's own of 128, past a cap of 16.
    const big = 'new Array(3000000).fill(1.5).length';
    expect(createSandbox().evaluate(big, {}, { timeout: 10000 })).toBe(3000000);
    const sandbox = createSandbox({ memoryMb: 16 });
    expect(() => sandbox.evaluate(big, {}, { timeout: 10000 })).toThrow(/memory limit/);
    expect(sandbox.evaluate('"ok"')).toBe('ok');
  });

  it('runs many in a row in one isolate, whose memory they do not use up', () => {
    const sandbox = createSandbox({ memoryMb: 16, prelude: 'function now() { return new Date(); }' });
    for (let i = 0; i < 1000; i++) {
      expect(sandbox.evaluate('value + 1 + (now() ? 0 : 1)', { value: i })).toBe(i + 1);
    }
  });
});
