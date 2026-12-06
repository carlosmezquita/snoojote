import { Events, type GuildMember, type PartialGuildMember } from 'discord.js';
import { checkDeparture } from '../services/verificationDeparture.js';

export const name = Events.GuildMemberRemove;
export const once = false;
export const execute = (member: GuildMember | PartialGuildMember) =>
    checkDeparture(member.guild, member.id);
