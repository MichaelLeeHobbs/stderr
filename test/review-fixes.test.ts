import { describe, expect, it } from 'vitest';
import { stderr, tryCatch } from '../src';
import { MAX_REPEATED_REFERENCES } from '../src/constants';
import { freeKey, UNREADABLE } from '../src/utils';

describe('normalization regressions', () => {
    it('tracks the input array before copying a truncated prefix', () => {
        let reads = 0;
        const shared = Object.defineProperty([1, 2], 0, { get: () => ++reads });
        const count = MAX_REPEATED_REFERENCES + 2;
        const input = Object.fromEntries(Array.from({ length: count }, (_, i) => [i, shared]));
        const e = stderr(input, { maxProperties: count, maxArrayLength: 1 });
        expect(e[0]).toEqual([1]);
        expect(e[count - 1]).toBe('[Repeated reference]');
        expect(reads).toBe(count - 1);
        expect(e._truncated_0).toContain('Array length (2)');
    });

    it('observes a proxied Promise rejection through its bound then', async () => {
        const original = Promise.reject(new Error('original'));
        let reads = 0;
        const proxy = new Proxy(original, {
            get(target, key) {
                if (key !== 'then') return Reflect.get(target, key);
                reads++;
                return target.then.bind(target);
            },
        });
        const result = await tryCatch(proxy);
        // Vitest reports any unhandled rejection after this turn as a suite failure.
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(result).toMatchObject({ ok: false, error: { message: 'original' } });
        expect(reads).toBe(1);
        const fulfilled = Promise.resolve(42);
        const wrapped = new Proxy(fulfilled, { get: target => target.then.bind(target) });
        expect(await tryCatch(() => wrapped)).toMatchObject({ ok: true, value: 42 });
    });

    it('uses linear own-property probes for colliding keys and skips reserved suffixes', () => {
        let probes = 0;
        const target = new Proxy<Record<string, number>>(
            { key_3: -1 },
            {
                getOwnPropertyDescriptor(obj, key) {
                    probes++;
                    return Reflect.getOwnPropertyDescriptor(obj, key);
                },
            }
        );
        for (let i = 0; i < 200; i++) target[freeKey(target, 'key')] = i;
        expect(target).toMatchObject({ key: 0, key_2: 1, key_3: -1, key_201: 199 });
        expect(probes).toBeLessThan(1000);
        const errors = new Map(Array.from({ length: 200 }, (_, i) => [{}, i] as const));
        expect(stderr({ errors }).errors).toMatchObject({ '[object Object]_200': { message: '199' } });
    });

    it('isolates unreadable built-ins within metadata and nested arrays', () => {
        const bad = new Proxy(new Map(), {});
        const date = new Proxy(new Date(), {});
        const input = { message: 'original', stack: 'source', code: 401, bad, nested: [date, 42] };
        expect(stderr(input)).toMatchObject({ message: 'original', stack: 'source', code: 401, bad: UNREADABLE, nested: [UNREADABLE, 42] });
    });

    it('preserves old and new cuts when the marker allowance is full', () => {
        const first = stderr({ a: [1, 2, 3], errors: [1, 2, 3, 4] }, { maxProperties: 1, maxArrayLength: 2 });
        for (const input of [first, JSON.parse(JSON.stringify(first))]) {
            const second = stderr(input, { maxProperties: 1, maxArrayLength: 1 });
            for (const output of [second.toString(), JSON.stringify(second)]) {
                expect(output).toContain('Array length (3)');
                expect(output).toContain('Array length (4)');
                expect(output.match(/Array length \(2\) exceeds limit \(1\)/g)).toHaveLength(2);
                expect(output).not.toContain('Property count');
            }
        }
    });
});
