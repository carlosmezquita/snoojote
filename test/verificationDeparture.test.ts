import { afterEach, expect, test } from 'bun:test';
import type { Guild, GuildMember } from 'discord.js';
import { config } from '../src/config.js';
import { serveOnce } from '../src/core/restartDispatch.js';
import { execute } from '../src/features/moderation/events/verificationLeave.js';
import { sweepDepartures } from '../src/features/moderation/services/verificationDeparture.js';
import {
    discardVerification,
    membershipKey,
    readVerification,
    saveVerification,
} from '../src/features/moderation/services/verificationJournal.js';

const user = '123456789012345670';
const other = '123456789012345671';
const joined = 1_750_000_000_000;
const keys = new Set<string>();
afterEach(() => {
    for (const key of keys) discardVerification(key);
    keys.clear();
});

function missing(): never {
    throw Object.assign(new Error('Unknown Member'), { code: 10007, status: 404 });
}

function fixture(
    lookup: (id: string) => GuildMember = missing,
    guildId = config.guildId || '123456789012345678',
) {
    const guild = {
        id: guildId,
        members: {
            fetch: async (options: { user: string; force: boolean }) => {
                expect(options.force).toBe(true);
                return lookup(options.user);
            },
        },
    } as unknown as Guild;
    const member = (joinedTimestamp: number | null = joined, id = user) =>
        ({ guild, id, joinedTimestamp }) as GuildMember;
    return { guild, member };
}

function pending(member: GuildMember, challengeId = 'original') {
    const key = membershipKey(member);
    keys.add(key);
    saveVerification(key, {
        guildId: member.guild.id,
        challengeId,
        answer: 'TEST',
        expiresAt: Date.now() - 1,
        attempts: 0,
        processing: false,
        channelId: '123456789012345672',
        mainMsgId: '123456789012345673',
        warningMsgId: null,
        timeouts: [],
    });
    return key;
}

test('duplicate leave events remove only pending work for the departed membership', async () => {
    const { member } = fixture();
    const old = pending(member());
    const completed = pending(member(joined, other));
    saveVerification(completed, undefined, true);
    await Promise.all([execute(member()), execute(member())]);
    await execute(member(joined, other));
    expect(readVerification(old)).toBeUndefined();
    expect(readVerification(completed)?.status).toBe('completed');
});

test('a late removal cannot erase a new membership or a different user', async () => {
    const { member } = fixture(() => member(joined + 1));
    const old = pending(member());
    const current = pending(member(joined + 1));
    const unrelated = pending(member(joined, other));
    await execute(member());
    expect(readVerification(old)).toBeUndefined();
    expect(readVerification(current)?.status).toBe('pending');
    expect(readVerification(unrelated)?.status).toBe('pending');
});

test('an uncached leave accepts Unknown Member but preserves records on Discord outages', async () => {
    const { member } = fixture(() => {
        throw new Error('offline');
    });
    const key = pending(member());
    await expect(execute(member(null))).rejects.toThrow('offline');
    expect(readVerification(key)?.status).toBe('pending');
    await execute(fixture().member(null));
    expect(readVerification(key)).toBeUndefined();
});

test('a partial leave preserves a challenge changed during the Discord lookup', async () => {
    const { member } = fixture(() => {
        pending(member(), 'replacement');
        return missing();
    });
    const key = pending(member());
    await execute(member(null));
    expect(readVerification(key)?.challenge).toContain('replacement');
});

test('a sweep repairs missed departures while keeping the current membership', async () => {
    const { guild, member } = fixture((id) => (id === other ? missing() : member()));
    const active = pending(member());
    const departed = pending(member(joined, other));
    await sweepDepartures(guild);
    expect(readVerification(active)?.status).toBe('pending');
    expect(readVerification(departed)).toBeUndefined();
});

test('a leave defers cleanup while a CAPTCHA interaction is running', async () => {
    const { guild, member } = fixture();
    const key = pending(member());
    await serveOnce(
        'test:departure:busy',
        async () => {
            await execute(member());
            expect(readVerification(key)?.status).toBe('pending');
        },
        { resource: 'verify:' + user },
    );
    await sweepDepartures(guild);
    expect(readVerification(key)).toBeUndefined();
});

test('sweeps rotate past 25 current or unreachable members and retry earlier failures', async () => {
    const ids = Array.from(
        { length: 26 },
        (_, i) => '2345678901234567' + String(i).padStart(2, '0'),
    );
    const seen: string[] = [];
    const { guild, member } = fixture((id) => {
        seen.push(id);
        if (id === ids[0] && seen.length === 1) throw new Error('offline');
        if (id === ids[25] || id === ids[0]) return missing();
        return member(joined, id);
    }, '234567890123456789');
    const records = ids.map((id) => pending(member(joined, id)));
    await expect(sweepDepartures(guild)).rejects.toBeInstanceOf(AggregateError);
    expect(seen).toEqual(ids.slice(0, 25));
    expect(readVerification(records[0])?.status).toBe('pending');
    await sweepDepartures(guild);
    expect(seen).toEqual(ids);
    expect(readVerification(records[25])).toBeUndefined();
    await sweepDepartures(guild);
    expect(readVerification(records[0])).toBeUndefined();
    expect(readVerification(records[1])?.status).toBe('pending');
});
