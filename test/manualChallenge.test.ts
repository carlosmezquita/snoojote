import { expect, test } from 'bun:test';
import {
    ChannelType,
    PermissionFlagsBits,
    PermissionsBitField,
    type ChatInputCommandInteraction,
    type GuildMember,
    type Interaction,
} from 'discord.js';
import { config } from '../src/config.js';
import type { DiscordBot } from '../src/core/client.js';
import { execute } from '../src/features/moderation/commands/challenge.js';
import {
    canChallenge,
    challengePermissions,
} from '../src/features/moderation/services/manualChallenge.js';
import { VerificationService } from '../src/features/moderation/services/VerificationService.js';
import { VerificationStateService } from '../src/features/moderation/services/VerificationStateService.js';
import {
    membershipKey,
    readVerification,
    saveVerification,
    unstartedMemberships,
} from '../src/features/moderation/services/verificationJournal.js';

function fixture(id: string) {
    const actions: string[] = [];
    const channel = {
        id: 'channel',
        name: 'verify-member',
        type: ChannelType.GuildText,
        send: async () => ({ id: 'message' }),
        delete: async () => {
            actions.push('delete');
        },
    };
    const guild = {
        id,
        ownerId: 'owner',
        channels: {
            create: async () => channel,
            fetch: async (key: string) => (key === channel.id ? channel : null),
        },
        members: {
            fetch: async ({ user, force }: { user: string; force: boolean }) => {
                if (!force) throw new Error('Expected fresh member');
                actions.push('fetch:' + user);
                return user === 'actor' ? actor : target;
            },
        },
    };
    const staff = new Set([config.roles.mod]);
    const roles = new Set<string>();
    const actor = {
        guild,
        id: 'actor',
        joinedTimestamp: 1,
        permissions: new PermissionsBitField(challengePermissions),
        roles: { cache: staff, highest: { comparePositionTo: () => 1 } },
    } as unknown as GuildMember;
    const target = {
        guild,
        id: 'target',
        user: { id: 'target', bot: false, username: 'member', createdTimestamp: 0 },
        joinedTimestamp: 2,
        permissions: new PermissionsBitField(),
        kickable: true,
        roles: {
            cache: roles,
            highest: {},
            add: async (role: string) => {
                roles.add(role);
                actions.push('add');
            },
            remove: async (role: string) => {
                roles.delete(role);
                actions.push('remove');
            },
        },
        kick: async () => {
            actions.push('kick');
        },
    } as unknown as GuildMember;
    const client = {
        user: { id: 'bot' },
        logger: { info() {}, warn() {}, error() {} },
    } as unknown as DiscordBot;
    const store = new VerificationStateService();
    const verifier = new VerificationService(store, {
        generateCaptchaText: () => 'ABCDE',
        drawCaptchaImage: async () => Buffer.from('image'),
    });
    return { guild, actor, target, store, verifier, client, channel, actions, staff, roles };
}

test('manual challenge requires delegated permissions, caller and bot hierarchy, and an unprotected target', () => {
    const { actor, target, roles } = fixture('hierarchy');
    expect(canChallenge(actor, target)).toBe(true);
    for (const bits of [PermissionFlagsBits.ModerateMembers, PermissionFlagsBits.KickMembers])
        expect(
            canChallenge(
                { ...actor, permissions: new PermissionsBitField(bits) } as GuildMember,
                target,
            ),
        ).toBe(false);
    for (const position of [0, -1]) {
        const peer = {
            ...actor,
            roles: { ...actor.roles, highest: { comparePositionTo: () => position } },
        };
        expect(canChallenge(peer as unknown as GuildMember, target)).toBe(false);
    }
    for (const change of [
        { id: actor.id },
        { id: 'owner' },
        { user: { bot: true } },
        { kickable: false },
    ])
        expect(canChallenge(actor, { ...target, ...change } as unknown as GuildMember)).toBe(false);
    for (const role of [config.roles.mod, config.roles.support, config.roles.ticketManager]) {
        roles.add(role);
        expect(canChallenge(actor, target)).toBe(false);
        roles.clear();
    }
});

test('command ignores stale interaction permissions and force-fetches both members before an assignment', async () => {
    const { guild, actor, target, client, actions, staff } = fixture('command');
    staff.clear();
    await execute(
        {
            guild,
            inGuild: () => true,
            user: { id: actor.id },
            options: { getUser: () => target.user },
            member: {
                ...actor,
                permissions: new PermissionsBitField(PermissionFlagsBits.Administrator),
            },
            deferReply: async () => {},
            editReply: async () => {},
        } as unknown as ChatInputCommandInteraction,
        client,
    );
    expect(actions).toEqual(['fetch:actor', 'fetch:target']);
    expect(readVerification(membershipKey(target))).toBeUndefined();
});

test('manual starts cannot replace a pending automatic quarantine or take over a pre-existing role', async () => {
    const { target, actor, client, roles, verifier, actions } = fixture('pre-existing');
    const key = membershipKey(target);
    roles.add(config.roles.suspect);
    await verifier.handleMemberJoin(target, client, 2, actor);
    expect(readVerification(key)).toBeUndefined();
    roles.clear();
    saveVerification(key);
    await verifier.handleMemberJoin(target, client, 2, actor);
    expect(readVerification(key)?.challenge).toBeNull();
    expect(actions).toEqual([]);
    saveVerification(key, undefined, true);
});

test('interrupted manual setup preserves the actor for the recovery worker', async () => {
    const { target, actor, client, guild, verifier } = fixture('interrupted');
    const key = membershipKey(target);
    guild.channels.create = async () => {
        throw new Error('offline');
    };
    await expect(verifier.handleMemberJoin(target, client, 2, actor)).rejects.toThrow('offline');
    expect(unstartedMemberships().some((row) => row.key === key)).toBe(true);
    expect(JSON.parse(readVerification(key)!.challenge!).manual).toEqual({
        actorId: actor.id,
        joinedTimestamp: actor.joinedTimestamp,
    });
    saveVerification(key, undefined, true);
});

for (const scenario of [
    'revoked',
    'promoted',
    'rejoined',
    'allowed',
    'automatic',
    'legacy',
] as const) {
    test('recovered third strike rechecks membership and authority: ' + scenario, async () => {
        const { actor, target, store, verifier, client, guild, channel, actions, staff, roles } =
            fixture(scenario);
        const key = membershipKey(target);
        await verifier.handleMemberJoin(
            target,
            client,
            2,
            scenario === 'automatic' ? undefined : actor,
        );
        const state = store.get(target.id, guild.id)!;
        state.timeouts.forEach(clearTimeout);
        state.attempts = 2;
        if (scenario === 'legacy') delete state.manual;
        saveVerification(key, state);
        const recovered = new VerificationService(new VerificationStateService());
        await recovered.handleMemberJoin(target, client, 2);
        if (scenario === 'revoked') staff.clear();
        if (scenario === 'promoted') roles.add(config.roles.mod);
        if (scenario === 'rejoined') Object.assign(actor, { joinedTimestamp: 12 });
        await recovered.handleInteraction(
            {
                guild,
                guildId: guild.id,
                channel,
                channelId: channel.id,
                member: target,
                user: { id: target.id },
                customId: 'verify_modal_' + state.challengeId,
                inGuild: () => true,
                isButton: () => false,
                isModalSubmit: () => true,
                fields: { getTextInputValue: () => 'WRONG' },
                deferUpdate: async () => {},
                followUp: async () => {},
            } as unknown as Interaction,
            client,
        );
        const authorized = scenario === 'allowed' || scenario === 'automatic';
        expect(actions.includes('kick')).toBe(authorized);
        expect(actions.includes('remove')).toBe(!authorized && scenario !== 'legacy');
        expect(actions.includes('fetch:actor')).toBe(
            scenario !== 'automatic' && scenario !== 'legacy',
        );
        if (scenario === 'revoked') expect(readVerification(key)?.status).toBe('completed');
    });
}

test('manual timeout rechecks caller authority after restart', async () => {
    const { actor, target, store, verifier, client, guild, staff, actions } = fixture('expiry');
    await verifier.handleMemberJoin(target, client, 2, actor);
    const state = store.get(target.id, guild.id)!;
    state.timeouts.forEach(clearTimeout);
    state.expiresAt = Date.now() - 1;
    saveVerification(membershipKey(target), state);
    staff.clear();
    const recovered = new VerificationService(new VerificationStateService());
    await recovered.handleMemberJoin(target, client, 2);
    for (let i = 0; i < 100 && !actions.includes('delete'); i++) await Bun.sleep(5);
    expect(actions).toContain('remove');
    expect(actions).not.toContain('kick');
});
