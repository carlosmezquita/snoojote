import { config } from '../../../config.js';
import { sqlite } from '../../../database/db.js';

const replayWindow = 7 * 86_400_000;
const clockSkew = 60_000;

export function acceptsMessageTime(sentAt: number, now = Date.now()) {
    return (
        Number.isSafeInteger(sentAt) &&
        sentAt > 0 &&
        sentAt >= now - replayWindow &&
        sentAt <= now + clockSkew
    );
}

export function pruneMessageReceipts(now = Date.now()) {
    // The oldest admissible message can still fall inside a previous reward's
    // cooldown. Keep that history, plus a margin for clock differences.
    const cooldown = config.economy.messageRewards.cooldownSeconds * 1000;
    const cutoff = now - replayWindow - cooldown - clockSkew;
    return sqlite.run(
        'DELETE FROM message_reward_receipts WHERE rowid IN (SELECT rowid FROM message_reward_receipts WHERE sent_at < ? LIMIT 1000)',
        [cutoff],
    ).changes;
}
