import { expect, test } from 'bun:test';
import { safeLogEvent } from '../src/utils/logger.js';

test('only typed operational metadata and bounded error codes reach logs', () => {
    const error = Object.assign(new Error('sensitive API response'), {
        name: 'custom sensitive name',
        status: 403,
        code: 50013,
        requestBody: { json: { content: 'sensitive message' } },
        url: 'https://discord.com/api/webhooks/123/sensitive',
        cause: new Error('sensitive cause'),
    });
    const metadata = {
        guildId: '12345',
        userId: '12345',
        userTag: 'sensitive',
        inviteCode: 'sensitive',
        guildName: 'sensitive',
        message: 'sensitive',
        stack: 'sensitive',
        member: { error },
        attempts: 3,
        failures: 'sensitive',
        match: 'true',
        revision: 'sensitive',
        inviteAttributed: true,
        error,
    };
    expect(safeLogEvent('Gateway failed', metadata)).toEqual({
        message: 'Gateway failed',
        attempts: 3,
        inviteAttributed: true,
        errorCode: 50013,
        httpStatus: 403,
    });
    expect(safeLogEvent('Unhandled rejection', { reason: error })).toEqual({
        message: 'Unhandled rejection',
        errorCode: 50013,
        httpStatus: 403,
    });
    expect(safeLogEvent('Raw error', error)).toEqual({
        message: 'Raw error',
        errorCode: 50013,
        httpStatus: 403,
    });
    expect(safeLogEvent(error)).toEqual({
        message: 'Unlabelled event',
        errorCode: 50013,
        httpStatus: 403,
    });
});

test('ignores untrusted accessors, inspection hooks, cycles and custom error codes', () => {
    let accessed = false;
    const unsafe = {
        get error() {
            accessed = true;
            throw new Error('sensitive');
        },
        toJSON() {
            accessed = true;
            return 'sensitive';
        },
        code: 'sensitive',
        attempts: Number.MAX_SAFE_INTEGER,
    };
    Object.assign(unsafe, { cause: unsafe });
    expect(safeLogEvent('Bot logged in', unsafe)).toEqual({ message: 'Bot logged in' });
    expect(accessed).toBe(false);
    expect(safeLogEvent('Lookup failed', { error: { code: 'ETIMEDOUT' } }).errorCode).toBe(
        'ETIMEDOUT',
    );
    expect(
        safeLogEvent('Failed\nhttps://discord.com/api/webhooks/123/sensitive discord.gg/private')
            .message,
    ).toBe('Failed [URL] [URL]');
});
