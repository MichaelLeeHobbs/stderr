import { describe, expect, it } from 'vitest';
import { stderr, StdError } from '../src';
import { MAX_REPEATED_REFERENCES } from '../src/constants';

describe('aggregate traversal', () => {
    it('reserves aggregate slots across siblings and stops reading when spent', () => {
        const sparse = new Array<unknown>(10_000);
        sparse[0] = 'first';
        let reads = 0;
        const last = Object.defineProperty(['unused'], 0, { get: () => ++reads });
        const errors = [...Array.from({ length: 10 }, () => ({ errors: sparse })), { errors: last }];
        const result = stderr({ errors }).errors as StdError[];
        expect(result[0]).toMatchObject({ errors: expect.arrayContaining([expect.objectContaining({ message: 'first' })]) });
        expect(result[9].errors).toHaveLength(9989);
        expect(result[9]._truncated).toContain('budget');
        expect(result[10].errors).toEqual([]);
        expect(reads).toBe(0);
    });

    it.each(['array', 'set', 'map', 'dictionary'])('bounds shared %s containers across distinct parents', kind => {
        const shared = { array: ['bad'], set: new Set(['bad']), map: new Map([['field', 'bad']]), dictionary: { field: 'bad' } }[kind];
        const errors = Array.from({ length: MAX_REPEATED_REFERENCES + 2 }, () => ({ errors: shared }));
        const normalized = stderr({ errors }).errors as StdError[];
        expect(JSON.stringify(normalized[0])).toContain('bad');
        expect(JSON.stringify(normalized.at(-1))).toContain('[Repeated reference]');
        const direct = new StdError('root', { errors });
        expect(direct.toString()).toContain('[Repeated reference]');
        expect(JSON.stringify(direct)).toContain('[Repeated reference]');
    });

    it('preserves field errors named after standard error properties', () => {
        const fields = { name: new Error('required'), message: new Error('too short'), stack: new Error('missing') };
        const expected = { name: { message: 'required' }, message: { message: 'too short' }, stack: { message: 'missing' } };
        for (const errors of [fields, new Map(Object.entries(fields))]) {
            const e = stderr({ errors });
            expect(e.errors).toMatchObject(expected);
            expect(e.toJSON().errors).toMatchObject(expected);
            expect(e.toString()).toContain('missing');
            expect(stderr(e).toJSON().errors).toMatchObject(expected);
        }
        expect(new StdError('root', { errors: fields }).toJSON().errors).toMatchObject(expected);
        expect(stderr({ errors: { name: 'Error', message: 'single' } }).errors).toMatchObject([{ message: 'single' }]);
    });

    it('preserves Map and Set contents in causes and error lists', () => {
        const map = new Map([['email', 'invalid']]);
        const set = new Set(['missing']);
        const keyed = { name: 'AggregateError', errors: { email: { message: 'invalid' } } };
        const list = { name: 'AggregateError', errors: [{ message: 'missing' }] };
        expect(stderr({ cause: map, errors: [set] }).toJSON()).toMatchObject({ cause: keyed, errors: [list] });
        expect(stderr({ cause: set, errors: [map] }).toJSON()).toMatchObject({ cause: list, errors: [keyed] });
        set.add('extra');
        expect(stderr({ cause: set }, { maxArrayLength: 1 }).toJSON().cause).toMatchObject({ _truncated: expect.stringContaining('limit (1)') });
        const cycle = new Set<unknown>();
        cycle.add(cycle);
        expect(JSON.stringify(stderr({ cause: cycle }))).toContain('[Circular]');
    });
});

it('rejects undefined global limits without mutating defaults', () => {
    for (const [target, keys] of [
        [stderr, ['maxDepth', 'maxProperties', 'maxArrayLength']],
        [StdError, ['defaultMaxDepth', 'defaultMaxProperties', 'defaultMaxArrayLength']],
    ] as const) {
        for (const key of keys) {
            const old = Reflect.get(target, key);
            try {
                expect(() => Reflect.set(target, key, undefined)).toThrow(TypeError);
                expect(Reflect.get(target, key)).toBe(old);
            } finally {
                Reflect.set(target, key, old);
            }
        }
    }
    expect(stderr('ok', { maxDepth: undefined }).message).toBe('ok');
});

it('ignores overridden Date and RegExp conversion methods', () => {
    const date = Object.assign(new Date(0), { toISOString: () => 1n, getTime: () => 99 });
    const pattern = Object.assign(/test/i, { toString: () => 2n });
    for (const e of [new StdError('root', { date, pattern }), stderr({ date, pattern })]) {
        expect(() => JSON.stringify(e)).not.toThrow();
        expect(e.toJSON()).toMatchObject({ date: '1970-01-01T00:00:00.000Z', pattern: '/test/i' });
        expect(e.toString()).toContain('1970-01-01');
    }
    expect(stderr(date).message).toBe('1970-01-01T00:00:00.000Z');
    expect(stderr(pattern).message).toBe('/test/i');
});

it('retains simultaneous property, metadata and errors cuts without counting markers as data', () => {
    const limits = { maxProperties: 1, maxArrayLength: 1 };
    const input = { errors: [1, 2, 3], a: [1, 2], b: 2 };
    const normalized = stderr(input, limits);
    for (const e of [normalized, stderr(normalized, limits), new StdError('root', { ...limits, ...input })]) {
        for (const output of [JSON.stringify(e), e.toString()]) {
            expect(output).toContain('Property count (2)');
            expect(output).toContain('Array length (2)');
            expect(output).toContain('Array length (3)');
            expect(output).not.toContain('Property count (4)');
        }
    }
});
