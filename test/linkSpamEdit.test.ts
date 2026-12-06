import { expect, test } from 'bun:test';
import { Events, type Client, type Message, type PartialMessage } from 'discord.js';
import { config } from '../src/config.js';
import { sqlite } from '../src/database/db.js';
import { execute as create } from '../src/features/moderation/events/linkSpam.js';
import { execute as edit, name } from '../src/features/moderation/events/linkSpamEdit.js';
import { retentionMs } from '../src/features/moderation/services/linkSpamJournal.js';

function fixture() {
    const now = Date.now();
    const user = crypto.randomUUID();
    const guildId = config.guildId || 'guild';
    const actions: string[] = [];
    const record = (action: string) => async () => {
        actions.push(action);
    };
    const member = { permissions: { has: () => false }, roles: { cache: new Set<string>() } };
    const client = {
        channels: { cache: { get: () => ({ isSendable: () => true, send: record('alert') }) } },
    } as unknown as Client;
    const message = (data: Record<string, unknown> = {}) =>
        ({
            id: crypto.randomUUID(),
            content: 'https://not-allowed.invalid/link',
            guildId,
            channelId: 'channel',
            createdTimestamp: now - retentionMs - 1,
            editedTimestamp: now,
            guild: {
                id: guildId,
                members: { ban: record('ban'), fetch: async () => member },
            },
            member,
            author: { bot: false, id: user, send: record('dm') },
            delete: record('remove'),
            ...data,
        }) as unknown as Message;
    const rows = () =>
        sqlite
            .query('SELECT observed_at, count FROM link_spam_events WHERE user_id=? ORDER BY count')
            .all(user);
    return { message, actions, client, now, rows };
}

test('both gateways moderate newly linked edits by edit time once per Discord message', async () => {
    expect(name).toBe(Events.MessageUpdate);
    const { message, actions, client, now, rows } = fixture();
    const before = message({ content: 'plain text' });
    for (let i = 0; i < 4; i++) {
        const updated = message();
        await Promise.all([edit(before, updated, client), edit(before, updated, client)]);
        await edit(updated, message({ id: updated.id, content: 'https://new.invalid' }), client);
    }
    expect(rows()).toEqual([1, 2, 3, 4].map((count) => ({ observed_at: now, count })));
    expect(actions.filter((key) => key === 'remove')).toHaveLength(3);
    expect(actions.filter((key) => key === 'ban')).toHaveLength(1);
});

test('creation and edits share one decision, even for a partial uncached edit', async () => {
    const { message, client, now, rows } = fixture();
    const original = message({ createdTimestamp: now });
    await create(original, client);
    const hydrated = message({ id: original.id, content: 'https://changed.invalid', member: null });
    const partial = {
        partial: true,
        id: original.id,
        guildId: original.guildId,
        fetch: async () => hydrated,
    } as unknown as PartialMessage;
    await edit(original, partial, client);
    await edit(
        original,
        {
            ...partial,
            id: 'new',
            fetch: async () =>
                message({ id: 'new', member: null, content: 'https://changed.invalid' }),
        } as unknown as PartialMessage,
        client,
    );
    expect(rows()).toEqual([
        { observed_at: now, count: 1 },
        { observed_at: now, count: 2 },
    ]);
});

test('metadata updates, exempt authors, removed links and stale edits cost no counts', async () => {
    const { message, client, now, rows } = fixture();
    const before = message({ content: 'plain' });
    const updated = message();
    await edit(updated, updated, client);
    for (const patch of [
        { content: 'still plain' },
        { author: { bot: true } },
        { member: { permissions: { has: () => true } } },
        { editedTimestamp: null },
        { editedTimestamp: now - retentionMs - 1 },
        { guildId: null },
    ])
        await edit(before, message(patch), client);
    expect(rows()).toHaveLength(0);
});
