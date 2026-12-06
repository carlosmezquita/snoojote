import { ChannelType, type Guild, type GuildMember } from 'discord.js';
import { config } from '../../../config.js';
import verificationState from './VerificationStateService.js';
import {
    channelInUse,
    forgetDeparted,
    pendingKeysFor,
    readVerification,
} from './verificationJournal.js';

function cancelDepartedTimers(guild: Guild, userId: string) {
    const active = verificationState.get(userId, guild.id);
    if (!active?.membership || readVerification(active.membership)) return;
    active.timeouts.forEach(clearTimeout);
    verificationState.delete(userId, guild.id);
}

async function removeDeparted(guild: Guild, key: string, challenge: string | null, userId: string) {
    // Only the process that removed the unchanged pending row owns the Discord deletion.
    const removed = forgetDeparted(key, challenge, userId);
    cancelDepartedTimers(guild, userId);
    if (!removed || !challenge) return;
    const saved = JSON.parse(challenge);
    const id = saved?.channelId;
    if (saved?.guildId !== guild.id || typeof id !== 'string' || !/^\d{16,20}$/.test(id)) return;
    try {
        const channel = await guild.channels.fetch(id, { force: true });
        if (
            !channel ||
            channel.id !== id ||
            channel.guildId !== guild.id ||
            channel.type !== ChannelType.GuildText ||
            channel.parentId !== config.channels.verifierCategory ||
            !channel.name.startsWith('verify-') ||
            channelInUse(id)
        )
            return;
        await channel.delete('Verification cleanup: member left before completing CAPTCHA');
    } catch (error) {
        // A concurrent timeout may have already removed it. Other failures are
        // reported by the caller and the independent stale-channel sweep retries.
        if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 10003)
            throw error;
    }
}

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
        await removeDeparted(guild, key, row.challenge, userId);
        return;
    }
    if (member.id !== userId || member.guild.id !== guildId || member.joinedTimestamp == null)
        return;
    if (member.joinedTimestamp > joined) await removeDeparted(guild, key, row.challenge, userId);
    if (member.joinedTimestamp === joined) return member;
}

export async function checkDeparture(guild: Guild, userId: string) {
    // The other listener may already have removed the journal row.
    cancelDepartedTimers(guild, userId);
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
