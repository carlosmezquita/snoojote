import { PermissionFlagsBits, type GuildMember } from 'discord.js';
import { config } from '../../../config.js';
import { isStaff } from '../../../shared/utils/permissions.js';

export const challengePermissions =
    PermissionFlagsBits.ModerateMembers | PermissionFlagsBits.KickMembers;

/** The bot can outrank the caller. Check both hierarchies before acting on their behalf. */
export function canChallenge(actor: GuildMember, target: GuildMember): boolean {
    const guild = target.guild;
    return (
        actor.guild.id === guild.id &&
        actor.joinedTimestamp !== null &&
        target.joinedTimestamp !== null &&
        actor.id !== target.id &&
        target.id !== guild.ownerId &&
        !target.user.bot &&
        !isStaff(target) &&
        !target.roles.cache.has(config.roles.ticketManager) &&
        target.kickable &&
        isStaff(actor) &&
        actor.permissions.has(challengePermissions) &&
        (actor.id === guild.ownerId ||
            actor.roles.highest.comparePositionTo(target.roles.highest) > 0)
    );
}
