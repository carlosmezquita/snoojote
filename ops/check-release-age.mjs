import { JSONC } from 'bun';
import { readFile } from 'node:fs/promises';

const minimumAge = 72 * 60 * 60 * 1000;
const namePattern = /^(?:@[a-z0-9_][a-z0-9_.-]*\/)?[a-z0-9_][a-z0-9_.-]*$/;
const versionPattern =
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function record(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function packages(text) {
    const lock = JSONC.parse(text);
    if (
        lock?.lockfileVersion !== 1 ||
        lock.configVersion !== 1 ||
        !record(lock.packages) ||
        !Object.keys(lock.packages).length
    )
        throw new Error('Unsupported or empty Bun lockfile');
    const result = new Map();
    // Keys may be aliases or nested installation paths. The tuple names the actual artifact.
    for (const tuple of Object.values(lock.packages)) {
        if (!Array.isArray(tuple) || tuple.length !== 4)
            throw new Error('Unsupported package tuple');
        const [id, source, metadata, integrity] = tuple;
        if (typeof id !== 'string' || source !== '' || !record(metadata))
            throw new Error('Expected an npm registry package');
        const split = id.lastIndexOf('@');
        const name = id.slice(0, split);
        const version = id.slice(split + 1);
        if (
            split < 1 ||
            name.length > 214 ||
            !namePattern.test(name) ||
            !versionPattern.test(version)
        )
            throw new Error('Invalid npm package identity');
        if (
            typeof integrity !== 'string' ||
            !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity) ||
            Buffer.from(integrity.slice(7), 'base64').toString('base64') !== integrity.slice(7)
        )
            throw new Error('Invalid SHA-512 integrity for ' + id);
        if (result.has(id) && result.get(id).integrity !== integrity)
            throw new Error('Conflicting integrity for ' + id);
        result.set(id, { name, version, integrity });
    }
    return result;
}

export async function checkReleaseAge(
    baseText,
    proposedText,
    fetchRegistry = fetch,
    now = Date.now(),
) {
    const base = packages(baseText);
    const pending = new Map();
    for (const [id, artifact] of packages(proposedText)) {
        if (base.has(id)) {
            if (base.get(id).integrity !== artifact.integrity)
                throw new Error('Changed integrity for ' + id);
            continue;
        }
        const versions = pending.get(artifact.name) ?? [];
        versions.push(artifact);
        pending.set(artifact.name, versions);
    }

    for (const [name, versions] of pending) {
        const response = await fetchRegistry(
            'https://registry.npmjs.org/' + name.replaceAll('/', '%2F'),
            {
                redirect: 'error',
                signal: AbortSignal.timeout(15_000),
                headers: { Accept: 'application/json' },
            },
        );
        if (!response.ok) throw new Error('npm metadata unavailable for ' + name);
        const data = await response.json();
        if (data?.name !== name) throw new Error('Unexpected npm metadata for ' + name);
        for (const { version, integrity } of versions) {
            const id = name + '@' + version;
            const stamp = data.time?.[version];
            const published = Date.parse(stamp);
            if (
                typeof stamp !== 'string' ||
                !Number.isFinite(published) ||
                new Date(published).toISOString() !== stamp
            )
                throw new Error('Missing or invalid npm publication time for ' + id);
            if (now - published < minimumAge)
                throw new Error('Release is under 72 hours old: ' + id);
            if (data.versions?.[version]?.dist?.integrity !== integrity)
                throw new Error('npm integrity mismatch for ' + id);
        }
    }
}

if (import.meta.main) {
    const [base, proposed] = process.argv.slice(2);
    await checkReleaseAge(await readFile(base, 'utf8'), await readFile(proposed, 'utf8'));
    console.log('Locked npm releases passed age and integrity checks.');
}
