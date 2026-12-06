import {
    sqliteTable,
    integer,
    text,
    index,
    uniqueIndex,
    real,
    check,
} from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

export const tickets = sqliteTable(
    'tickets',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        channelId: text('channel_id').notNull(),
        guildId: text('guild_id'),
        userId: text('user_id').notNull(),
        optionId: text('option_id'),
        status: text('status').default('open').notNull(),
        createdAt: integer('created_at', { mode: 'timestamp' })
            .default(sql`(unixepoch())`)
            .notNull(),
        firstResponseAt: integer('first_response_at', { mode: 'timestamp' }),
        firstResponseBy: text('first_response_by'),
        // The initial wait ends once. Reopening does not turn a cancellation into a response.
        waitOutcome: text('wait_outcome', {
            enum: [
                'responded',
                'requester_closed',
                'staff_closed',
                'closed_unknown',
                'deleted',
                'requester_unavailable',
            ],
        }),
        waitEndedAt: integer('wait_ended_at', { mode: 'timestamp' }),
        // Current observed membership state, independent of the initial wait outcome.
        // Discord membership join time (milliseconds), used to order both Gateway streams.
        requesterMembershipSince: integer('requester_membership_since'),
        requesterUnavailableAt: integer('requester_unavailable_at', { mode: 'timestamp' }),
        closedAt: integer('closed_at', { mode: 'timestamp' }),
        closedBy: text('closed_by'),
        closeReason: text('close_reason'),
        deletedAt: integer('deleted_at', { mode: 'timestamp' }),
        claimedBy: text('claimed_by'),
        staffOnlineAtCreation: integer('staff_online_at_creation'),
        staffCapacityAtCreation: real('staff_capacity_at_creation'),
        openTicketsAtCreation: integer('open_tickets_at_creation'),
        unansweredTicketsAtCreation: integer('unanswered_tickets_at_creation'),
    },
    (table) => ({
        // Optimizes ticket closure and lookup by channel
        channelIdIdx: index('tickets_channel_id_idx').on(table.channelId),
        // Optimizes finding open tickets for a user
        userStatusIdx: index('tickets_user_status_idx').on(table.userId, table.status),
        answeredCreatedIdx: index('tickets_answered_created_idx')
            .on(table.createdAt)
            .where(sql`${table.firstResponseAt} IS NOT NULL`),
        firstResponseIdx: index('tickets_first_response_idx').on(table.firstResponseAt),
    }),
);

// Only closed tickets need a receipt. Do not copy ticket content or signed URLs into SQLite.
export const ticketArchiveReceipts = sqliteTable('ticket_archive_receipts', {
    ticketId: integer('ticket_id')
        .primaryKey()
        .references(() => tickets.id, { onDelete: 'cascade' }),
    fingerprint: text('fingerprint').notNull(),
    noticeId: text('notice_id'),
    archiveChannelId: text('archive_channel_id').notNull(),
    files: text('files', { mode: 'json' })
        .$type<{ messageId: string; attachmentId: string }[]>()
        .notNull(),
});

export const ticketStaffActivity = sqliteTable(
    'ticket_staff_activity',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        ticketId: integer('ticket_id')
            .references(() => tickets.id, { onDelete: 'cascade' })
            .notNull(),
        staffId: text('staff_id').notNull(),
        action: text('action').notNull(),
        messageId: text('message_id'),
        occurredAt: integer('occurred_at', { mode: 'timestamp' })
            .default(sql`(unixepoch())`)
            .notNull(),
        responseTimeMs: integer('response_time_ms'),
    },
    (table) => ({
        ticketOccurredAtIdx: index('ticket_staff_activity_ticket_occurred_at_idx').on(
            table.ticketId,
            table.occurredAt,
        ),
        staffOccurredAtIdx: index('ticket_staff_activity_staff_occurred_at_idx').on(
            table.staffId,
            table.occurredAt,
        ),
    }),
);

export const ticketWaitEstimateSnapshots = sqliteTable(
    'ticket_wait_estimate_snapshots',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        ticketId: integer('ticket_id')
            .references(() => tickets.id, { onDelete: 'cascade' })
            .notNull(),
        modelVersion: text('model_version').notNull(),
        estimatedMs: integer('estimated_ms').notNull(),
        factorDetails: text('factor_details', { mode: 'json' }).notNull(),
        createdAt: integer('created_at', { mode: 'timestamp' })
            .default(sql`(unixepoch())`)
            .notNull(),
    },
    (table) => ({
        ticketCreatedAtIdx: index('ticket_wait_estimate_snapshots_ticket_created_at_idx').on(
            table.ticketId,
            table.createdAt,
        ),
    }),
);

export const streaks = sqliteTable('streaks', {
    userId: text('user_id').primaryKey(),
    streak: integer('streak').default(0).notNull(),
    highestStreak: integer('highest_streak').default(0).notNull(),
    lastStreakDate: text('last_streak_date'),
    lastStreakAt: integer('last_streak_at', { mode: 'timestamp' }),
    claimedMilestones: text('claimed_milestones', { mode: 'json' }).default(sql`'[]'`),
});

export const users = sqliteTable(
    'users',
    {
        userId: text('user_id').primaryKey(),
        points: integer('points').default(0).notNull(),
        level: integer('level').default(1).notNull(),
        dailyQuest: text('daily_quest', { mode: 'json' }), // Stores QuestData
        lastDaily: integer('last_daily', { mode: 'timestamp' }),
        lastActivityDate: integer('last_activity_date', { mode: 'timestamp' }),
    },
    (table) => [
        check(
            'users_points_safe_integer',
            sql`typeof(${table.points}) = 'integer' AND ${table.points} BETWEEN 0 AND 9007199254740991`,
        ),
    ],
);

export const economyDailyEarnings = sqliteTable(
    'economy_daily_earnings',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        userId: text('user_id').notNull(),
        dateKey: text('date_key').notNull(),
        source: text('source').notNull(),
        amount: integer('amount').default(0).notNull(),
    },
    (table) => ({
        userDateSourceIdx: uniqueIndex('economy_daily_user_date_source_idx').on(
            table.userId,
            table.dateKey,
            table.source,
        ),
    }),
);

export const dailyWordCache = sqliteTable('daily_word_cache', {
    dateKey: text('date_key').primaryKey(),
    status: text('status').default('pending').notNull(),
    word: text('word'),
    definitionData: text('definition_data', { mode: 'json' }),
    attempts: integer('attempts').default(0).notNull(),
    firstAttemptAt: integer('first_attempt_at', { mode: 'timestamp' }),
    lastAttemptAt: integer('last_attempt_at', { mode: 'timestamp' }),
    nextAttemptAt: integer('next_attempt_at', { mode: 'timestamp' }),
    preparedAt: integer('prepared_at', { mode: 'timestamp' }),
    postedAt: integer('posted_at', { mode: 'timestamp' }),
    lastError: text('last_error'),
});

export const starboardMessages = sqliteTable(
    'starboard_messages',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        originalMessageId: text('original_message_id').notNull(),
        originalChannelId: text('original_channel_id').notNull(),
        starboardMessageId: text('starboard_message_id'),
    },
    (table) => ({
        // Optimizes checking if a message is already on the starboard
        originalMessageIdIdx: index('starboard_original_message_id_idx').on(
            table.originalMessageId,
        ),
    }),
);

export const shopItems = sqliteTable('shop_items', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    name: text('name').notNull(),
    description: text('description').notNull(),
    price: integer('price').notNull(),
    type: text('type').notNull(), // 'ROLE' or 'COLLECTIBLE'
    value: text('value').notNull(), // Role ID or Image URL
    emoji: text('emoji'), // Display Emoji
});

export const userInventory = sqliteTable(
    'user_inventory',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        userId: text('user_id').notNull(),
        itemId: integer('item_id')
            .references(() => shopItems.id, { onDelete: 'cascade' })
            .notNull(),
        acquiredAt: integer('acquired_at', { mode: 'timestamp' })
            .default(sql`(unixepoch())`)
            .notNull(),
    },
    (table) => ({
        // Optimizes checking if a user owns a specific item
        userItemIdx: index('inventory_user_item_idx').on(table.userId, table.itemId),
    }),
);

// A pending purchase blocks another debit until it is completed or refunded.
// No FK to the catalog: recovery must survive an item being removed from config.
export const shopPurchases = sqliteTable(
    'shop_purchases',
    {
        id: text('id').primaryKey(),
        userId: text('user_id').notNull(),
        guildId: text('guild_id').notNull(),
        itemId: integer('item_id').notNull(),
        price: integer('price').notNull(),
        roleId: text('role_id'),
        roleWasOwned: integer('role_was_owned', { mode: 'boolean' }).default(false).notNull(),
        status: text('status', { enum: ['pending', 'completed', 'refunded'] })
            .default('pending')
            .notNull(),
        lastError: text('last_error'),
        createdAt: integer('created_at', { mode: 'timestamp' })
            .default(sql`(unixepoch())`)
            .notNull(),
    },
    (table) => ({
        pendingUserIdx: uniqueIndex('shop_purchase_pending_user_idx')
            .on(table.userId)
            .where(sql`${table.status} = 'pending'`),
    }),
);

export const verificationJournal = sqliteTable('verification_journal', {
    membership: text('membership').primaryKey(),
    status: text('status', { enum: ['pending', 'completed'] }).notNull(),
    challenge: text('challenge'),
});

export const verificationCheckpoint = sqliteTable('verification_checkpoint', {
    guildId: text('guild_id').primaryKey(),
    observedAt: integer('observed_at').notNull(),
});

export const linkSpamEvents = sqliteTable(
    'link_spam_events',
    {
        messageId: text('message_id').primaryKey(),
        guildId: text('guild_id').notNull(),
        userId: text('user_id').notNull(),
        channelId: text('channel_id').notNull(),
        observedAt: integer('observed_at').notNull(),
        windowStart: integer('window_start').notNull(),
        count: integer('count').notNull(),
        required: integer('required').notNull(),
        claimed: integer('claimed').notNull().default(0),
        finished: integer('finished').notNull().default(0),
        done: integer('done').notNull().default(0),
    },
    (t) => ({
        memberWindow: index('link_spam_member_window').on(
            t.guildId,
            t.userId,
            t.windowStart,
            t.count,
        ),
        pending: index('link_spam_pending').on(t.done, t.observedAt),
    }),
);

export const messageRewardReceipts = sqliteTable(
    'message_reward_receipts',
    {
        messageId: text('message_id').primaryKey(),
        guildId: text('guild_id').notNull(),
        userId: text('user_id').notNull(),
        sentAt: integer('sent_at').notNull(),
        rewardEligible: integer('reward_eligible', { mode: 'boolean' }).notNull(),
    },
    (t) => ({
        cooldown: index('message_reward_cooldown')
            .on(t.guildId, t.userId, t.sentAt)
            .where(sql`${t.rewardEligible} = 1`),
    }),
);

export const voiceSessions = sqliteTable(
    'voice_sessions',
    {
        guildId: text('guild_id').notNull(),
        userId: text('user_id').notNull(),
        channelId: text('channel_id'),
        sessionId: text('session_id'),
        cursor: integer('cursor').notNull(),
        confirmedAt: integer('confirmed_at').notNull(),
        revision: integer('revision').notNull(),
    },
    (t) => [uniqueIndex('voice_membership').on(t.guildId, t.userId)],
);

export const gatewayWork = sqliteTable(
    'gateway_work',
    {
        key: text('key').primaryKey(),
        owner: text('owner').notNull(),
        resource: text('resource'),
        started: integer('started').notNull(),
        finished: integer('finished').notNull().default(0),
    },
    (t) => [index('gateway_work_drain').on(t.owner, t.finished)],
);
export const gatewayDrain = sqliteTable('gateway_drain', { owner: text('owner').primaryKey() });
export const starboardRefresh = sqliteTable('starboard_refresh', {
    messageId: text('message_id').primaryKey(),
    channelId: text('channel_id').notNull(),
    revision: integer('revision').notNull(),
    due: integer('due').notNull(),
});

export const shopConfirmations = sqliteTable('shop_confirmations', {
    id: text('id').primaryKey(),
    guildId: text('guild_id').notNull(),
    userId: text('user_id').notNull(),
    itemName: text('item_name').notNull(),
    price: integer('price').notNull(),
    expires: integer('expires').notNull(),
});
export const inviteBaselines = sqliteTable('invite_baselines', {
    guildId: text('guild_id').primaryKey(),
    uses: text('uses').notNull(),
});
