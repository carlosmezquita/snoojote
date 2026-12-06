import {
    OverwriteType,
    PermissionFlagsBits,
    REST,
    Routes,
    type APIGuildMember,
    type APIRole,
    type APITextChannel,
    type APIUser,
} from 'discord.js';

// REST reads only. Do not load the gateway, database, logger, messages or attachments.
async function check() {
    const { config } = await import('../config.js');
    const { archiveProblem } = await import('../features/tickets/utils/archivePolicy.js');
    const { guildId, clientId, channels } = config;
    const token = process.env.TOKEN;
    if (!guildId || !token) return 'missing-configuration';
    const rest = new REST({ timeout: 15_000, retries: 0 }).setToken(token);
    const bot = (await rest.get(Routes.user())) as APIUser;
    if (!bot.bot || bot.id !== clientId) return 'unexpected-bot';
    const channel = (await rest.get(Routes.channel(channels.transcripts))) as APITextChannel;
    const roles = (await rest.get(Routes.guildRoles(guildId))) as APIRole[];
    const everyone = roles.find((role) => role.id === guildId);
    if (!everyone || channel.id !== channels.transcripts) return 'unverified-destination';
    const grants = channel.permission_overwrites ?? [];
    const problem = archiveProblem(
        channel.type,
        channel.guild_id,
        guildId,
        bot.id,
        Boolean(BigInt(everyone.permissions) & PermissionFlagsBits.Administrator),
        grants,
    );
    if (problem) return problem;

    // Discord applies the guild base, everyone, combined role and member overwrites in order.
    const member = (await rest.get(Routes.guildMember(guildId, bot.id))) as APIGuildMember;
    const memberships = new Set(member.roles);
    let permissions = BigInt(everyone.permissions);
    for (const role of roles) if (memberships.has(role.id)) permissions |= BigInt(role.permissions);
    if (permissions & PermissionFlagsBits.Administrator) return null;
    for (const group of [
        grants.filter((o) => o.id === guildId),
        grants.filter((o) => o.type === OverwriteType.Role && memberships.has(o.id)),
        grants.filter((o) => o.type === OverwriteType.Member && o.id === bot.id),
    ]) {
        for (const o of group) permissions &= ~BigInt(o.deny);
        for (const o of group) permissions |= BigInt(o.allow);
    }
    const required =
        PermissionFlagsBits.ViewChannel |
        PermissionFlagsBits.SendMessages |
        PermissionFlagsBits.AttachFiles;
    return (permissions & required) === required ? null : 'bot-cannot-upload';
}

const problem = await check().catch(() => 'configuration-or-discord-read-failed');
if (problem) {
    console.error('Archive check failed', problem);
    process.exitCode = 1;
} else {
    console.log('Archive check passed');
}
