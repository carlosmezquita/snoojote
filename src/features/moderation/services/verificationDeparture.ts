import type { Guild, GuildMember } from 'discord.js';
import { forgetDeparted, pendingKeysFor, readVerification } from './verificationJournal.js';

// A removal can be partial or delayed until after a rejoin. Only act on
// memberships recorded before asking Discord for the current join time.
export async function checkMembership(guild: Guild, key: string): Promise<GuildMember | undefined> {
    const [guildId, userId, joined] = JSON.parse(key) as [string, string, number];
    if (
        guildId !== guild.id ||
        typeof userId !== 'string' ||
        !userId ||
        !Number.isSafeInteger(joined) ||
        joined <= 0 ||
        JSON.stringify([guildId, userId, joined]) !== key
    )
        return;
    const row = readVerification(key);
    if (row?.status !== 'pending') return;
    let member: GuildMember;
    try {
        member = await guild.members.fetch({ user: userId, force: true, cache: false });
    } catch (error) {
        if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 10007)
            throw error;
        forgetDeparted(key, row.challenge, userId);
        return;
    }
    if (member.id !== userId || member.guild.id !== guildId || member.joinedTimestamp == null)
        return;
    if (member.joinedTimestamp > joined) forgetDeparted(key, row.challenge, userId);
    if (member.joinedTimestamp === joined) return member;
}

export async function checkDeparture(guild: Guild, userId: string) {
    for (const key of pendingKeysFor([guild.id, userId])) await checkMembership(guild, key);
}

// Rotate through a bounded batch so outages or active members at the front
// of the journal cannot permanently starve later records.
const cursors = new WeakMap<Guild, string>();
const batchSize = 25;
export async function sweepDepartures(guild: Guild) {
    const keys = pendingKeysFor([guild.id], cursors.get(guild), batchSize + 1);
    const failures: unknown[] = [];
    for (const key of keys.slice(0, batchSize)) {
        try {
            await checkMembership(guild, key);
        } catch (error) {
            failures.push(error);
        }
    }
    if (keys.length > batchSize) cursors.set(guild, keys[batchSize - 1]);
    else cursors.delete(guild);
    if (failures.length)
        throw new AggregateError(failures, 'Verification departure checks incomplete');
}
