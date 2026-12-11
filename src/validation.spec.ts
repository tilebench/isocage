// SPDX-License-Identifier: Apache-2.0
import { createSandbox, IsolatePool, poolWorkerData } from './index';

// Plain JavaScript: the worker's runtime, and what it exports to test.
const runtime = require('./worker-runtime.js');

/** What isocage refuses when it is given options that cannot work, before a script is run. */
describe('isocage: options', () => {
  it.each([0, -1, 1.5, NaN, Infinity])('refuses a pool of size %p', (size) => {
    expect(() => new IsolatePool({ size })).toThrow(/size must be a whole number of at least 1/);
  });

  it.each([0, -5, NaN, Infinity, undefined])('refuses a script timeout of %p', async (timeout) => {
    const pool = new IsolatePool({ size: 1 });
    await expect(pool.run('', {}, { timeout: timeout as number })).rejects.toThrow(/timeout must be a positive number/);
    await pool.close();
  });

  it.each([0, -5, NaN, Infinity])('refuses an expression timeout of %p', (timeout) => {
    expect(() => createSandbox().evaluate('1', {}, { timeout })).toThrow(/timeout must be a positive number/);
  });

  it('takes egress.allow only as an array', () => {
    expect(() => poolWorkerData({ egress: { allow: '127.0.0.1' as unknown as string[] } })).toThrow(/must be an array/);
  });

  it('takes egress.allowRanges only as an array of ranges', () => {
    expect(() => poolWorkerData({ egress: { allowRanges: '10.0.0.0/8' as unknown as [] } })).toThrow(/allowRanges must be an array/);
    expect(() => new IsolatePool({ egress: { allowRanges: {} as unknown as [] } })).toThrow(/allowRanges must be an array/);
    expect(() => poolWorkerData({ egress: { allowRanges: [['10.0.0.0', 8, 'ipv4'], ['::1', 128, 'ipv6']] } })).not.toThrow();
    expect(() => poolWorkerData({ egress: { allowRanges: [] } })).not.toThrow();
  });

  it.each([
    ['a string', '10.0.0.0/8'],
    ['a pair', ['10.0.0.0', 8]],
    ['an address that is not one', ['not an address', 8, 'ipv4']],
    ['a prefix that is too long', ['10.0.0.0', 33, 'ipv4']],
    ['a prefix that is not a number', ['10.0.0.0', '8', 'ipv4']],
    ['an unknown family', ['10.0.0.0', 8, 'ipv5']],
    ['an address of the other family', ['10.0.0.0', 8, 'ipv6']],
    ['a missing family', ['::1', 128]],
  ])('refuses an allowed range that is %s', (_what, range) => {
    const egress = { allowRanges: [range as never] };
    expect(() => poolWorkerData({ egress })).toThrow(/is not an \[address, prefix, family\] range/);
    expect(() => new IsolatePool({ egress })).toThrow(/is not an \[address, prefix, family\] range/);
  });

  it.each([
    ['a function', () => undefined],
    ['a string', 'observer'],
    ['null', null],
    ['an array', []],
  ])('refuses an observer that is %s', (_what, observer) => {
    expect(() => new IsolatePool({ observer: observer as never })).toThrow(/observer must be an object/);
  });

  it.each(['retired', 'waited', 'state'])('refuses an observer whose %s is not a function', (member) => {
    expect(() => new IsolatePool({ observer: { [member]: 'count' } as never })).toThrow(new RegExp(`${member} must be a function`));
  });

  it('takes an observer with any of its members, or none', () => {
    expect(() => new IsolatePool({ observer: {} })).not.toThrow();
    expect(() => new IsolatePool({ observer: { retired: () => undefined } })).not.toThrow();
    expect(() => new IsolatePool({ observer: undefined })).not.toThrow();
  });

  it('refuses two libraries of one name', () => {
    const library = { name: 'twin', factory: 'function (module) { module.exports = 1; }' };
    expect(() => poolWorkerData({ libraries: [library, library] })).toThrow(/Two libraries are named twin/);
  });
});

/** What a host module is checked for, once, as the worker starts. */
describe('isocage: host modules', () => {
  const { checkModules } = runtime.internals;
  const target = { a: () => 1, b: { c: () => 2 } };

  it('accepts functions the target has, at any depth', () => {
    expect(() => checkModules({ host: { target, functions: ['a', 'b.c'] } }, {})).not.toThrow();
  });

  it('refuses a module without a functions array', () => {
    expect(() => checkModules({ host: { target } }, {})).toThrow(/needs a functions array/);
  });

  it('refuses a function the target lacks', () => {
    expect(() => checkModules({ host: { target, functions: ['missing'] } }, {})).toThrow(/no function of/);
    expect(() => checkModules({ host: { target, functions: ['b.missing'] } }, {})).toThrow(/no function of/);
  });

  it('refuses a path that a longer one shadows, in either order', () => {
    const nested = { a: Object.assign(() => 1, { b: () => 2 }) };
    expect(() => checkModules({ host: { target: nested, functions: ['a', 'a.b'] } }, {})).toThrow(/as a function and as a parent/);
    expect(() => checkModules({ host: { target: nested, functions: ['a.b', 'a'] } }, {})).toThrow(/as a function and as a parent/);
  });

  it('refuses a module named as a library or as the HTTP client', () => {
    expect(() => checkModules({ lib: { target, functions: ['a'] } }, { libraryNames: ['lib'] })).toThrow(/name of a library/);
    expect(() => checkModules({ axios: { target, functions: ['a'] } }, { egress: { module: 'axios' } })).toThrow(/name of a library or of the HTTP client/);
  });

  it('checks that axios resolves when egress is on', () => {
    expect(() => checkModules({}, { egress: { module: 'axios' } })).not.toThrow();
  });
});

describe('isocage: a worker with no options', () => {
  it('says Cannot find module for an unknown name', async () => {
    const pool = new IsolatePool({ size: 1 });
    const { out } = (await pool.run(`try { require('nothing') } catch (e) { out = e.message }`, { out: '' }, { timeout: 10000 })) as { out: string };
    expect(out).toBe('Cannot find module nothing');
    await pool.close();
  });
});
