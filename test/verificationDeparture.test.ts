import { afterEach, expect, test } from 'bun:test';
import { ChannelType, type Guild, type GuildMember } from 'discord.js';
import { config } from '../src/config.js';
import type { DiscordBot } from '../src/core/client.js';
import { serveOnce } from '../src/core/restartDispatch.js';
import { execute } from '../src/features/moderation/events/verificationLeave.js';
import verifier from '../src/features/moderation/services/VerificationService.js';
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
const originalChannel = '123456789012345672';
const newChannel = '123456789012345674';
const otherChannel = '123456789012345675';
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
    const fetched: string[] = [];
    const deleted: string[] = [];
    const channel = {
        guildId,
        type: ChannelType.GuildText,
        parentId: config.channels.verifierCategory,
        name: 'verify-member',
        createdTimestamp: Date.now(),
        async delete(this: { id: string }, reason: string) {
            expect(reason).toBeTruthy();
            deleted.push(this.id);
        },
    };
    const guild = {
        id: guildId,
        channels: {
            fetch: async (id?: string, options?: { force: boolean }) => {
                if (!id) return [{ id: originalChannel, ...channel }];
                expect(options?.force).toBe(true);
                fetched.push(id);
                return { id, ...channel };
            },
        },
        members: {
            fetch: async (options: { user: string; force: boolean }) => {
                expect(options.force).toBe(true);
                return lookup(options.user);
            },
        },
    } as unknown as Guild;
    const member = (joinedTimestamp: number | null = joined, id = user) =>
        ({ guild, id, joinedTimestamp }) as GuildMember;
    return { guild, member, fetched, deleted, channel };
}

function pending(member: GuildMember, challengeId = 'original', channelId = originalChannel) {
    const key = membershipKey(member);
    keys.add(key);
    saveVerification(key, {
        guildId: member.guild.id,
        challengeId,
        answer: 'TEST',
        expiresAt: Date.now() + 600_000,
        attempts: 0,
        processing: false,
        channelId,
        mainMsgId: '123456789012345673',
        warningMsgId: null,
        timeouts: [],
    });
    return key;
}

test('duplicate leave events remove only pending work for the departed membership', async () => {
    const { member, deleted } = fixture();
    const old = pending(member());
    const completed = pending(member(joined, other), 'completed', otherChannel);
    saveVerification(completed, undefined, true);
    await Promise.all([execute(member()), execute(member())]);
    await execute(member(joined, other));
    expect(readVerification(old)).toBeUndefined();
    expect(readVerification(completed)?.status).toBe('completed');
    expect(deleted).toEqual([originalChannel]);
});

test('a late removal cannot erase a new membership or a different user', async () => {
    const { member, deleted } = fixture(() => member(joined + 1));
    const old = pending(member());
    const current = pending(member(joined + 1), 'current', newChannel);
    const unrelated = pending(member(joined, other), 'unrelated', otherChannel);
    await execute(member());
    expect(readVerification(old)).toBeUndefined();
    expect(readVerification(current)?.status).toBe('pending');
    expect(readVerification(unrelated)?.status).toBe('pending');
    expect(deleted).toEqual([originalChannel]);
});

test('a channel still referenced by a newer verification is preserved', async () => {
    const { member, deleted } = fixture(() => member(joined + 1));
    const old = pending(member());
    const current = pending(member(joined + 1), 'current', originalChannel);
    await execute(member());
    expect(readVerification(old)).toBeUndefined();
    expect(readVerification(current)?.status).toBe('pending');
    expect(deleted).toEqual([]);
});

test('an uncached leave accepts Unknown Member but preserves records on Discord outages', async () => {
    const { member, fetched } = fixture(() => {
        throw new Error('offline');
    });
    const key = pending(member());
    await expect(execute(member(null))).rejects.toThrow('offline');
    expect(fetched).toEqual([]);
    expect(readVerification(key)?.status).toBe('pending');
    await execute(fixture().member(null));
    expect(readVerification(key)).toBeUndefined();
});

test('a partial leave preserves a challenge changed during the Discord lookup', async () => {
    const { member, deleted } = fixture(() => {
        pending(member(), 'replacement', newChannel);
        return missing();
    });
    const key = pending(member());
    await execute(member(null));
    expect(readVerification(key)?.challenge).toContain('replacement');
    expect(deleted).toEqual([]);
});

test('a sweep repairs missed departures while keeping the current membership', async () => {
    const { guild, member, deleted } = fixture((id) => (id === other ? missing() : member()));
    const active = pending(member());
    const departed = pending(member(joined, other), 'departed', otherChannel);
    await sweepDepartures(guild);
    expect(readVerification(active)?.status).toBe('pending');
    expect(readVerification(departed)).toBeUndefined();
    expect(deleted).toEqual([otherChannel]);
});

test('a leave defers cleanup while a CAPTCHA interaction is running', async () => {
    const { guild, member, deleted } = fixture();
    const key = pending(member());
    await serveOnce(
        'test:departure:busy',
        async () => {
            await execute(member());
            expect(readVerification(key)?.status).toBe('pending');
            expect(deleted).toEqual([]);
        },
        { resource: 'verify:' + user },
    );
    await sweepDepartures(guild);
    expect(readVerification(key)).toBeUndefined();
    expect(deleted).toEqual([originalChannel]);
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
    const records = ids.map((id) => pending(member(joined, id), 'sweep', '3' + id.slice(1)));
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

test('departures skip unstarted sessions with no channel', async () => {
    const { member, fetched } = fixture();
    const key = pending(member());
    saveVerification(key);
    await execute(member());
    expect(readVerification(key)).toBeUndefined();
    expect(fetched).toEqual([]);
});

test('a renamed, moved, unrelated or non-text channel cannot be deleted on departure', async () => {
    for (const wrong of [
        { id: otherChannel },
        { guildId: '987654321098765432' },
        { parentId: '987654321098765431' },
        { name: 'staff-chat' },
        { type: ChannelType.GuildVoice },
    ]) {
        const { member, channel, deleted } = fixture();
        Object.assign(channel, wrong);
        const key = pending(member());
        await execute(member());
        expect(readVerification(key)).toBeUndefined();
        expect(deleted).toEqual([]);
    }
});

test('a channel already removed by Discord is a successful cleanup', async () => {
    const { member, channel } = fixture();
    channel.delete = async () => {
        throw Object.assign(new Error('Unknown Channel'), { code: 10003, status: 404 });
    };
    const key = pending(member());
    await execute(member());
    expect(readVerification(key)).toBeUndefined();
});

test('a transient deletion failure leaves the stale-channel fallback able to retry', async () => {
    const { guild, member, channel, deleted } = fixture();
    const key = pending(member());
    const remove = channel.delete.bind({ id: originalChannel });
    channel.delete = async () => {
        throw new Error('temporary failure');
    };
    await expect(execute(member())).rejects.toThrow('temporary failure');
    expect(readVerification(key)).toBeUndefined();
    channel.delete = remove;
    const client = {
        guilds: { cache: new Map([[guild.id, guild]]) },
        logger: {
            info: () => {},
            error: () => {
                throw new Error('fallback failed');
            },
        },
    } as unknown as DiscordBot;
    await verifier.cleanupStaleVerificationChannels(client);
    expect(deleted).toEqual([]);
    channel.createdTimestamp = Date.now() - 15 * 60_000;
    await verifier.cleanupStaleVerificationChannels(client);
    expect(deleted).toEqual([originalChannel]);
});
