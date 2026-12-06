import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { checkReleaseAge } from './check-release-age.mjs';

const now = Date.parse('2026-12-06T12:00:00.000Z');
const cutoff = now - 72 * 60 * 60 * 1000;
const digest = 'sha512-' + Buffer.alloc(64).toString('base64');
const other = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
const tuple = (id, integrity = digest) => [id, '', {}, integrity];
const lock = (packages) => JSON.stringify({ lockfileVersion: 1, configVersion: 1, packages });
const base = lock({ original: tuple('original@1.0.0') });
const candidate = lock({ 'parent/alias': tuple('@vendor/pkg@2.0.0-rc.1') });
const metadata = (date = cutoff) => ({
    name: '@vendor/pkg',
    time: { '2.0.0-rc.1': new Date(date).toISOString() },
    versions: { '2.0.0-rc.1': { dist: { integrity: digest } } },
});
const offline = () => {
    throw new Error('Unexpected registry request');
};

test('current Bun JSONC lock and relocated dependencies require no network', async () => {
    const current = await readFile(new URL('../bun.lock', import.meta.url), 'utf8');
    await checkReleaseAge(current, current, offline);
    await checkReleaseAge(base, lock({ 'nested/new-name': tuple('original@1.0.0') }), offline);
});

test('uses the physical scoped package once for nested aliases and permits exactly 72 hours', async () => {
    const duplicate = tuple('@vendor/pkg@2.0.0-rc.1');
    let calls = 0;
    await checkReleaseAge(
        base,
        lock({ alias: duplicate, 'parent/alias': duplicate }),
        async (url, options) => {
            calls++;
            expect(url).toBe('https://registry.npmjs.org/@vendor%2Fpkg');
            expect(options.redirect).toBe('error');
            return Response.json(metadata());
        },
        now,
    );
    expect(calls).toBe(1);
});

test('rejects recent, missing, malformed and future dates and unverifiable releases', async () => {
    for (const data of [
        metadata(cutoff + 1),
        metadata(now + 1),
        { ...metadata(), time: {} },
        { ...metadata(), time: { '2.0.0-rc.1': 'invalid' } },
        { ...metadata(), versions: {} },
        { ...metadata(), name: 'another-package' },
    ]) {
        await expect(
            checkReleaseAge(base, candidate, async () => Response.json(data), now),
        ).rejects.toThrow();
    }
    await expect(
        checkReleaseAge(base, candidate, async () => new Response(null, { status: 503 }), now),
    ).rejects.toThrow('unavailable');
    await expect(checkReleaseAge(base, candidate, offline, now)).rejects.toThrow(
        'Unexpected registry request',
    );
});

test('rejects integrity changes and non-registry tuples before contacting npm', async () => {
    for (const bad of [
        '{}',
        lock({}),
        lock({ renamed: tuple('original@1.0.0', other) }),
        lock({ a: tuple('pkg@1.0.0'), b: tuple('pkg@1.0.0', other) }),
        lock({ a: tuple('pkg@1.0.0', 'sha512-abc') }),
        lock({ a: ['pkg@1.2.3', 'https://example.org/other.tgz', {}, digest] }),
        lock({ a: ['pkg@file:../local', {}] }),
        lock({ a: tuple('../path@1.0.0') }),
        lock({ a: tuple('@vendor/pkg/extra@1.0.0') }),
        lock({ a: tuple('pkg@latest') }),
    ]) {
        await expect(checkReleaseAge(base, bad, offline, now)).rejects.toThrow(
            /integrity|Unsupported|Invalid npm|registry package/,
        );
    }
});
