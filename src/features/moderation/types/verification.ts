export interface VerificationState {
    membership?: string;
    // null is an automatic join. Older journal entries have no provenance.
    manual?: { actorId: string; joinedTimestamp: number } | null;
    guildId: string;
    challengeId: string;
    answer: string;
    expiresAt: number;
    processing: boolean;
    attempts: number;
    channelId: string;
    mainMsgId: string;
    warningMsgId: string | null;
    timeouts: NodeJS.Timeout[];
}
