import { OverwriteType, PermissionFlagsBits, type GuildChannel } from 'discord.js';
import { config } from '../../../config.js';

export async function ensureSuspectLock(channel: GuildChannel) {
    const denied =
        PermissionFlagsBits.ViewChannel |
        PermissionFlagsBits.SendMessages |
        PermissionFlagsBits.Connect;
    const existing = channel.permissionOverwrites.cache.get(config.roles.suspect);
    if (existing && existing.type !== OverwriteType.Role)
        throw new Error('Suspect role collides with a member overwrite');
    if (existing?.deny.has(denied)) return;
    await channel.permissionOverwrites.edit(
        config.roles.suspect,
        {
            ViewChannel: false,
            SendMessages: false,
            Connect: false,
        },
        { type: OverwriteType.Role },
    );
}
