import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'crypto';
import { Collection } from 'discord.js';
import { eq, sql } from 'drizzle-orm';
import db, { sqlite } from '../src/database/db.js';
import {
    users,
    streaks,
    shopItems,
    userInventory,
    economyDailyEarnings,
    messageRewardReceipts,
} from '../src/database/schema.js';
import { type DiscordBot } from '../src/core/client.js';
import { EconomyService } from '../src/features/economy/services/economyService.js';
import { QuestType } from '../src/features/economy/services/questService.js';
import { StreakService } from '../src/features/streaks/services/StreakService.js';
import { matchesStreakTrigger } from '../src/features/streaks/services/streakTrigger.js';
import {
    getSpainDateKey,
    MILESTONE_BONUSES,
    getDailyReward,
} from '../src/features/streaks/services/streakRules.js';
import messageRewards, { applyMessage } from '../src/features/economy/events/messageCreate.js';
import { pruneMessageReceipts } from '../src/features/economy/services/messageReceipts.js';
import { config } from '../src/config.js';

const identifiers: string[] = [];
const itemIds: number[] = [];
const client = { channels: { cache: new Collection() } } as unknown as DiscordBot;
const economy = new EconomyService();
function user() {
    const id = randomUUID();
    identifiers.push(id);
    db.insert(users).values({ userId: id, points: 100 }).run();
    return id;
}
afterEach(() => {
    db.run(sql`DROP TRIGGER IF EXISTS fail_streak_credit`);
    for (const id of identifiers.splice(0)) {
        db.delete(messageRewardReceipts).where(eq(messageRewardReceipts.userId, id)).run();
        db.delete(economyDailyEarnings).where(eq(economyDailyEarnings.userId, id)).run();
        db.delete(userInventory).where(eq(userInventory.userId, id)).run();
        db.delete(streaks).where(eq(streaks.userId, id)).run();
        db.delete(users).where(eq(users.userId, id)).run();
    }
    for (const id of itemIds.splice(0)) db.delete(shopItems).where(eq(shopItems.id, id)).run();
});
const quest = {
    type: QuestType.MESSAGE_COUNT,
    current: 0,
    goal: 20,
    description: 'Test',
    isCompleted: false,
};

describe('economy transactions', () => {
    test('a new user receives a persisted quest', async () => {
        const id = randomUUID();
        identifiers.push(id);
        const generated = await economy.getDailyQuest(id, client);
        expect(db.select().from(users).where(eq(users.userId, id)).get()!.dailyQuest).toEqual(
            generated,
        );
        expect(await economy.getDailyQuest(id, client)).toEqual(generated);
    });

    test('quest rollover uses Madrid dates and the full calendar year', async () => {
        const id = user();
        const now = new Date('2026-12-31T23:30:00Z');
        db.update(users)
            .set({
                dailyQuest: { ...quest, current: 17 },
                lastActivityDate: new Date('2026-12-31T00:00:00Z'),
            })
            .where(eq(users.userId, id))
            .run();
        expect((await economy.getDailyQuest(id, client, now)).current).toBe(0);
        db.update(users)
            .set({
                dailyQuest: { ...quest, current: 19 },
                lastActivityDate: new Date('2026-01-01T00:00:00Z'),
            })
            .where(eq(users.userId, id))
            .run();
        expect((await economy.getDailyQuest(id, client, now)).current).toBe(0);
    });

    test('competing progress increments are preserved and completion is reported once', async () => {
        const id = user();
        const now = new Date();
        db.update(users)
            .set({ dailyQuest: quest, lastActivityDate: now })
            .where(eq(users.userId, id))
            .run();
        const results = await Promise.all(
            Array.from({ length: 100 }, () =>
                economy.updateQuestProgress(id, QuestType.MESSAGE_COUNT, 1, undefined, now),
            ),
        );
        expect(results.filter((result) => result?.isCompleted)).toHaveLength(1);
        expect(
            (db.select().from(users).where(eq(users.userId, id)).get()!.dailyQuest as typeof quest)
                .current,
        ).toBe(20);
        const claims = await Promise.all(
            Array.from({ length: 10 }, () => economy.claimDaily(id, now)),
        );
        expect(claims.filter((claim) => claim.success)).toHaveLength(1);
        expect(await economy.getBalance(id)).toBe(100 + getDailyReward(0));
    });

    test('yesterday’s completed quest cannot be claimed today', async () => {
        const id = user();
        const now = new Date();
        db.update(users)
            .set({
                dailyQuest: { ...quest, isCompleted: true },
                lastActivityDate: new Date(now.getTime() - 2 * 86_400_000),
            })
            .where(eq(users.userId, id))
            .run();
        expect((await economy.claimDaily(id, now)).success).toBe(false);
    });

    test('database rejects unsafe credits and transfer rolls back both accounts', async () => {
        const sender = user();
        const receiver = user();
        db.update(users)
            .set({ points: Number.MAX_SAFE_INTEGER })
            .where(eq(users.userId, receiver))
            .run();
        await expect(economy.addBalance(receiver, 1)).rejects.toThrow();
        await expect(economy.transfer(sender, receiver, 10)).rejects.toThrow();
        expect(await economy.getBalance(sender)).toBe(100);
        expect(await economy.getBalance(receiver)).toBe(Number.MAX_SAFE_INTEGER);
        for (const invalid of [NaN, Infinity, -1, 0.5])
            expect(await economy.spendBalance(sender, invalid)).toBe(false);
    });

    test('a simultaneous message burst consumes one reward cooldown', async () => {
        const id = user();
        const message = {
            id: randomUUID(),
            createdAt: new Date(),
            author: { id, bot: false },
            guild: { id: 'guild' },
            guildId: 'guild',
            channelId: 'public-test',
            content: 'meaningful message',
            client,
            reply: async () => {},
        };
        await Promise.all(
            Array.from({ length: 100 }, () =>
                messageRewards.execute({ ...message, id: randomUUID() } as never),
            ),
        );
        const balance = await economy.getBalance(id);
        expect(balance).toBeGreaterThan(100);
        expect(balance).toBeLessThanOrEqual(100 + config.economy.messageRewards.max);
    });
});

describe('message reward retention', () => {
    const week = 7 * 86_400_000;
    const message = (id: string, sentAt: number, messageId = randomUUID()) =>
        ({
            id: messageId,
            author: { id, bot: false },
            content: 'Spaincraft',
            channelId: config.channels.streaks,
            guildId: 'guild',
            createdAt: new Date(sentAt),
            client,
        }) as never;

    test('pruned replays, malformed dates and excessive future drift cannot earn or check in', () => {
        const id = user();
        const now = Date.now();
        const clock = spyOn(Date, 'now').mockReturnValue(now);
        try {
            const cooldown = config.economy.messageRewards.cooldownSeconds * 1000;
            const old = now - week - cooldown - 60_001;
            const messageId = randomUUID();
            db.insert(messageRewardReceipts)
                .values({
                    messageId,
                    guildId: 'guild',
                    userId: id,
                    sentAt: old,
                    rewardEligible: true,
                })
                .run();
            expect(pruneMessageReceipts()).toBe(1);
            expect(applyMessage(message(id, old, messageId))).toBeUndefined();
            for (const time of [Number.NaN, 0, now - week - 1, now + 60_001])
                expect(applyMessage(message(id, time))).toBeUndefined();
            expect(
                db
                    .select()
                    .from(messageRewardReceipts)
                    .where(eq(messageRewardReceipts.userId, id))
                    .all(),
            ).toHaveLength(0);
            expect(db.select().from(streaks).where(eq(streaks.userId, id)).get()).toBeUndefined();
            expect(db.select().from(users).where(eq(users.userId, id)).get()?.points).toBe(100);
            expect(applyMessage(message(id, now + 60_000))?.streak?.streak).toBe(1);
        } finally {
            clock.mockRestore();
        }
    });

    test('pruning preserves the cooldown immediately before the oldest admissible message', () => {
        const id = user();
        const now = Date.now();
        const clock = spyOn(Date, 'now').mockReturnValue(now);
        try {
            const earliest = now - week;
            const cooldown = config.economy.messageRewards.cooldownSeconds * 1000;
            db.insert(messageRewardReceipts)
                .values({
                    messageId: randomUUID(),
                    guildId: 'guild',
                    userId: id,
                    sentAt: earliest - cooldown + 1,
                    rewardEligible: true,
                })
                .run();
            expect(pruneMessageReceipts()).toBe(0);
            const attempt = message(id, earliest);
            expect(applyMessage(attempt)?.streak?.streak).toBe(1);
            expect(applyMessage(attempt)).toBeUndefined();
            expect(db.select().from(users).where(eq(users.userId, id)).get()?.points).toBe(100);
            applyMessage(message(id, earliest + 1));
            expect(
                db.select().from(users).where(eq(users.userId, id)).get()?.points,
            ).toBeGreaterThan(100);
        } finally {
            clock.mockRestore();
        }
    });

    test('each pruning pass deletes at most 1,000 expired receipts', () => {
        const id = user();
        sqlite.run(
            `WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n<1001)
             INSERT INTO message_reward_receipts(message_id,guild_id,user_id,sent_at,reward_eligible)
             SELECT ? || n,'guild',?,1,0 FROM rows`,
            [id, id],
        );
        expect(pruneMessageReceipts()).toBe(1000);
        expect(pruneMessageReceipts()).toBe(1);
    });
});

describe('atomic streak check-ins', () => {
    test('recognizes the regular -ar conjugation with or without accents', () => {
        const endings = [
            'o as a amos áis an',
            'aba abas aba ábamos abais aban',
            'é aste ó amos asteis aron',
            'aré arás ará aremos aréis arán',
            'aría arías aría aríamos aríais arían',
            'e es e emos éis en',
            'ara aras ara áramos arais aran',
            'ase ases ase ásemos aseis asen',
            'are ares are áremos areis aren',
            'a á e emos ad en',
            'ar ando ado ada ados adas',
            'arlo ándoselo ádmelo aos émonos émoselo',
        ];
        for (const ending of new Set(endings.join(' ').split(' '))) {
            const form = `spaincrafte${ending}`;
            const unaccented = form.normalize('NFD').replace(/\u0301/gu, '');
            expect(matchesStreakTrigger(`¡${form}!`), form).toBe(true);
            expect(matchesStreakTrigger(unaccented.toUpperCase()), unaccented).toBe(true);
        }
    });

    test('the message transaction checks in for Spaincraft and its typos within longer words in the streaks channel', () => {
        const id = user();
        const message = {
            createdAt: new Date(),
            author: { id, bot: false },
            guildId: 'guild',
            channelId: config.channels.streaks,
            client,
        };
        for (const override of [
            { content: 'any sufficiently long message' },
            { content: 'snoojote' },
            { content: 'snoojotear' },
            { content: 'superminecraftilandia' },
            { content: 'spain craft' },
            { content: 'superspaincraftilandia', channelId: config.channels.main },
            { content: 'spaincraft', author: { id, bot: true } },
            { content: 'spaincraft', guildId: null },
        ]) {
            expect(
                applyMessage({ ...message, id: randomUUID(), ...override } as never)?.streak,
            ).toBeFalsy();
        }
        const checkIn = { ...message, id: randomUUID(), content: '¡Hola, SPAINCRAFT!' } as never;
        expect(applyMessage(checkIn)?.streak?.streak).toBe(1);
        expect(applyMessage(checkIn)).toBeUndefined();
        for (const content of [
            'Sapincraft',
            'spaincarft',
            'spaincrfat',
            'spaincratf',
            'spaincraf',
            '¡Vamos a spaincraftear!',
            'Mañana SPAINCRAFTEARÉ.',
            'Mañana spaincrafteare.',
            'spaincraftearé'.normalize('NFD'),
            'spaincrafteaba',
            'spaincrafteando',
            'spaincrafteasteis',
            'spaincraftearíamos',
            'spaincrafteéis',
            'spaincrafteásemos',
            'spaincraftearen',
            'spaincrafteadas',
            'spaincrafteádmelo',
            'spaincrafteándome',
            'spaincrafteandome',
            'spaincrafteémonos',
            'spaincraftiano',
            'spaincraftiana',
            'spaincraftianos',
            'spaincraftianas',
            'spainkrafteando',
            'sapincraftiana',
            'spincrafteaba',
            'spainncraftiana',
            'spaincrxfteando',
            'spainkraf',
            'superspaincraftilandia',
            '¡Bienvenidos a SuperSapincraftilandia!',
            'superspincraftilandia',
            'superspainncraftilandia',
            'superspaincrxftilandia',
            'spaincrafter',
            'myspaincraft',
            'espaíncraftiana',
            'spaincrafteando123',
            'spaincraftianoñ',
            'nick_spaincrafteaba',
        ]) {
            expect(
                applyMessage({
                    ...message,
                    id: randomUUID(),
                    content,
                    author: { id: user(), bot: false },
                } as never)?.streak?.streak,
            ).toBe(1);
        }
    });

    test('the first check-in names the streaks channel and reset time and announcements pluralize days', async () => {
        const id = user();
        const service = new StreakService();
        const notifications: string[] = [];
        const client = {
            channels: {
                cache: new Collection([
                    [
                        config.channels.bot,
                        { send: ({ content }: { content: string }) => notifications.push(content) },
                    ],
                ]),
            },
        } as unknown as DiscordBot;
        const message = {
            author: { id, toString: () => `<@${id}>` },
            react: async () => {},
        } as never;
        for (const day of [13, 14, 20]) {
            const result = service.recordCheckIn(id, new Date(`2026-11-${day}T13:00:00Z`));
            await service.notifyCheckIn(message, client, result);
        }

        expect(notifications).toHaveLength(3);
        expect(notifications[0]).toContain('**1 día**');
        expect(notifications[0]).toContain(
            `escribe **spaincraft** cada día en <#${config.channels.streaks}> a partir de las **14:00** (hora peninsular española)`,
        );
        expect(notifications[1]).toContain('2 días.');
        expect(notifications[2]).toContain('1 día.');
    });

    test('the grace period preserves a streak across a missed day until it expires', () => {
        const service = new StreakService();
        const onTime = user();
        const late = user();
        const lastCheckIn = new Date('2026-11-12T06:00:00Z');
        service.recordCheckIn(onTime, lastCheckIn);
        service.recordCheckIn(late, lastCheckIn);
        expect(service.recordCheckIn(onTime, new Date('2026-11-13T18:00:00Z'))?.streak).toBe(2);
        expect(service.recordCheckIn(late, new Date('2026-11-13T18:00:01Z'))?.streak).toBe(1);
    });

    test('check-ins cross 14:00, not midnight, including pre-change stored dates', async () => {
        const id = user();
        const service = new StreakService();
        // A midnight-based row from before deployment belongs to the previous streak day.
        db.insert(streaks)
            .values({
                userId: id,
                streak: 2,
                lastStreakDate: '2026-10-29',
                lastStreakAt: new Date('2026-10-29T09:00:00Z'),
            })
            .run();
        expect(service.recordCheckIn(id, new Date('2026-10-29T12:59:59Z'))).toBeNull();
        expect(service.recordCheckIn(id, new Date('2026-10-29T13:00:00Z'))?.streak).toBe(3);
        expect(service.recordCheckIn(id, new Date('2026-10-30T00:00:00Z'))).toBeNull();
        expect(service.recordCheckIn(id, new Date('2026-10-30T12:59:59Z'))).toBeNull();
        expect(service.recordCheckIn(id, new Date('2026-10-30T13:00:00Z'))?.streak).toBe(4);
    });

    const milestone = Object.keys(MILESTONE_BONUSES)
        .map(Number)
        .filter((day) => day > 1)
        .sort((a, b) => a - b)[0];
    test('concurrent check-ins award a milestone once', async () => {
        const id = user();
        const now = new Date('2026-05-20T12:00:00Z');
        const yesterday = new Date(now.getTime() - 86_400_000);
        db.insert(streaks)
            .values({
                userId: id,
                streak: milestone - 1,
                highestStreak: milestone - 1,
                lastStreakDate: getSpainDateKey(yesterday),
                lastStreakAt: yesterday,
                claimedMilestones: [],
            })
            .run();
        const service = new StreakService();
        const results = await Promise.all(
            Array.from({ length: 50 }, async () => service.recordCheckIn(id, now)),
        );
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(await economy.getBalance(id)).toBe(100 + MILESTONE_BONUSES[milestone]);
        expect((await service.getUserStreak(id))!.streak).toBe(milestone);
    });

    test('concurrent expired check-ins consume only one freeze', async () => {
        const id = user();
        const now = new Date('2026-05-20T12:00:00Z');
        db.insert(streaks)
            .values({
                userId: id,
                streak: 3,
                lastStreakDate: '2026-05-10',
                lastStreakAt: new Date('2026-05-10T12:00:00Z'),
            })
            .run();
        const item = db
            .insert(shopItems)
            .values({
                name: randomUUID(),
                description: 'freeze',
                price: 1,
                type: 'CONSUMABLE',
                value: 'STREAK_FREEZE',
            })
            .returning()
            .get();
        itemIds.push(item.id);
        db.insert(userInventory)
            .values([
                { userId: id, itemId: item.id },
                { userId: id, itemId: item.id },
            ])
            .run();
        const service = new StreakService();
        const results = await Promise.all(
            Array.from({ length: 30 }, async () => service.recordCheckIn(id, now)),
        );
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(results.find(Boolean)?.remainingFreezes).toBe(1);
        expect(await service.getStreakFreezeCount(id)).toBe(1);
        expect((await service.getUserStreak(id))!.streak).toBe(4);
        expect(service.recordCheckIn(id, new Date('2026-05-25T12:00:00Z'))?.remainingFreezes).toBe(
            0,
        );
    });

    test('failed milestone credit rolls back the streak and can be retried', async () => {
        const id = user();
        const now = new Date('2026-05-20T12:00:00Z');
        const yesterday = new Date(now.getTime() - 86_400_000);
        db.insert(streaks)
            .values({
                userId: id,
                streak: milestone - 1,
                lastStreakDate: getSpainDateKey(yesterday),
                lastStreakAt: yesterday,
            })
            .run();
        db.run(
            sql`CREATE TEMP TRIGGER fail_streak_credit BEFORE UPDATE OF points ON users BEGIN SELECT RAISE(FAIL, 'test credit failure'); END`,
        );
        const service = new StreakService();
        expect(() => service.recordCheckIn(id, now)).toThrow();
        expect((await service.getUserStreak(id))!.streak).toBe(milestone - 1);
        db.run(sql`DROP TRIGGER fail_streak_credit`);
        expect(service.recordCheckIn(id, now)?.streak).toBe(milestone);
        expect(await economy.getBalance(id)).toBe(100 + MILESTONE_BONUSES[milestone]);
    });
});
