import { Events, type Client, type Message, type PartialMessage } from 'discord.js';
import { config } from '../../../config.js';
import { extractLinks } from '../../../shared/utils/links.js';
import { execute as moderate } from './linkSpam.js';

export const name = Events.MessageUpdate;
export const once = false;

export async function execute(
    before: Message | PartialMessage,
    updated: Message | PartialMessage,
    client: Client,
    delayMs = 0,
) {
    if (!updated.guildId || (config.guildId && updated.guildId !== config.guildId)) return;
    // Embed previews, pins and other metadata changes are not content edits.
    if (typeof before.content === 'string' && before.content === updated.content) return;
    let message: Message;
    try {
        message = updated.partial ? await updated.fetch() : updated;
    } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 10008) return;
        throw error;
    }
    if (
        !message.guild ||
        message.guildId !== updated.guildId ||
        message.id !== updated.id ||
        !message.editedTimestamp ||
        message.content === before.content ||
        message.author.bot ||
        !extractLinks(message.content).length
    )
        return;
    // A partial update may resolve to a message whose author is not cached.
    const member = message.member ?? (await message.guild.members.fetch(message.author.id));
    // Use Discord's edit time, never the original post time or local delivery time.
    // The journal still makes one decision per message across both gateways.
    await moderate(message, client, delayMs, message.editedTimestamp, member);
}
