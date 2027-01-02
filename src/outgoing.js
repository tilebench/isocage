// SPDX-License-Identifier: Apache-2.0
/**
 * The one way out of an isolate: source of a function that is run first in a context and gives what a script's data is
 * taken out with. A script chooses the shape of what it hands over, and whoever takes it in builds that shape again, with
 * no time limit. So nothing goes as it is: it is built again in the script's own time as fresh data that no code of the
 * script's is part of, and counted as it is built. What goes out costs about its size to take in, and is no more than
 * the script's memory.
 *
 * What is used is taken before the script runs, as it may change any built-in. So no function in here uses syntax that
 * looks one up as it runs (a spread, an array taken apart, `for of`, a regular expression, `instanceof`, a template), nor
 * calls a method by its name: `inside.spec.ts` reads the source for it. What is built has no prototype until it
 * is copied, so that nothing is set on, or read from, one the script changed. Numbers of the script's are checked.
 *
 * isolated-vm never gets a value of the script's, not even to refuse it: one of a kind it does not know ends the process.
 * What goes out is of the kinds named here, and a kind that is not named is refused.
 *
 * `plain(value, take, kinds)`:
 * - `take(size)` counts, and throws when it is too much;
 * - with `kinds`, the built-in kinds that have a place below stay what they are, and an object met twice is one object;
 *   without, all but dates and bytes are plain objects of their own entries, built each time they are met, as the host's
 *   side builds them.
 *
 * `wordsOf(error)`: the texts of an error, each cut at a length.
 *
 * `sizeOfJson(text, most)`: about what parsing it takes, counted only when it could be more than `most`.
 */
const OUTGOING = `
(function () {
  'use strict';
  const { apply, ownKeys } = Reflect;
  const { getOwnPropertyDescriptor: describe, getPrototypeOf, keys, prototype: plainObject, setPrototypeOf } = Object;
  const { isArray } = Array;
  const [List, Text, Unfit, When] = [Array, String, TypeError, Date];
  const getter = (prototype, name) => describe(prototype, name).get;
  const { toString: tagOf } = plainObject;
  const { getTime } = Date.prototype;
  const { toString: bigIntText } = BigInt.prototype;
  const { endsWith, indexOf, slice } = String.prototype;
  const { toString: sourceText } = Function.prototype;
  const { forEach: eachOfMap, set: putInMap } = Map.prototype;
  const { forEach: eachOfSet, add: putInSet } = Set.prototype;
  const [Table, Group] = [Map, Set];
  const [sizeOfMap, sizeOfSet] = [getter(Table.prototype, 'size'), getter(Group.prototype, 'size')];
  const { get: met, set: meet } = WeakMap.prototype;
  const Met = WeakMap;
  const Bytes = Uint8Array;
  const typed = getPrototypeOf(Bytes.prototype);
  const kindOfBytes = getter(typed, Symbol.toStringTag);
  const byteLength = getter(typed, 'byteLength');
  const bufferOf = getter(typed, 'buffer');
  const lengthOf = getter(typed, 'length');
  // By name, and no others: one that V8 is given later may be one that isolated-vm does not know, which ends the process.
  const Arrays = {
    __proto__: null, Uint8Array, Uint8ClampedArray, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array,
    Float16Array: globalThis.Float16Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array,
  };
  const View = DataView;
  const [viewBuffer, viewOffset, viewLength] = ['buffer', 'byteOffset', 'byteLength'].map((name) => getter(View.prototype, name));
  const bufferLength = getter(ArrayBuffer.prototype, 'byteLength');
  const isDetached = getter(ArrayBuffer.prototype, 'detached');
  const Pattern = RegExp;
  const sourceOf = getter(Pattern.prototype, 'source');
  // One by one, for the getter of them all looks these up.
  const flags = [];
  for (const [letter, name] of Object.entries({
    d: 'hasIndices', g: 'global', i: 'ignoreCase', m: 'multiline', s: 'dotAll', u: 'unicode', v: 'unicodeSets', y: 'sticky',
  })) {
    flags.push({ __proto__: null, letter, isSet: getter(Pattern.prototype, name) });
  }
  const Failures = { __proto__: null, Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError };
  const define = Object.defineProperty;
  const Boxed = Object;
  const ERROR = '[object Error]';
  const isError = Error.isError ?? (() => true);
  const { has: isListed } = WeakSet.prototype;
  // By what a kind says it is, what only one of that kind has.
  const Brands = {
    __proto__: null,
    '[object Map]': sizeOfMap,
    '[object Set]': sizeOfSet,
    '[object RegExp]': sourceOf,
    '[object ArrayBuffer]': bufferLength,
    '[object DataView]': viewBuffer,
    '[object String]': Text.prototype.valueOf,
    '[object Number]': Number.prototype.valueOf,
    '[object Boolean]': Boolean.prototype.valueOf,
    '[object BigInt]': BigInt.prototype.valueOf,
  };

  /** What \`method\` gives of \`value\`, or nothing when it is not of the kind the method is for. */
  const ask = (method, value) => {
    try {
      return { __proto__: null, value: apply(method, value, []) };
    } catch {
      return undefined;
    }
  };
  const kindsKnown = [ERROR];
  for (const tag of keys(Brands)) kindsKnown.push(tag);
  /** What only one of the kind \`tag\` has, or nothing when \`value\` is none. */
  const brandOf = (tag, value) => {
    if (tag === ERROR) return isError(value) ? { __proto__: null, value: undefined } : undefined;
    return Brands[tag] && ask(Brands[tag], value);
  };
  /** The text of what \`read\` gives, cut at \`most\`, or nothing. Of a text far longer even a part takes the memory of the whole. */
  const words = (read, most) => {
    try {
      const value = read();
      if (value === undefined) return undefined;
      if (typeof value === 'symbol') return undefined;
      const text = Text(value);
      if (text.length <= most) return text;
      return text.length <= 2 ** 20 ? apply(slice, text, [0, most]) + '...' : '(a text of ' + text.length + ' characters)';
    } catch {
      return undefined;
    }
  };
  const NAME = 200;
  const WORDS = 2 ** 16;
  const wordsOf = (error) => ({
    __proto__: null,
    type: words(() => error.constructor.name, NAME),
    message: words(() => error.message, WORDS),
    stack: words(() => error.stack, WORDS),
    name: words(() => error.name, NAME),
  });
  const unfit = (name) => {
    throw new Unfit(name + ' could not be cloned.');
  };
  const unfitObject = (value) => unfit('#<' + (words(() => value.constructor.name, NAME) || 'Object') + '>');

  // An object is taken as one of the script's own, by its entries, when each prototype it has is one a script made: no
  // constructor of it is native code, or, where it has none, no function. All else that is not among the kinds below is
  // refused, known or not.
  const isNative = (made) => {
    if (typeof made !== 'function') return false;
    const source = apply(sourceText, made, []);
    return source.length < 200 && apply(endsWith, source, ['[native code] }']);
  };
  // Those that have a name are known by themselves, whatever the script makes of them.
  const natives = new WeakSet([getPrototypeOf(getPrototypeOf(async function* () {}.prototype))]);
  for (const held of [globalThis, Intl, WebAssembly]) {
    for (const name of Object.getOwnPropertyNames(held)) {
      const made = describe(held, name).value;
      if (typeof made === 'function' && made.prototype && made.prototype !== plainObject && isNative(made)) natives.add(made.prototype);
    }
  }
  /** A property of \`held\` itself: what it lacks is read from no prototype. */
  const ownOf = (held, name) => {
    const found = describe(held, name);
    return found && setPrototypeOf(found, null);
  };
  const isOfScript = (value) => {
    for (let at = getPrototypeOf(value); at !== null && at !== plainObject; at = getPrototypeOf(at)) {
      if (apply(isListed, natives, [at])) return false;
      const maker = ownOf(at, 'constructor');
      if (maker) {
        if (maker.get || isNative(maker.value)) return false;
        continue;
      }
      const names = ownKeys(at);
      for (let i = 0; i < names.length; i++) {
        if (isNative(ownOf(at, names[i])?.value)) return false;
      }
    }
    return true;
  };

  const isIndex = (name) => {
    for (let i = 0; i < name.length; i++) {
      if (name[i] < '0' || name[i] > '9') return false;
    }
    return name !== '';
  };

  const plain = (given, take, kinds) => {
    const known = kinds ? new Met() : undefined;
    const keep = (value, built) => {
      if (known) apply(meet, known, [value, built]);
      return built;
    };
    const text = (value) => {
      take(value.length);
      return value;
    };
    const entriesInto = (built, value, names, from) => {
      for (let i = from; i < names.length; i++) {
        take(8 + names[i].length);
        built[names[i]] = copy(value[names[i]]);
      }
      return built;
    };
    const attached = (buffer) => (ask(isDetached, buffer)?.value ? unfit('An ArrayBuffer is detached and') : buffer);
    const ofBytes = (value, Kind) => {
      take(apply(byteLength, value, []));
      // A new one: of a part of a buffer, the whole would go.
      return keep(value, new Kind(value));
    };
    // The hash of a number is no secret: keys can be chosen that are all compared with each other as it is built again.
    const keyOf = (key, numbers) => {
      if (typeof key === 'number' || typeof key === 'bigint') take(numbers.met++);
      take(32);
      return copy(key);
    };
    /** One of the kinds that stay what they are; \`has\` is what its brand gave. */
    const ofKind = (value, tag, has) => {
      if (tag === '[object Map]') {
        const built = new Table();
        const numbers = { met: 0 };
        keep(value, built);
        const put = (item, key) => void apply(putInMap, built, [keyOf(key, numbers), copy(item)]);
        apply(eachOfMap, value, [put]);
        return built;
      }
      if (tag === '[object Set]') {
        const built = new Group();
        const numbers = { met: 0 };
        keep(value, built);
        const put = (item) => void apply(putInSet, built, [keyOf(item, numbers)]);
        apply(eachOfSet, value, [put]);
        return built;
      }
      if (tag === '[object RegExp]') {
        let set = '';
        for (let i = 0; i < flags.length; i++) {
          if (apply(flags[i].isSet, value, [])) set += flags[i].letter;
        }
        return keep(value, new Pattern(text(has), set));
      }
      if (tag === '[object ArrayBuffer]') return keep(value, apply(bufferOf, ofBytes(new Bytes(value), Bytes), []));
      if (tag === '[object DataView]') {
        const part = new Bytes(has, apply(viewOffset, value, []), apply(viewLength, value, []));
        return keep(value, new View(apply(bufferOf, ofBytes(part, Bytes), [])));
      }
      if (tag === ERROR) {
        const { message, stack, name } = wordsOf(value);
        const type = Failures[name] ? name : 'Error';
        const built = new Failures[type](text(message ?? ''));
        // Its own, for copying it reads its name.
        define(built, 'name', { __proto__: null, value: type });
        define(built, 'stack', { __proto__: null, value: stack === undefined ? undefined : text(stack), writable: true, configurable: true });
        return keep(value, built);
      }
      return keep(value, Boxed(copy(has)));
    };
    const copy = (value) => {
      if (typeof value === 'string') return text(value);
      if (typeof value === 'bigint') {
        take(value < 2n ** 64n && value > -(2n ** 64n) ? 8 : apply(bigIntText, value, [16]).length);
        return value;
      }
      if (typeof value === 'function' || typeof value === 'symbol') unfit(words(() => Text(value), NAME));
      if (typeof value === 'number' || typeof value === 'boolean' || value === undefined || value === null) return value;
      if (typeof value !== 'object') unfit('What is no kind of value known here');
      if (known) {
        const before = apply(met, known, [value]);
        if (before) return before;
      }
      // About what an object takes that is built again, and below what each place in it does.
      take(64);
      if (isArray(value)) {
        const length = value.length;
        // A proxy of an array says what it likes.
        if (typeof length !== 'number' || !(length >= 0 && length < 2 ** 32) || length % 1 !== 0) unfitObject(value);
        take(8 * length);
        const built = keep(value, setPrototypeOf(new List(length), null));
        let places = 0;
        for (let i = 0; i < length; i++) {
          if (i in value) {
            built[i] = copy(value[i]);
            places++;
          }
        }
        if (kinds) {
          // Entries by name, as those of a match, and no place beyond the length that was counted.
          const names = keys(value);
          for (let i = places; i < names.length; i++) {
            if (isIndex(names[i])) unfitObject(value);
          }
          entriesInto(built, value, names, places);
        }
        return built;
      }
      const bytesKind = apply(kindOfBytes, value, []);
      if (bytesKind !== undefined) {
        const Kind = Arrays[bytesKind];
        if (!Kind) unfitObject(value);
        attached(apply(bufferOf, value, []));
        // One past the end of its buffer says that it is empty, and cannot be copied.
        if (apply(lengthOf, value, []) === 0 && !ask(() => new Kind(value), undefined)) unfitObject(value);
        if (kinds || bytesKind === 'Uint8Array') return ofBytes(value, Kind);
        // To the host another kind of bytes is an object of its numbers.
        return entriesInto(setPrototypeOf({}, null), value, keys(value), 0);
      }
      const prototype = getPrototypeOf(value);
      if (prototype !== plainObject && prototype !== null) {
        const date = ask(getTime, value);
        if (date) return keep(value, new When(date.value));
        // What the value says it is, and whether it is. One that says nothing of use is asked for each kind.
        let tag = apply(tagOf, value, []);
        let has = brandOf(tag, value);
        const isMade = !has && isOfScript(value);
        for (let i = 0; i < kindsKnown.length && !has && !isMade; i++) {
          tag = kindsKnown[i];
          has = brandOf(tag, value);
        }
        if (has && (tag === '[object ArrayBuffer]' || tag === '[object DataView]')) attached(tag === '[object DataView]' ? has.value : value);
        if (has && kinds) return ofKind(value, tag, has.value);
        if (!has && !isMade) unfitObject(value);
      }
      return entriesInto(keep(value, setPrototypeOf({}, null)), value, keys(value), 0);
    };
    return copy(given);
  };

  const sizeOfJson = (json, most) => {
    const length = json.length;
    if (length * 25 <= most) return length;
    let size = length;
    for (let i = 0; i < length && size <= most; i++) {
      const at = json[i];
      if (at === '"') {
        for (;;) {
          i = apply(indexOf, json, ['"', i + 1]);
          let slashes = 0;
          while (json[i - 1 - slashes] === '\\\\') slashes++;
          if (slashes % 2 === 0) break;
        }
      } else if (at === ',') size += 8;
      else if (at === '{' || at === '[') size += 24;
    }
    return size;
  };

  return { __proto__: null, plain, sizeOfJson, wordsOf };
})()`;

module.exports = { OUTGOING };
