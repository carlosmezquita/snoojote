import { and, eq, isNull, or, sql } from 'drizzle-orm';
import type { GuildMember } from 'discord.js';
import db, { sqlite } from '../../../database/db.js';
import { verificationCheckpoint, verificationJournal } from '../../../database/schema.js';
import type { VerificationState } from '../types/verification.js';

export function membershipKey(member: GuildMember) {
    return JSON.stringify([member.guild.id, member.id, member.joinedTimestamp]);
}

export function pendingMemberships() {
    return new Set(
        db
            .select({ key: verificationJournal.membership })
            .from(verificationJournal)
            .where(eq(verificationJournal.status, 'pending'))
            .all()
            .map((row) => row.key),
    );
}

export function discardVerification(key: string) {
    db.delete(verificationJournal).where(eq(verificationJournal.membership, key)).run();
}

export function readVerification(key: string) {
    return db
        .select()
        .from(verificationJournal)
        .where(eq(verificationJournal.membership, key))
        .get();
}

export function saveVerification(key: string, state?: VerificationState, completed = false) {
    const status = completed ? ('completed' as const) : ('pending' as const);
    const challenge = state
        ? JSON.stringify({
              guildId: state.guildId,
              manual: state.manual,
              channelId: state.channelId,
              mainMsgId: state.mainMsgId,
              challengeId: state.challengeId,
              answer: state.answer,
              expiresAt: state.expiresAt,
              attempts: state.attempts,
              warningMsgId: state.warningMsgId,
          })
        : null;
    db.insert(verificationJournal)
        .values({ membership: key, status, challenge })
        .onConflictDoUpdate({ target: verificationJournal.membership, set: { status, challenge } })
        .run();
}

export function lastObserved(guildId: string) {
    return db
        .select()
        .from(verificationCheckpoint)
        .where(eq(verificationCheckpoint.guildId, guildId))
        .get()?.observedAt;
}

export function checkpoint(guildId: string, observedAt: number) {
    db.insert(verificationCheckpoint)
        .values({ guildId, observedAt })
        .onConflictDoUpdate({ target: verificationCheckpoint.guildId, set: { observedAt } })
        .run();
}

export function reserveVerification(key: string) {
    return (
        db
            .insert(verificationJournal)
            .values({ membership: key, status: 'pending' })
            .onConflictDoNothing()
            .returning({ key: verificationJournal.membership })
            .get() !== undefined
    );
}

// A manual reservation stores the actor before adding the role or creating a channel.
const unstarted = and(
    eq(verificationJournal.status, 'pending'),
    or(
        isNull(verificationJournal.challenge),
        sql`json_extract(${verificationJournal.challenge}, '$.channelId') = ''`,
    ),
);

export function unstartedMemberships() {
    return db
        .select({ key: verificationJournal.membership })
        .from(verificationJournal)
        .where(unstarted)
        .all();
}
// Use the membership primary key for a prefix range instead of scanning
// every verification in the server whenever any user leaves.
export function pendingKeysFor(ids: string[], after = '', limit = -1) {
    const prefix = JSON.stringify(ids).slice(0, -1) + ',';
    return sqlite
        .query<{ membership: string }, [string, string, string, number]>(
            `SELECT membership FROM verification_journal
             WHERE membership >= ? AND membership < ? AND membership > ? AND status='pending'
             ORDER BY membership LIMIT ?`,
        )
        .all(prefix, prefix + '\uffff', after, limit)
        .map((row) => row.membership);
}

export function forgetDeparted(key: string, challenge: string | null, userId: string) {
    // Both gateway processes can receive the same removal. Fence the REST
    // result against a completed answer, a replacement challenge or active work.
    return (
        sqlite.run(
            `DELETE FROM verification_journal
         WHERE membership=? AND status='pending' AND challenge IS ?
           AND NOT EXISTS (SELECT 1 FROM gateway_work WHERE resource=? AND finished=0)`,
            [key, challenge, 'verify:' + userId],
        ).changes === 1
    );
}

export function channelInUse(channelId: string) {
    return !!sqlite
        .query(
            `SELECT 1 FROM verification_journal WHERE status='pending'
         AND json_extract(challenge, '$.channelId')=? LIMIT 1`,
        )
        .get(channelId);
}

// A leave can finish while Discord is creating the channel or sending the CAPTCHA.
// Never upsert a removed reservation or overwrite another process's challenge.
export function publishChallenge(key: string, reserved: string | null, state: VerificationState) {
    return sqlite
        .transaction(() => {
            const row = readVerification(key);
            if (row?.status !== 'pending' || row.challenge !== reserved) return false;
            saveVerification(key, state);
            return true;
        })
        .immediate();
}

export function claimAnswer(membership: string, id: string) {
    return (
        sqlite.run(
            "UPDATE verification_journal SET challenge=json_set(challenge,'$.challengeId','') WHERE membership=? AND status='pending' AND json_extract(challenge,'$.challengeId')=?",
            [membership, id],
        ).changes === 1
    );
}
