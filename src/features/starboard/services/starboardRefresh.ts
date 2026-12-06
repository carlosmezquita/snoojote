import {
    Events,
    PermissionFlagsBits,
    Routes,
    type APIMessage,
    type Message,
    type PartialMessage,
    type Client,
    type MessageReaction,
    type PartialMessageReaction,
    type User,
    type PartialUser,
} from 'discord.js';
import { sqlite } from '../../../database/db.js';
import { config } from '../../../config.js';
import logger from '../../../utils/logger.js';
import { StarboardService } from './StarboardService.js';

export function queueReaction(
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser,
) {
    const source = reaction.message;
    if (
        user.bot ||
        source.guildId !== config.guildId ||
        !config.starboard.emojis.includes(reaction.emoji.name ?? '')
    )
        return;
    queueMessage(source);
}

export function queueMessage(source: Message | PartialMessage) {
    if (source.guildId !== config.guildId || source.channelId === config.channels.starboard) return;
    sqlite.run(
        'INSERT INTO starboard_refresh(message_id,channel_id,revision,due) VALUES(?,?,1,?) ON CONFLICT(message_id) DO UPDATE SET revision=revision+1,due=excluded.due',
        [source.id, source.channelId, Date.now()],
    );
}
export function listenForReactions(client: Client) {
    listenForPrivacyChanges(client);
    client.on(Events.MessageReactionAdd, queueReaction);
    client.on(Events.MessageReactionRemove, queueReaction);
    client.on(Events.MessageReactionRemoveAll, queueMessage);
    client.on(Events.MessageReactionRemoveEmoji, queueRemovedEmoji);
}
function listenForPrivacyChanges(client: Client) {
    // Threads inherit parent visibility. Audit all projections when a guild
    // channel changes, including archived threads outside the channel cache.
    client.on(Events.ChannelUpdate, (before, after) => {
        if (!('guildId' in after) || after.guildId !== config.guildId || !('guildId' in before))
            return;
        // Unrelated per-member edits (for example closing a ticket) must
        // not trigger a full history scan.
        const previous = before.permissionOverwrites.cache.get(before.guildId);
        const current = after.permissionOverwrites.cache.get(after.guildId);
        const view = PermissionFlagsBits.ViewChannel;
        if (
            before.parentId !== after.parentId ||
            ('nsfw' in before && 'nsfw' in after && before.nsfw !== after.nsfw) ||
            previous?.allow.has(view, false) !== current?.allow.has(view, false) ||
            previous?.deny.has(view, false) !== current?.deny.has(view, false)
        )
            queueMappedMessages(true);
    });
    client.on(Events.ThreadUpdate, (before, thread) => {
        if (
            thread.guildId === config.guildId &&
            (before.type !== thread.type || before.parentId !== thread.parentId)
        )
            queueMappedMessages(true);
    });
    client.on(Events.GuildRoleUpdate, (before, role) => {
        if (
            role.guild.id === config.guildId &&
            role.id === role.guild.id &&
            before.permissions.bitfield !== role.permissions.bitfield
        )
            queueMappedMessages(true);
    });
}
export function queueRemovedEmoji(reaction: MessageReaction | PartialMessageReaction) {
    if (config.starboard.emojis.includes(reaction.emoji.name ?? '')) queueMessage(reaction.message);
}
export function queueMappedMessages(invalidate = false) {
    sqlite.run(
        `INSERT INTO starboard_refresh(message_id,channel_id,revision,due)
         SELECT original_message_id,original_channel_id,1,0 FROM starboard_messages WHERE true
         ON CONFLICT(message_id) DO UPDATE SET revision=revision+1,due=0 WHERE ?`,
        [Number(invalidate)],
    );
}
export function startStarboardRefresh(client: Client) {
    listenForPrivacyChanges(client);
    queueMappedMessages();
    let busy = false;
    const tick = async () => {
        if (busy || !client.isReady()) return;
        busy = true;
        try {
            await flushStarboard(client);
        } finally {
            busy = false;
        }
    };
    const run = () =>
        void tick().catch((error) => logger.error('Starboard queue failed', { error }));
    run();
    setInterval(run, 1000).unref();
}

export async function flushStarboard(client: Client) {
    const rows = sqlite
        .query<{ message_id: string; channel_id: string; revision: number }, [number]>(
            'SELECT message_id,channel_id,revision FROM starboard_refresh WHERE due<=? ORDER BY due LIMIT 25',
        )
        .all(Date.now());
    for (const row of rows) {
        let readingSource = true;
        try {
            const channel = await client.channels.fetch(row.channel_id, { force: true });
            if (
                channel &&
                'guildId' in channel &&
                channel.guildId === config.guildId &&
                channel.isTextBased()
            ) {
                const msg = await channel.messages.fetch({
                    message: row.message_id,
                    force: true,
                    cache: false,
                });
                // A cache:false fetch can inherit the old ReactionManager when
                // Discord omits reactions after the last removal. Check the raw
                // response in that case instead of publishing its cached count.
                const counts =
                    msg.reactions && msg.reactions.message !== msg
                        ? ((
                              (await client.rest.get(
                                  Routes.channelMessage(row.channel_id, row.message_id),
                              )) as APIMessage
                          ).reactions ?? [])
                        : undefined;
                readingSource = false;
                await StarboardService.handleReactionUpdate(msg, counts);
            } else {
                readingSource = false;
                await StarboardService.retract(client, row.message_id, row.channel_id);
            }
        } catch (error) {
            let retryError = error;
            const missing =
                error &&
                typeof error === 'object' &&
                'code' in error &&
                [10003, 10008, 50001, 50013].includes(Number(error.code));
            if (readingSource && missing) {
                try {
                    await StarboardService.retract(client, row.message_id, row.channel_id);
                } catch (failure) {
                    readingSource = false;
                    retryError = failure;
                }
            }
            if (!readingSource || !missing) {
                sqlite.run('UPDATE starboard_refresh SET due=? WHERE message_id=? AND revision=?', [
                    Date.now() + 60_000,
                    row.message_id,
                    row.revision,
                ]);
                logger.warn('Starboard refresh will retry', {
                    messageId: row.message_id,
                    error: retryError,
                });
                continue;
            }
        }
        sqlite.run('DELETE FROM starboard_refresh WHERE message_id=? AND revision=?', [
            row.message_id,
            row.revision,
        ]);
    }
}
