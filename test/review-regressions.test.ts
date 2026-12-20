import { describe, expect, it, vi } from 'vitest';
import { stderr, StdError, tryCatch } from '../src';

describe('tryCatch failure and adoption contracts', () => {
    it('preserves both exceptions when a string mapper fails', () => {
        const result = tryCatch(
            () => {
                throw new Error('original');
            },
            (): string => {
                throw new Error('mapper');
            }
        );
        expect(result).toMatchObject({ ok: false, error: { cause: { message: 'original' }, mapErrorFailure: { message: 'mapper' } } });
        expect(result.error).toBeInstanceOf(StdError);
    });

    it('reads then once and calls it with its original receiver', async () => {
        let reads = 0;
        const input = {
            value: 42,
            get then() {
                if (++reads > 1) throw new Error('read twice');
                return function (this: { value: number }, resolve: (value: number) => void) {
                    resolve(this.value);
                };
            },
        };
        expect(await tryCatch(() => input)).toEqual({ ok: true, value: 42, error: null });
        expect(reads).toBe(1);
    });

    it('observes the native settlement even when a promise overrides then', async () => {
        const input = Promise.resolve(42);
        Object.defineProperty(input, 'then', { value: () => Promise.reject(new Error('override')) });
        await expect(tryCatch(input)).resolves.toEqual({ ok: true, value: 42, error: null });
    });
});

describe('bounded error traversal', () => {
    it.each(['metadata', 'errors'] as const)('stops Map and Set iterators at the limit in %s', slot => {
        const map = new Map([
            ['a', 1],
            ['b', 2],
        ]);
        const set = new Set([1, 2]);
        const limits = { maxProperties: 1, maxArrayLength: 1 };
        for (const collection of [map, set]) {
            const method = collection === map ? 'entries' : 'values';
            const input = { [slot]: collection };
            const direct = new StdError('outer', { ...limits, ...input });
            for (const walk of [() => stderr(input, limits), () => direct.toJSON(), ...(slot === 'errors' ? [() => direct.toString()] : [])]) {
                const fresh = collection === map ? Map.prototype.entries.call(map) : Set.prototype.values.call(set);
                Object.defineProperty(collection, method, { value: () => fresh, configurable: true });
                const count = vi.spyOn(fresh, 'next');
                expect(JSON.stringify(walk())).toContain('_truncated');
                expect(count).toHaveBeenCalledTimes(1);
            }
        }
    });

    it('keeps the original error and readable array elements around a throwing getter', () => {
        const data = [1, 2, 3, 4];
        Object.defineProperty(data, 1, {
            get() {
                throw new Error('unreadable');
            },
        });
        const input = { message: 'outer', cause: 'inner', data };
        for (const maxArrayLength of [3, 4]) {
            const e = stderr(input, { maxArrayLength });
            expect(e).toMatchObject({ message: 'outer', cause: { message: 'inner' } });
            expect(e.data).toEqual([1, '[Unreadable value]', 3, 4].slice(0, maxArrayLength));
            expect(e.toJSON().data).toEqual(e.data);
        }
        expect(stderr({ message: 'outer', errors: data }).errors).toMatchObject([
            { message: '1' },
            { message: '[Unreadable value]' },
            { message: '3' },
            { message: '4' },
        ]);
    });

    it('reserves the metadata budget for custom fields in causes and error lists', () => {
        const nested = { code: 42, message: 'boom', cause: 'inner', ignored: true };
        const e = stderr({ cause: nested, errors: [nested] }, { maxProperties: 1 });
        const expected = { code: 42, message: 'boom', cause: { message: 'inner' }, _truncated: 'Property count (2) exceeds limit (1), showing first 1' };
        expect(e.toJSON()).toMatchObject({ cause: expected, errors: [expected] });
    });

    it.each([
        [1, 2],
        [2, 1],
    ])('uses maxProperties=%i for field maps regardless of maxArrayLength=%i', (maxProperties, maxArrayLength) => {
        const entries: [string, number][] = [
            ['a', 1],
            ['b', 2],
        ];
        const e = new StdError('outer', { errors: new Map(entries), maxProperties, maxArrayLength });
        expect(e.toJSON().errors).toEqual(entries.slice(0, maxProperties));
        expect(e.toString().includes('b: 2')).toBe(maxProperties === 2);
        expect(e.toJSON()._truncated !== undefined).toBe(maxProperties === 1);
        expect(e.toString().includes('_truncated')).toBe(maxProperties === 1);
    });
});
