import { ChannelType, OverwriteType, PermissionFlagsBits, type APIOverwrite } from 'discord.js';
import { getTicketStaffRoleIds } from './ticketStaff.js';

/** Shared by the runtime and the read-only deployment check. Return fixed labels only. */
export function archiveProblem(
    type: ChannelType,
    archiveGuildId: string | undefined,
    expectedGuildId: string,
    botId: string,
    everyoneAdmin: boolean,
    overwrites: readonly APIOverwrite[],
) {
    if (type !== ChannelType.GuildText || archiveGuildId !== expectedGuildId)
        return 'wrong-guild-or-channel-type';
    const view = PermissionFlagsBits.ViewChannel;
    const everyone = overwrites.find(
        (o) => o.type === OverwriteType.Role && o.id === expectedGuildId,
    );
    if (
        everyoneAdmin ||
        !everyone ||
        !(BigInt(everyone.deny) & view) ||
        BigInt(everyone.allow) & view
    )
        return 'everyone-not-blocked';
    const staff = new Set(getTicketStaffRoleIds());
    for (const o of overwrites) {
        if (!(BigInt(o.allow) & view)) continue;
        if (o.type === OverwriteType.Role && staff.has(o.id)) continue;
        if (o.type === OverwriteType.Member && o.id === botId) continue;
        return o.type === OverwriteType.Role ? 'non-staff-role' : 'individual-viewer';
    }
    return null;
}
