// A robust error normalizer with native cause support, AggregateError handling,
// stack preservation, metadata copying (including non-enumerable & symbols),
// depth-limited recursion, circular reference detection, and optional subclassing.

import { StdError } from './StdError';
import type { ErrorRecord, ErrorShape, Primitive } from './types';
import { isArray, isErrorInstance, isErrorLike, isFunction, isInstanceOf, isObject, isPrimitive, isString, isSymbol } from './types';
import {
    addMarker,
    arrayPrefix,
    takeItems,
    UNREADABLE,
    boundKeys,
    checkDepthLimit,
    copyPropertiesTo,
    CRITICAL_SECURITY_KEYS,
    formatDate,
    formatRegExp,
    isErrorsMap,
    freeKey,
    getCustomKeys,
    isMarkerKey,
    LIMIT_NAMES,
    type Limits,
    primitiveToError,
    safeGet,
    setLimit,
    unbox,
    unknownToString,
    validateLimits,
    VisitTracker,
} from './utils';
import { LEGACY_LEAK_KEYS, MAX_ARRAY_LENGTH, MAX_DEPTH, MAX_PROPERTIES } from './constants';

export interface NormalizeOptions {
    maxDepth?: number;
    maxProperties?: number;
    maxArrayLength?: number;
}

// Backing values for the validated stderr.maxDepth / maxProperties / maxArrayLength accessors
const defaults: Limits = { maxDepth: MAX_DEPTH, maxProperties: MAX_PROPERTIES, maxArrayLength: MAX_ARRAY_LENGTH };

// Reserve slots before recursing so siblings share one budget, including primitive entries.
class NormalizationTracker extends VisitTracker {
    remaining: number;

    constructor(opts: Limits) {
        super();
        this.remaining = Math.max(100_000, opts.maxArrayLength, opts.maxProperties);
    }
}

const normalizeProperty = (v: unknown, opts: Limits, depth: number, tracker: NormalizationTracker): unknown =>
    !isPrimitive(v) ? normalizeUnknown(v, opts, depth + 1, tracker) : isSymbol(v) ? v.toString() : v;

const normalizeUnknown = (input: unknown, opts: Limits, depth: number, tracker: NormalizationTracker, errorSlot = false): unknown => {
    const depthCheck = checkDepthLimit(depth, opts.maxDepth);
    if (depthCheck) return depthCheck;
    if (isPrimitive(input)) return input;

    const marker = tracker.enter(input as object);
    if (marker) return marker;
    try {
        return normalizeObject(input as object, opts, depth, tracker, errorSlot);
    } catch {
        // Built-ins behind proxies can pass instanceof but reject method calls.
        return UNREADABLE;
    } finally {
        tracker.leave(input as object);
    }
};

const normalizeObject = (input: object, opts: Limits, depth: number, tracker: NormalizationTracker, errorSlot: boolean): unknown => {
    if (errorSlot && (isArray(input) || isInstanceOf(input, Map) || isInstanceOf(input, Set))) return aggregateToError(input, opts, depth, tracker);
    if (isArray(input)) {
        // Items go through normalizeProperty, like object values: a primitive is kept at the depth limit.
        return arrayPrefix(input, opts.maxArrayLength).map(e => normalizeProperty(e, opts, depth, tracker));
    }

    // new String('x') and the like: the value, not one property per character
    const boxed = unbox(input);
    if (boxed !== undefined) return isSymbol(boxed) ? boxed.toString() : boxed;

    // Built-ins whose state is not in own properties would otherwise collapse to {}
    if (isInstanceOf(input, Date)) return new Date(Date.prototype.getTime.call(input));
    if (isInstanceOf(input, RegExp)) return formatRegExp(input);
    if (isInstanceOf(input, Map)) {
        const entries = takeItems(input.entries(), opts.maxArrayLength);
        return new Map(entries.map(([k, v]) => [normalizeProperty(k, opts, depth, tracker), normalizeProperty(v, opts, depth, tracker)]));
    }
    if (isInstanceOf(input, Set)) {
        const values = takeItems(input.values(), opts.maxArrayLength);
        return new Set(values.map(v => normalizeProperty(v, opts, depth, tracker)));
    }

    // Metadata uses the stricter isErrorLike: { name: 'bob' } is data, not an error
    if ((errorSlot && isObject(input)) || isErrorLike(input)) return normalizeObjectToError(input as ErrorRecord, opts, depth, tracker);

    if (isObject(input)) {
        const normalized: ErrorRecord = {};
        copyPropertiesTo(input, normalized, {
            excludeKeys: new Set(),
            skipFunctions: true,
            convertSymbolKeys: true,
            maxProperties: opts.maxProperties,
            maxArrayLength: opts.maxArrayLength,
            normalizeValue: v => normalizeProperty(v, opts, depth, tracker),
        });
        return normalized;
    }
    // A function (e.g. an array element) becomes its tag
    return unknownToString(input);
};

/** An error made up from a non-error value has no origin: drop the stack that points into this file. */
const errorFromPrimitive = (value: Primitive): StdError => {
    const e = primitiveToError(value);
    delete e.stack;
    return e;
};

const convertToErrorShape = (value: unknown, opts: Limits, depth: number, tracker: NormalizationTracker): ErrorShape => {
    const normalized = normalizeUnknown(value, opts, depth + 1, tracker, true);
    if (isErrorInstance(normalized)) return normalized as ErrorShape;
    if (isPrimitive(normalized)) return errorFromPrimitive(normalized);
    return errorFromPrimitive(formatDate(normalized as Date));
};

const aggregateToError = (errors: unknown[] | Map<unknown, unknown> | Set<unknown>, opts: Limits, depth: number, tracker: NormalizationTracker): StdError => {
    // Already tracked by normalizeUnknown or normalizeRoot.
    const normalized = normalizeCollection(errors, opts, depth, tracker);
    const result = new StdError('AggregateError', { name: 'AggregateError', ...opts, errors: normalized.errors });
    delete result.stack;
    if (normalized.truncated) addMarker(result, '_truncated', normalized.truncated);
    return result;
};

interface NormalizedErrors {
    errors: ErrorShape[] | ErrorRecord;
    /** A single non-list, non-map value was wrapped in an array, AggregateError style */
    single?: boolean;
    /** Array truncation message, added to the error after its properties are copied */
    truncated?: string;
}

/** Normalizes an `errors` field: a list (Array or Set), a map keyed by field (Map or plain object), or a single error. */
const normalizeErrors = (errors: unknown, opts: Limits, depth: number, tracker: NormalizationTracker): NormalizedErrors => {
    if (!isArray(errors) && !isInstanceOf(errors, Set) && !isInstanceOf(errors, Map) && !isErrorsMap(errors)) {
        return { errors: [convertToErrorShape(errors, opts, depth, tracker)], single: true };
    }
    const result = tracker.visitContainer(errors, () => normalizeCollection(errors, opts, depth, tracker));
    return isString(result) ? { errors: [errorFromPrimitive(result)] } : result;
};

const normalizeCollection = (errors: object, opts: Limits, depth: number, tracker: NormalizationTracker): NormalizedErrors => {
    const toError = (value: unknown) => convertToErrorShape(value, opts, depth, tracker);
    const exhausted = 'Aggregate entry budget exhausted';
    if (!tracker.remaining) return { errors: isArray(errors) || isInstanceOf(errors, Set) ? [] : {}, truncated: exhausted };

    if (isInstanceOf(errors, Map)) {
        const normObj: ErrorRecord = {};
        const size = errors.size;
        const entries = takeItems(errors.entries(), Math.min(opts.maxProperties, tracker.remaining));
        tracker.remaining -= entries.length;
        for (const [key, value] of entries) {
            const keyStr = unknownToString(key);
            // Same keys as a plain-object map drops: `normObj['__proto__'] = ...` would replace its prototype
            if (CRITICAL_SECURITY_KEYS.has(keyStr) || LEGACY_LEAK_KEYS.has(keyStr)) continue;
            normObj[freeKey(normObj, keyStr)] = toError(value);
        }
        if (entries.length < Math.min(size, opts.maxProperties)) addMarker(normObj, '_truncated', exhausted);
        else if (size > opts.maxProperties) {
            addMarker(normObj, '_truncated', `Property count (${size}) exceeds limit (${opts.maxProperties}), showing first ${opts.maxProperties}`);
        }
        return { errors: normObj };
    }

    if (isInstanceOf(errors, Set) || isArray(errors)) {
        const length = isArray(errors) ? errors.length : errors.size;
        const limit = Math.min(opts.maxArrayLength, tracker.remaining);
        const list = isArray(errors) ? arrayPrefix(errors, limit) : takeItems(errors.values(), limit);
        tracker.remaining -= list.length;
        const truncated =
            length <= limit ? undefined : limit < opts.maxArrayLength ? exhausted : `Array length (${length}) exceeds limit (${limit}), showing first ${limit}`;
        return { errors: list.map(toError), truncated };
    }

    const normObj: ErrorRecord = {};
    const { keys, truncated } = boundKeys(getCustomKeys(errors, { includeNonEnumerable: true, excludeKeys: new Set() }), opts.maxProperties);
    const kept = keys.slice(0, tracker.remaining);
    tracker.remaining -= kept.length;
    for (const key of kept) {
        const value = safeGet(errors, key);
        // A carried-over truncation marker stays a string
        // Distinct symbols can share a description (Symbol('id') twice): keep both instead of overwriting
        const field = isSymbol(key) ? freeKey(normObj, key.toString()) : key;
        normObj[field] = isMarkerKey(key) && isString(value) ? value : toError(value);
    }
    if (kept.length < keys.length) addMarker(normObj, '_truncated', exhausted);
    else if (truncated) addMarker(normObj, '_truncated', truncated);
    return { errors: normObj };
};

const normalizeObjectToError = (input: ErrorRecord, opts: Limits, depth: number, tracker: NormalizationTracker): ErrorShape => {
    const depthCheck = checkDepthLimit(depth, opts.maxDepth);
    /* node:coverage ignore next 1 - failsafe, will always be caught before this point */
    if (depthCheck) return new StdError(depthCheck, { maxDepth: opts.maxDepth });

    // Read every standard field through safeGet: a throwing getter must not abort normalization
    const cause = safeGet(input, 'cause');
    const errors = safeGet(input, 'errors');
    const name = safeGet(input, 'name');
    const message = safeGet(input, 'message');
    const stack = safeGet(input, 'stack');

    // Only undefined/null mean "no cause" or "no errors": 0, '' and false are real values
    const normalizedCause = cause !== undefined && cause !== null ? convertToErrorShape(cause, opts, depth, tracker) : undefined;
    const normalized = errors !== undefined && errors !== null ? normalizeErrors(errors, opts, depth, tracker) : undefined;

    // A single non-array `errors` value only supplies defaults; it never replaces the input's own name or message
    const defaultText = normalized?.single ? 'AggregateError' : undefined;
    const finalName = name ? unknownToString(name) : (defaultText ?? 'Error');
    let finalMessage = defaultText ?? '';
    if (message !== undefined && message !== null) {
        finalMessage = isObject(message) ? unknownToString(normalizeUnknown(message, opts, depth + 1, tracker)) : unknownToString(message);
    }

    const e = new StdError(finalMessage, { name: finalName, ...opts, cause: normalizedCause, errors: normalized?.errors });

    // Keep the original stack: a fresh one would point into this file instead of the error's origin.
    // No original stack means there is no origin to show; stderr() gives the root the caller's stack.
    if (isString(stack)) e.stack = stack;
    else delete e.stack;

    copyPropertiesTo(input, e, {
        errorsCut: normalized?.truncated,
        skipFunctions: true,
        convertSymbolKeys: true,
        maxProperties: opts.maxProperties,
        maxArrayLength: opts.maxArrayLength,
        normalizeValue: v => normalizeProperty(v, opts, depth, tracker),
    });

    return e;
};

/** stderr() plus the global limits used when an option is not given. Invalid values throw TypeError/RangeError. */
interface Stderr {
    (input: unknown, options?: NormalizeOptions): StdError;
    /** Default 8, integer 1-1000 */
    maxDepth: number;
    /** Default 1000, integer 1-100000 */
    maxProperties: number;
    /** Default 10000, integer 1-1000000 */
    maxArrayLength: number;
}

/**
 * Normalize any input into a StdError instance.
 * Never throws: an input that cannot be read at all (e.g. a revoked Proxy) becomes a placeholder StdError.
 * @param input - Input to normalize
 * @param options - Normalization options
 * @returns Normalized StdError instance
 */
const stderr = ((input: unknown, options: NormalizeOptions = {}): StdError => {
    validateLimits(options);

    // Resolve per-field with ??, not a spread: `{...options}` copies an explicit
    // `undefined` over the default, which would leave the recursion limits unset.
    const opts: Limits = {
        maxDepth: options.maxDepth ?? defaults.maxDepth,
        maxProperties: options.maxProperties ?? defaults.maxProperties,
        maxArrayLength: options.maxArrayLength ?? defaults.maxArrayLength,
    };
    const tracker = new NormalizationTracker(opts);

    let result: StdError;
    try {
        result = normalizeRoot(input, opts, tracker);
    } catch (err) {
        result = new StdError(`Unknown error (could not normalize value: ${unknownToString(err)})`, { maxDepth: opts.maxDepth });
    }
    // Input without a stack: point at the code that called stderr(), not into this library
    const ErrorCtor = Error as ErrorConstructor & { captureStackTrace?: (target: object, ctor?: unknown) => void };
    if (!isString(result.stack) && typeof ErrorCtor.captureStackTrace === 'function') ErrorCtor.captureStackTrace(result, stderr);
    return result;
}) as Stderr;

const normalizeRoot = (input: unknown, opts: Limits, tracker: NormalizationTracker): StdError => {
    if (isPrimitive(input)) return errorFromPrimitive(input);
    const boxed = unbox(input as object);
    if (boxed !== undefined) return errorFromPrimitive(boxed);
    // Built-ins whose value is not in own properties: their text, as for a Date or RegExp cause
    if (isInstanceOf(input, Date)) return errorFromPrimitive(formatDate(input));
    if (isInstanceOf(input, RegExp)) return errorFromPrimitive(formatRegExp(input));

    if (isFunction(input)) return errorFromPrimitive(unknownToString(input));
    tracker.hold(input as object);
    if (isArray(input)) return aggregateToError(input, opts, 0, tracker);
    return normalizeObjectToError(input as ErrorRecord, opts, 0, tracker) as StdError;
};

for (const name of LIMIT_NAMES) {
    Object.defineProperty(stderr, name, {
        get: () => defaults[name],
        set: (value: number) => setLimit(defaults, name, value),
        enumerable: true,
        configurable: false,
    });
}

export { stderr };
