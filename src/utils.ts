// src/utils.ts
import { StdError } from './StdError';
import {
    isArray,
    isErrorInstance,
    isErrorLike,
    isObject,
    isString,
    isErrorShaped,
    isInstanceOf,
    isPrimitive,
    isSymbol,
    ownKeysOrEmpty,
    Primitive,
} from './types';
import { LEGACY_LEAK_KEYS, MAX_REPEATED_REFERENCES } from './constants';

/**
 * Standard Error property keys that should be excluded when extracting custom properties
 */
export const STANDARD_ERROR_KEYS = new Set<string>(['name', 'message', 'stack', 'cause', 'errors']);

/**
 * Critical security keys that must ALWAYS be excluded to prevent security issues.
 */
export const CRITICAL_SECURITY_KEYS = new Set<string>(['prototype', '__proto__', 'constructor']);

export const STANDARD_OBJECT_KEYS = new Set<string>(['toJSON', ...Object.getOwnPropertyNames(Object.prototype)]);

export const DEFAULT_EXCLUDE_KEYS = new Set<string>([...STANDARD_ERROR_KEYS, ...CRITICAL_SECURITY_KEYS, ...STANDARD_OBJECT_KEYS]);

export const UNREADABLE = '[Unreadable value]';

/** Stop before requesting an item beyond the limit, even for a custom iterator. */
export function takeItems<T>(items: Iterable<T>, limit: number): T[] {
    const result: T[] = [];
    for (const item of items) {
        result.push(item);
        if (result.length >= limit) break;
    }
    return result;
}

/** Copy a bounded prefix, preserving holes and isolating throwing index getters. */
export function arrayPrefix(array: unknown[], limit: number): unknown[] {
    const length = Math.min(array.length, limit);
    const result = new Array<unknown>(length);
    for (let i = 0; i < length; i++) {
        try {
            if (i in array) result[i] = array[i];
        } catch {
            result[i] = UNREADABLE;
        }
    }
    return result;
}

export interface CopyPropertiesOptions {
    excludeKeys?: Set<string>;
    skipFunctions?: boolean;
    convertSymbolKeys?: boolean;
    normalizeValue?: (value: unknown) => unknown;
    maxProperties?: number;
    maxArrayLength?: number;
    errorsCut?: string;
}

/**
 * Reads a property without letting a throwing getter or a revoked Proxy escape.
 */
export function safeGet(source: unknown, key: string | symbol): unknown {
    try {
        return (source as Record<string | symbol, unknown>)[key];
    } catch {
        return undefined;
    }
}

// Output objects only gain keys during a walk. Resume at the last candidate for each base key.
const suffixes = new WeakMap<object, Map<string, number>>();

export function freeKey(target: object, key: string): string {
    if (!Object.hasOwn(target, key)) return key;
    let cursors = suffixes.get(target);
    if (!cursors) {
        cursors = new Map();
        suffixes.set(target, cursors);
    }
    let n = cursors.get(key) ?? 2;
    while (Object.hasOwn(target, `${key}_${n}`)) n++;
    cursors.set(key, n);
    return `${key}_${n}`;
}

/**
 * Writes a library marker (e.g. `_truncated`) without overwriting user data.
 * If the key is already taken, the first free `${key}_N` (N >= 2) is used instead.
 */
export function addMarker(target: Record<string | symbol, unknown>, key: string, message: string): void {
    target[freeKey(target, key)] = message;
}

/** Keep generated diagnostics within the next walk's marker allowance. */
export function writeMarkers(target: Record<string | symbol, unknown>, markers: [string, string][], keys: (string | symbol)[], limit: number): void {
    if (!markers.length) return;
    const carried = keys.filter(key => isMarkerKey(key) && Object.hasOwn(target, key));
    const room = limit - carried.length;
    if (room === 0) {
        // A user field can share the prefix. Only append to a recognizable diagnostic,
        // including one carried through a JSON round trip.
        const last = carried.findLast(key => {
            const text = target[key];
            return isString(text) && (text.includes(' exceeds limit (') || text.includes('Aggregate entry budget exhausted'));
        });
        if (last !== undefined) {
            target[last] = [target[last], ...markers.map(markerText)].join(' | ');
            return;
        }
    }
    if (markers.length > Math.max(1, room)) {
        const overflow = markers.splice(Math.max(0, room - 1));
        const summary = overflow.map(markerText).join(' | ');
        markers.push(['_truncated', summary]);
    }
    for (const [key, message] of markers) addMarker(target, key, message);
}

const markerText = ([key, message]: [string, string]): string => (key === '_truncated' ? message : `${key}: ${message}`);

/** Keys written by addMarker (`_truncated`, `_truncated_2`, `_truncated_items`, ...). */
export const isMarkerKey = (key: string | symbol): boolean => typeof key === 'string' && (key === '_truncated' || key.startsWith('_truncated_'));

/**
 * Applies a maxProperties limit to a key list.
 *
 * Truncation markers left by an earlier pass are carried through and do not count towards the limit,
 * so re-normalizing or serializing an already truncated error does not truncate (or re-mark) it again.
 * Returns the keys to process and, when keys were dropped, the `_truncated` message to add.
 */
export function boundKeys<K extends string | symbol>(keys: K[], limit: number): { keys: K[]; truncated?: string } {
    const data = keys.filter(k => !isMarkerKey(k));
    const markers = keys.length - data.length;
    // Markers get their own allowance (also `limit`) so they cannot be used to bypass the limit
    if (data.length <= limit && markers <= limit) return { keys };
    const kept = new Set<K>([...data.slice(0, limit), ...keys.filter(isMarkerKey).slice(0, limit)]);
    const count = markers > limit ? keys.length : data.length;
    return {
        keys: keys.filter(k => kept.has(k)),
        truncated: `Property count (${count}) exceeds limit (${limit}), showing first ${limit}`,
    };
}

/** Valid ranges for the three limits, shared by stderr() and StdError. */
const LIMIT_RANGES = {
    maxDepth: [1, 1000],
    maxProperties: [1, 100000],
    maxArrayLength: [1, 1000000],
} as const;

export type Limits = Record<keyof typeof LIMIT_RANGES, number>;

export const LIMIT_NAMES = Object.keys(LIMIT_RANGES) as (keyof Limits)[];

/** Validates a numeric limit option. undefined means "not set". */
function validateLimit(name: keyof Limits, value: number): void {
    const [min, max] = LIMIT_RANGES[name];
    if (!Number.isInteger(value)) throw new TypeError(`${name} must be an integer, got: ${typeof value === 'number' ? value : typeof value}`);
    if (value < min || value > max) throw new RangeError(`${name} must be between ${min} and ${max}, got: ${value}`);
}

export function validateLimits(limits: Partial<Limits>): void {
    for (const name of LIMIT_NAMES) {
        const value = limits[name];
        if (value !== undefined) validateLimit(name, value);
    }
}

/** Validates `value` and stores it as `store[name]`. */
export function setLimit(store: Limits, name: keyof Limits, value: number): void {
    validateLimit(name, value);
    store[name] = value;
}

/**
 * Copies properties from source to target with filtering and optional normalization.
 *
 * Errors thrown while READING a property (throwing getters, revoked proxies) are swallowed and the
 * property is skipped. Errors thrown by `normalizeValue` are library errors and propagate.
 */
export function copyPropertiesTo(source: object, target: Record<string | symbol, unknown>, options: CopyPropertiesOptions = {}): void {
    const { excludeKeys = DEFAULT_EXCLUDE_KEYS, skipFunctions = true, convertSymbolKeys = false, normalizeValue, maxProperties, maxArrayLength } = options;

    const allKeys = getCustomKeys(source, { includeNonEnumerable: true, excludeKeys });
    const { keys: boundedKeys, truncated } = maxProperties !== undefined ? boundKeys(allKeys, maxProperties) : { keys: allKeys, truncated: undefined };
    const markers: [string, string][] = [];

    if (truncated) markers.push(['_truncated', truncated]);

    for (const key of boundedKeys) {
        // A throwing getter reads as undefined, and undefined values are skipped below
        let value = safeGet(source, key);
        if (skipFunctions && typeof value === 'function') continue;

        // The normalizer must track the original array before taking its own bounded prefix.
        if (!normalizeValue && maxArrayLength !== undefined && isArray(value)) {
            const array = value;
            let length: number;
            try {
                length = array.length;
                if (length > maxArrayLength) value = arrayPrefix(array, maxArrayLength);
            } catch {
                // An array Proxy whose traps throw: as unreadable as a throwing getter
                continue;
            }
            if (length > maxArrayLength) {
                markers.push([`_truncated_${String(key)}`, `Array length (${length}) exceeds limit (${maxArrayLength}), showing first ${maxArrayLength}`]);
            }
        }

        // Mark collections that will be cut during normalization or serialization.
        const cut = collectionTruncation(value, maxArrayLength ?? Infinity);
        if (cut) markers.push([`_truncated_${String(key)}`, cut]);

        if (normalizeValue) {
            value = normalizeValue(value);
        } else if (convertSymbolKeys && isSymbol(value)) {
            value = value.toString();
        }

        if (value === undefined) continue;
        // Distinct symbols can share a description (Symbol('id') twice): keep both instead of overwriting
        const targetKey = convertSymbolKeys && isSymbol(key) ? freeKey(target, key.toString()) : key;
        target[targetKey] = value;
    }

    // Markers go last so they never overwrite (or get overwritten by) a user property of the same name
    if (options.errorsCut) markers.push(['_truncated', options.errorsCut]);
    writeMarkers(target, markers, boundedKeys, maxProperties ?? Infinity);
}

/**
 * The `_truncated_<key>` message for an array, Map or Set with more than maxArrayLength items, which normalizing
 * or serializing cuts. Undefined for anything else, including one whose length or size cannot be read.
 */
export function collectionTruncation(value: unknown, maxArrayLength: number): string | undefined {
    try {
        let count: number;
        let what: string;
        if (isArray(value)) [count, what] = [value.length, 'Array length'];
        else if (isInstanceOf(value, Map)) [count, what] = [value.size, 'Map size'];
        else if (isInstanceOf(value, Set)) [count, what] = [value.size, 'Set size'];
        else return undefined;
        return count > maxArrayLength ? `${what} (${count}) exceeds limit (${maxArrayLength}), showing first ${maxArrayLength}` : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Builds a comprehensive exclude keys set by walking the prototype chain.
 */
export function buildExcludeKeys(startObj: object, additionalKeys: string[]): Set<string> {
    const keysToSkip = new Set<string>([...CRITICAL_SECURITY_KEYS, ...additionalKeys]);
    let currentObj: object | null = startObj;

    while (currentObj) {
        Reflect.ownKeys(currentObj).forEach(key => keysToSkip.add(key.toString()));
        currentObj = Object.getPrototypeOf(currentObj);
    }

    return keysToSkip;
}

export interface GetCustomKeysOptions {
    includeNonEnumerable?: boolean;
    excludeKeys?: Set<string>;
}

/**
 * Gets custom property keys from an object using Reflect.ownKeys for unified handling.
 */
export function getCustomKeys(obj: object, options: GetCustomKeysOptions = {}): (string | symbol)[] {
    const { includeNonEnumerable = false, excludeKeys = DEFAULT_EXCLUDE_KEYS } = options;

    return ownKeysOrEmpty(obj).filter(key => {
        const keyStr = key.toString();
        // LEGACY_LEAK_KEYS sits beside CRITICAL_SECURITY_KEYS, NOT inside excludeKeys, because
        // callers pass `excludeKeys: new Set()` (stderr.ts:46, stderr.ts:95) and would opt out.
        if (CRITICAL_SECURITY_KEYS.has(keyStr) || LEGACY_LEAK_KEYS.has(keyStr) || excludeKeys.has(keyStr)) return false;

        // If we only want enumerable keys, check enumerability (a Proxy's getOwnPropertyDescriptor trap can throw)
        if (includeNonEnumerable) return true;
        try {
            return Object.prototype.propertyIsEnumerable.call(obj, key);
        } catch {
            return false;
        }
    });
}

export const formatDate = (date: Date): string => (Number.isNaN(Date.prototype.getTime.call(date)) ? 'Invalid Date' : Date.prototype.toISOString.call(date));

export const formatRegExp = (pattern: RegExp): string => RegExp.prototype.toString.call(pattern);

// Validation fields may themselves be named name, message or stack.
export const isErrorsMap = (value: unknown): value is object => {
    if (
        !isObject(value) ||
        isArray(value) ||
        isErrorInstance(value) ||
        isInstanceOf(value, Map) ||
        isInstanceOf(value, Set) ||
        isInstanceOf(value, Date) ||
        isInstanceOf(value, RegExp)
    )
        return false;
    return !isErrorLike(value) || !isString(safeGet(value, 'message')) || !(isString(safeGet(value, 'name')) || isString(safeGet(value, 'stack')));
};

export function checkDepthLimit(depth: number, maxDepth: number): string | null {
    return depth >= maxDepth ? `[Max depth of ${maxDepth} reached]` : null;
}

/**
 * Tracks objects during a single recursive walk.
 *
 * Circular means "is an ANCESTOR of the current value", so an object referenced twice from different
 * branches (a DAG) is output in full both times. To keep crafted DAGs from blowing up exponentially,
 * repeat visits share a fixed budget; once it is spent, further repeats become `[Repeated reference]`.
 */
export class VisitTracker {
    private readonly ancestors = new WeakSet<object>();
    private readonly visited = new WeakSet<object>();
    private repeats = 0;

    /** Returns a marker string if the value must not be expanded, otherwise records it as an ancestor. */
    enter(value: object): string | null {
        if (this.ancestors.has(value)) return '[Circular]';
        if (this.visited.has(value) && ++this.repeats > MAX_REPEATED_REFERENCES) return '[Repeated reference]';
        this.visited.add(value);
        this.ancestors.add(value);
        return null;
    }

    /** Track the original container even when walking a bounded copy of its entries. */
    visitContainer<T>(value: object, walk: () => T): T | string {
        const marker = this.enter(value);
        if (marker) return marker;
        try {
            return walk();
        } finally {
            this.leave(value);
        }
    }

    leave(value: object): void {
        this.ancestors.delete(value);
    }

    /** Marks a value as an ancestor for the rest of the walk (used for the root). */
    hold(value: object): void {
        this.ancestors.add(value);
    }
}

/**
 * Converts an unknown input to a string representation safely.
 */
export function unknownToString(input: unknown): string {
    if (isPrimitive(input)) return String(input);
    if (typeof input === 'function') {
        try {
            return Object.prototype.toString.call(input);
        } catch {
            return '[Function]';
        }
    }

    // Handle Objects
    try {
        // Only a primitive name/message: String() on an object would call its toString(), and StdError.toString()
        // calls back into this function, so an error whose name and message are itself would never finish
        if (isErrorShaped(input)) {
            const text = [input.message, input.name].find(v => isPrimitive(v) && Boolean(v));
            if (text !== undefined) return String(text);
        }
        const ctorName = (input as object).constructor?.name;
        if (ctorName && ctorName !== 'Object') return `[object ${ctorName}]`;
        return Object.prototype.toString.call(input);
    } catch {
        return '[Possible Malicious Object]';
    }
}

const BOXED_TYPES = [String, Number, Boolean, BigInt, Symbol] as const;

/**
 * The primitive inside a wrapper object (`new String('x')`, `Object(1n)`), or undefined for any other object.
 * Uses each type's own valueOf, which checks the internal slot: a lookalike or a Proxy is not unboxed.
 */
export function unbox(value: object): Primitive | undefined {
    for (const type of BOXED_TYPES) {
        try {
            return (type.prototype.valueOf as (this: object) => Primitive).call(value);
        } catch {
            // Not this type
        }
    }
    return undefined;
}

export function primitiveToError(input: Primitive): StdError {
    if (input === undefined) return new StdError('Unknown error (Undefined)');
    if (input === null) return new StdError('Unknown error (Null)');
    return new StdError(String(input));
}
