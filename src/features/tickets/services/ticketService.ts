import { isWorking, receiver } from '../../../core/restartDispatch.js';
import {
    ActionRowBuilder,
    AttachmentBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    type Guild,
    type Message,
    PermissionFlagsBits,
    type TextChannel,
    type User,
    OverwriteType,
} from 'discord.js';
import { and, count, eq, inArray, isNull, or } from 'drizzle-orm';
import db, { sqlite } from '../../../database/db.js';
import { tickets, ticketArchiveReceipts } from '../../../database/schema.js';
import { config } from '../../../config.js';
import { createEmbed, Colors } from '../../../shared/utils/embeds.js';
import { DMService } from '../../../shared/services/DMService.js';
import { type TicketOptionConfig } from '../config/TicketConfig.js';
import logger from '../../../utils/logger.js';
import { formatDuration } from './waitTimeEstimator.js';
import { getTicketStaffRoleIds } from '../utils/ticketStaff.js';
import { archiveProblem } from '../utils/archivePolicy.js';
import { createHash, randomUUID, type Hash } from 'crypto';
import responseTimeService from './responseTimeService.js';
import { SerialQueue } from '../../../shared/services/SerialQueue.js';
import { finishInitialWait, preserveLegacyWaitBoundary } from './ticketWaitLifecycle.js';
import {
    archiveAttachmentByteLimit,
    archiveAttachmentLimit,
    archiveFilename,
    downloadAttachment,
    fetchAttachment,
    prepareScreenshots,
    TicketAttachmentError,
    validateAttachment,
    withAttachmentTransfer,
    type AttachmentFetcher,
    type TicketAttachment,
} from './ticketAttachments.js';

// Shared across service instances; lifecycle operations must not interleave Discord side effects.
const lifecycle = new SerialQueue();
const transcriptByteLimit = 8 * 1024 * 1024;
const transcriptPageLimit = 100;

type TicketRecord = typeof tickets.$inferSelect;
type ArchiveReceipt = typeof ticketArchiveReceipts.$inferSelect;
type TranscriptAttachment = { messageId: string; attachment: TicketAttachment };

// Discord also refreshes attachment signatures inside embed image URLs.
function stableEmbedField(key: string, value: unknown) {
    if (
        typeof value !== 'string' ||
        !['url', 'proxy_url', 'icon_url', 'proxy_icon_url'].includes(key) ||
        !/^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\/(ephemeral-)?attachments\//.test(
            value,
        )
    )
        return value;
    const url = new URL(value);
    for (const name of ['ex', 'is', 'hm']) url.searchParams.delete(name);
    return url.href;
}

type ResponseTimes = Pick<
    typeof responseTimeService,
    | 'getStaffCapacity'
    | 'getOpenTicketCount'
    | 'getUnansweredQueueLength'
    | 'createEstimate'
    | 'recordEstimateSnapshot'
>;

export class TicketRateLimitError extends Error {
    constructor() {
        super('Has alcanzado el límite de creación de tickets por hora. Inténtalo más tarde.');
    }
}

export class TicketService {
    private readonly creating = new Set<number>();
    constructor(
        private readonly responseTimes: ResponseTimes = responseTimeService,
        private readonly attachmentFetcher: AttachmentFetcher = fetchAttachment,
    ) {}

    async createTicket(
        user: User,
        guild: Guild,
        option: TicketOptionConfig,
        modalData: { question: string; answer: string }[],
        screenshots: readonly TicketAttachment[] = [],
    ): Promise<TextChannel | null> {
        const create = () => this.create(user, guild, option, modalData, screenshots);
        return screenshots.length ? withAttachmentTransfer(create) : create();
    }

    private async create(
        user: User,
        guild: Guild,
        option: TicketOptionConfig,
        modalData: { question: string; answer: string }[],
        screenshots: readonly TicketAttachment[],
    ): Promise<TextChannel | null> {
        // Reserve synchronously in SQLite before the first Discord request.
        const reservation = db.transaction(
            (tx) => {
                const existing = tx
                    .select({ value: count() })
                    .from(tickets)
                    .where(
                        and(
                            eq(tickets.userId, user.id),
                            inArray(tickets.status, ['open', 'creating', 'creation_failed']),
                        ),
                    )
                    .get();
                if ((existing?.value ?? 0) >= config.tickets.maxOpenPerUser) return null;
                // Keep the attempt even if Discord fails and rollback removes the ticket.
                const now = Date.now();
                const resource = 'ticket-attempt:' + guild.id + ':' + user.id;
                const attempts = sqlite
                    .query<{ n: number }, [string, number]>(
                        'SELECT count(*) AS n FROM gateway_work WHERE resource=? AND started>?',
                    )
                    .get(resource, now - 3_600_000)!;
                if (attempts.n >= config.tickets.maxCreationsPerHour)
                    throw new TicketRateLimitError();
                sqlite.run(
                    'INSERT INTO gateway_work(key,owner,resource,started,finished) VALUES(?,?,?,?,1)',
                    ['ticket-attempt:' + randomUUID(), receiver, resource, now],
                );
                return tx
                    .insert(tickets)
                    .values({
                        channelId: `pending:${randomUUID()}`,
                        guildId: guild.id,
                        userId: user.id,
                        requesterMembershipSince: guild.members?.cache?.get(user.id)
                            ?.joinedTimestamp,
                        optionId: option.id,
                        status: 'creating',
                    })
                    .returning()
                    .get();
            },
            { behavior: 'immediate' },
        );
        if (!reservation) return null;
        this.creating.add(reservation.id);
        let channel: TextChannel | undefined;
        try {
            const screenshotFiles = await prepareScreenshots(screenshots, this.attachmentFetcher);
            const channelName = `${option.channelPrefix}${user.username.substring(0, 10)}`;

            const permissionOverwrites: any[] = [
                {
                    id: guild.id,
                    type: OverwriteType.Role,
                    deny: [PermissionFlagsBits.ViewChannel],
                },
                {
                    id: user.id,
                    type: OverwriteType.Member,
                    allow: [
                        PermissionFlagsBits.ViewChannel,
                        PermissionFlagsBits.SendMessages,
                        PermissionFlagsBits.AttachFiles,
                    ],
                },
                {
                    id: guild.client.user!.id,
                    type: OverwriteType.Member,
                    allow: [
                        PermissionFlagsBits.ViewChannel,
                        PermissionFlagsBits.SendMessages,
                        PermissionFlagsBits.ManageChannels,
                        PermissionFlagsBits.AttachFiles,
                        PermissionFlagsBits.ReadMessageHistory,
                    ],
                },
            ];

            for (const roleId of getTicketStaffRoleIds(option.adminRoles || [])) {
                permissionOverwrites.push({
                    id: roleId,
                    type: OverwriteType.Role,
                    allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
                });
            }

            channel = await guild.channels.create({
                name: channelName,
                topic: `snoojote-ticket:${reservation.id}`,
                type: ChannelType.GuildText,
                parent: option.categoryId || config.channels.ticketCategory || undefined,
                permissionOverwrites,
            });

            db.update(tickets)
                .set({ channelId: channel.id })
                .where(eq(tickets.id, reservation.id))
                .run();
            const responseTimeService = this.responseTimes;
            const staffCapacity = await responseTimeService.getStaffCapacity(guild, {
                forceRefresh: true,
            });
            const staffOnlineAtCreation = staffCapacity.activeCount;
            const staffCapacityAtCreation = staffCapacity.weightedCapacity;
            const openTicketsAtCreation = await responseTimeService.getOpenTicketCount(
                guild.id,
                reservation.id,
            );
            const unansweredQueueLength = await responseTimeService.getUnansweredQueueLength(
                guild.id,
                reservation.id,
            );
            const estimateResult = await responseTimeService.createEstimate(
                guild,
                unansweredQueueLength,
            );

            await db
                .update(tickets)
                .set({
                    staffOnlineAtCreation,
                    staffCapacityAtCreation,
                    openTicketsAtCreation,
                    unansweredTicketsAtCreation: unansweredQueueLength,
                })
                .where(eq(tickets.id, reservation.id));
            logger.info('Ticket channel created', {
                userId: user.id,
                guildId: guild.id,
                channelId: channel.id,
                optionId: option.id,
                staffOnlineAtCreation,
                staffCapacityAtCreation,
                openTicketsAtCreation,
                estimatedWaitMs: estimateResult.estimatedMs,
            });

            const estimate = formatDuration(estimateResult.estimatedMs);
            const current = await this.getTicketByChannel(channel.id);
            const showEstimate = !current?.firstResponseAt && !current?.waitOutcome;
            const waitMessage = showEstimate
                ? `**Estimación orientativa de primera respuesta:** ${estimate}\n` +
                  '*El equipo es voluntario; puede tardar más. No es un plazo garantizado.*\n\n'
                : '';

            const embed = createEmbed(
                option.openMessage || `Ticket de ${user.username}`,
                option.ticketWelcomeMessage +
                    '\n\n' +
                    waitMessage +
                    modalData.map((d) => `**${d.question}**\n${d.answer}`).join('\n\n') +
                    '\n\nEscribe en este canal para hablar con el equipo. Usa «Cerrar solicitud» solo cuando ya no necesites ayuda.',
                Colors.Info,
            );

            if (option.thumbnailUrl) embed.setThumbnail(option.thumbnailUrl);
            if (option.imageUrl) embed.setImage(option.imageUrl);

            let content = `<@${user.id}>`;
            if (option.pingHere) content += ' @here';
            if (option.pingEveryone) content += ' @everyone';
            if (option.pingCustomRoleId) content += ` <@&${option.pingCustomRoleId}>`;

            const issuedAt = new Date();
            const welcome = await channel.send({
                content,
                allowedMentions: {
                    users: [user.id],
                    roles: option.pingCustomRoleId ? [option.pingCustomRoleId] : [],
                    parse: option.pingHere || option.pingEveryone ? ['everyone'] : [],
                },
                embeds: [embed],
                components: [this.openTicketControls()],
            });
            if (screenshotFiles.length) {
                await channel.send({
                    content: '**Capturas de pantalla / Screenshots**',
                    allowedMentions: { parse: [] },
                    files: screenshotFiles,
                });
            }
            if (option.id === 'spam' && screenshotFiles.length === 0) {
                await channel.send({
                    content:
                        'Si tienes capturas de pantalla, te agradeceríamos que las compartieras en este canal para ayudarnos a gestionar tu reporte.\n\n' +
                        'If you have screenshots, we would appreciate it if you could share them in this channel to help us handle your report.',
                    allowedMentions: { parse: [] },
                });
            }
            if (showEstimate)
                await responseTimeService.recordEstimateSnapshot(
                    reservation.id,
                    estimateResult,
                    welcome?.createdAt ?? issuedAt,
                );

            if (option.enableDmOnOpen) {
                await DMService.sendNeutral(
                    user,
                    'Ticket Created / Ticket Creado',
                    `Your ticket has been created in **${guild.name}**.\nSu ticket ha sido creado en **${guild.name}**.\n\n${channel.toString()}`,
                );
            }

            await db.update(tickets).set({ status: 'open' }).where(eq(tickets.id, reservation.id));
            return channel;
        } catch (error) {
            await this.cleanupIncompleteTicket(reservation, guild, channel);

            logger.error('Failed to create ticket', {
                userId: user.id,
                guildId: guild.id,
                optionId: option.id,
                error,
            });
            throw error;
        } finally {
            this.creating.delete(reservation.id);
        }
    }

    async getTicketByChannel(channelId: string): Promise<TicketRecord | undefined> {
        return await db.select().from(tickets).where(eq(tickets.channelId, channelId)).get();
    }

    async claimTicket(
        channel: TextChannel,
        claimer: User,
    ): Promise<{ success: boolean; message: string }> {
        const ticket = await this.requireTicket(channel);
        if (ticket.claimedBy && ticket.claimedBy !== claimer.id) {
            return {
                success: false,
                message: `Este ticket ya está reclamado por <@${ticket.claimedBy}>.`,
            };
        }

        const claimed = await db
            .update(tickets)
            .set({ claimedBy: claimer.id })
            .where(
                and(
                    eq(tickets.id, ticket.id),
                    or(isNull(tickets.claimedBy), eq(tickets.claimedBy, claimer.id)),
                ),
            )
            .returning()
            .get();
        if (!claimed)
            return { success: false, message: 'Otro miembro ya ha reclamado este ticket.' };

        await channel.send(`📌 Ticket reclamado por ${claimer.toString()}.`);
        return { success: true, message: 'Ticket reclamado.' };
    }

    async unclaimTicket(
        channel: TextChannel,
        actor: User,
    ): Promise<{ success: boolean; message: string }> {
        await this.requireTicket(channel);
        await db.update(tickets).set({ claimedBy: null }).where(eq(tickets.channelId, channel.id));

        await channel.send(`📌 Ticket liberado por ${actor.toString()}.`);
        return { success: true, message: 'Ticket liberado.' };
    }

    private async setParticipant(channel: TextChannel, user: User, allow: boolean) {
        await this.requireTicket(channel);
        const current = await channel.fetch(true);
        const existing = current.permissionOverwrites.cache.get(user.id);
        if (existing && existing.type !== OverwriteType.Member)
            throw new Error('Conflicting ticket role overwrite');
        await current.permissionOverwrites.edit(
            user.id,
            {
                ViewChannel: allow,
                SendMessages: allow,
                AttachFiles: allow,
            },
            { type: OverwriteType.Member },
        );
    }

    async addUser(channel: TextChannel, user: User, actor: User): Promise<void> {
        await this.setParticipant(channel, user, true);
        await channel.send(`➕ ${actor.toString()} añadió a ${user.toString()} al ticket.`);
    }

    async removeUser(channel: TextChannel, user: User, actor: User): Promise<void> {
        await this.setParticipant(channel, user, false);
        await channel.send(`➖ ${actor.toString()} retiró a ${user.toString()} del ticket.`);
    }

    private async setRequesterWriting(channel: TextChannel, userId: string, enabled: boolean) {
        // Discord replaces the entire overwrite. Merge against current grants, never a stale
        // pre-removal view. Only an explicit staff add can restore a removed requester.
        const current = await channel.fetch(true);
        const grant = current.permissionOverwrites.cache.get(userId);
        if (
            grant?.type !== OverwriteType.Member ||
            !grant.allow.has(PermissionFlagsBits.ViewChannel, false) ||
            grant.deny.has(PermissionFlagsBits.ViewChannel, false)
        )
            return;
        await current.permissionOverwrites.edit(
            userId,
            { SendMessages: enabled, AttachFiles: enabled },
            { type: OverwriteType.Member },
        );
    }

    async closeTicket(
        channel: TextChannel,
        closer: User,
        reason: string = 'No reason provided.',
    ): Promise<void> {
        return lifecycle.run(channel.id, () => this.close(channel, closer, reason));
    }

    private async close(channel: TextChannel, closer: User, reason: string): Promise<void> {
        const ticket = await this.requireTicket(channel);
        if (ticket.status === 'closed') return;
        // A failed or oversized export must leave the ticket open and recoverable.
        const attachments = new Map<string, TranscriptAttachment>();
        const { text, fingerprint } = await this.buildTranscript(channel, attachments);
        const archive = await this.sendTranscriptToLog(
            channel,
            ticket,
            closer,
            reason,
            text,
            attachments,
        );
        await this.setRequesterWriting(channel, ticket.userId, false);
        const closedAt = new Date();
        db.transaction((tx) => {
            const receipt = { ticketId: ticket.id, fingerprint, noticeId: null, ...archive };
            tx.insert(ticketArchiveReceipts)
                .values(receipt)
                .onConflictDoUpdate({ target: ticketArchiveReceipts.ticketId, set: receipt })
                .run();
            tx.update(tickets)
                .set({
                    status: 'closed',
                    closedAt,
                    closedBy: closer.id,
                    closeReason: reason,
                })
                .where(eq(tickets.channelId, channel.id))
                .run();
            finishInitialWait(
                ticket.id,
                closer.id === ticket.userId ? 'requester_closed' : 'staff_closed',
                closedAt,
                tx,
            );
        });

        const notice = await channel.send({
            content: `🔒 Ticket cerrado por ${closer.toString()}.\n**Motivo:** ${reason}`,
            allowedMentions: { parse: [] },
            components: [this.closedTicketControls()],
        });
        db.update(ticketArchiveReceipts)
            .set({ noticeId: notice.id })
            .where(eq(ticketArchiveReceipts.ticketId, ticket.id))
            .run();
    }

    async reopenTicket(channel: TextChannel, actor: User): Promise<void> {
        return lifecycle.run(channel.id, () => this.reopen(channel, actor));
    }

    private async reopen(channel: TextChannel, actor: User): Promise<void> {
        const ticket = await this.requireTicket(channel);
        if (ticket.status === 'open') return;

        db.transaction((tx) => {
            const current = tx.select().from(tickets).where(eq(tickets.id, ticket.id)).get();
            if (!current || !['open', 'closed'].includes(current.status))
                throw new Error('Ticket is not active');
            if (current.status === 'closed') {
                const occupied = tx
                    .select({ value: count() })
                    .from(tickets)
                    .where(
                        and(
                            eq(tickets.userId, ticket.userId),
                            inArray(tickets.status, ['open', 'creating', 'creation_failed']),
                        ),
                    )
                    .get();
                if ((occupied?.value ?? 0) >= config.tickets.maxOpenPerUser) {
                    throw new Error('Open ticket limit reached');
                }
                preserveLegacyWaitBoundary(current, tx);
            }
            tx.update(tickets)
                .set({
                    status: 'open',
                    closedAt: null,
                    closedBy: null,
                    closeReason: null,
                    deletedAt: null,
                })
                .where(eq(tickets.id, ticket.id))
                .run();
        });

        await this.setRequesterWriting(channel, ticket.userId, true).catch((error) => {
            db.update(tickets)
                .set({
                    status: ticket.status,
                    closedAt: ticket.closedAt,
                    closedBy: ticket.closedBy,
                    closeReason: ticket.closeReason,
                    deletedAt: ticket.deletedAt,
                })
                .where(eq(tickets.id, ticket.id))
                .run();
            throw error;
        });

        db.delete(ticketArchiveReceipts).where(eq(ticketArchiveReceipts.ticketId, ticket.id)).run();
        await channel.send({
            content: `🔓 Ticket reabierto por ${actor.toString()}.`,
            components: [this.openTicketControls()],
        });
    }

    async deleteTicket(
        channel: TextChannel,
        actor: User,
        reason: string = 'Ticket deleted.',
    ): Promise<void> {
        return lifecycle.run(channel.id, () => this.remove(channel, actor, reason));
    }

    private async remove(channel: TextChannel, actor: User, reason: string): Promise<void> {
        const ticket = await this.requireTicket(channel);
        const previous =
            ticket.status === 'closed'
                ? db
                      .select()
                      .from(ticketArchiveReceipts)
                      .where(eq(ticketArchiveReceipts.ticketId, ticket.id))
                      .get()
                : undefined;
        if (!previous || !(await this.canReuseArchive(channel, previous))) {
            const attachments = new Map<string, TranscriptAttachment>();
            const { text, fingerprint } = await this.buildTranscript(
                channel,
                attachments,
                previous?.noticeId,
            );
            const archive = await this.sendTranscriptToLog(
                channel,
                ticket,
                actor,
                reason,
                text,
                attachments,
            );
            // A rejected Discord deletion must not cause an identical upload on retry.
            if (previous)
                db.update(ticketArchiveReceipts)
                    .set({ fingerprint, ...archive })
                    .where(eq(ticketArchiveReceipts.ticketId, ticket.id))
                    .run();
        }

        // A pre-delete announcement would itself change the evidence on a failed deletion.
        await channel.delete(`Ticket deleted by ${actor.tag}`);
        // Preserve a retryable ticket when Discord rejects deletion.
        const deletedAt = new Date();
        db.transaction((tx) => {
            tx.delete(ticketArchiveReceipts)
                .where(eq(ticketArchiveReceipts.ticketId, ticket.id))
                .run();
            preserveLegacyWaitBoundary(ticket, tx);
            tx.update(tickets)
                .set({ status: 'deleted', deletedAt })
                .where(eq(tickets.channelId, channel.id))
                .run();
            finishInitialWait(ticket.id, 'deleted', deletedAt, tx);
        });
    }

    async generateTranscript(channel: TextChannel): Promise<string> {
        return (await this.buildTranscript(channel)).text;
    }

    private async *history(channel: TextChannel) {
        let before: string | undefined;
        for (let page = 0; page < transcriptPageLimit; page++) {
            const messages = await channel.messages.fetch({ limit: 100, before, cache: false });
            if (!messages.size) return;
            const oldest = messages.last()!.id;
            if (oldest === before) throw new Error('Transcript pagination did not advance');
            yield [...messages.values()];
            before = oldest;
            if (messages.size < 100) return;
        }
        const older = await channel.messages.fetch({ limit: 1, before, cache: false });
        if (older.size)
            throw new Error(
                'Transcript exceeds 10,000 messages; export it manually before closing or deleting.',
            );
    }

    private fingerprintPage(
        digest: Hash,
        messages: Message[],
        botId: string,
        noticeId?: string | null,
    ) {
        // Hash Discord's newest-first stream before reversing any page for display.
        // The close notice shifts page boundaries and attachment signatures expire.
        for (const msg of messages) {
            if (
                noticeId &&
                msg.id === noticeId &&
                msg.author.id === botId &&
                !msg.webhookId &&
                !msg.editedTimestamp &&
                !msg.editedAt &&
                !msg.attachments.size &&
                !msg.embeds?.length
            )
                continue;
            digest.update(
                JSON.stringify([
                    msg.id,
                    msg.author.id,
                    msg.content,
                    msg.editedTimestamp ?? msg.editedAt,
                    JSON.stringify(
                        msg.embeds?.map((embed) => embed.toJSON()),
                        stableEmbedField,
                    ),
                    [...msg.attachments.values()].map((a) => [
                        a.id,
                        a.name,
                        a.size,
                        a.contentType,
                        a.description,
                        a.spoiler,
                    ]),
                ]) + '\n',
            );
        }
    }

    private async buildTranscript(
        channel: TextChannel,
        archiveAttachments?: Map<string, TranscriptAttachment>,
        noticeId?: string | null,
    ) {
        const digest = createHash('sha256');
        const lines: string[][] = [];
        let attachmentBytes = 0;
        const ticket = channel.id ? await this.getTicketByChannel(channel.id) : undefined;
        const metadata = ticket
            ? `Ticket metadata: ${JSON.stringify({
                  ticketId: ticket.id,
                  channelId: ticket.channelId,
                  optionId: ticket.optionId,
                  createdAt: ticket.createdAt,
                  firstResponseAt: ticket.firstResponseAt,
                  waitOutcome: ticket.waitOutcome,
                  waitEndedAt: ticket.waitEndedAt,
                  requesterUnavailableAt: ticket.requesterUnavailableAt,
              })}\n`
            : '';
        const header = `Transcript for ${channel.name}\nGenerated at ${new Date().toISOString()}\n${metadata}\n`;
        let bytes = Buffer.byteLength(header, 'utf8');
        for await (const messages of this.history(channel)) {
            if (archiveAttachments)
                this.fingerprintPage(digest, messages, channel.client.user.id, noticeId);
            lines.unshift(
                messages.reverse().map((msg) => {
                    if (archiveAttachments) {
                        for (const attachment of msg.attachments.values()) {
                            // Older releases posted transcripts into tickets. Their original archive
                            // already exists; recopying it on deletion consumes the evidence budget.
                            if (
                                msg.author.id === channel.client.user?.id &&
                                attachment.name.startsWith('transcript-') &&
                                attachment.name.endsWith('.txt')
                            )
                                continue;
                            if (archiveAttachments.has(attachment.id)) continue;
                            validateAttachment(attachment);
                            attachmentBytes += attachment.size;
                            archiveAttachments.set(attachment.id, {
                                messageId: msg.id,
                                attachment,
                            });
                            if (
                                archiveAttachments.size > archiveAttachmentLimit ||
                                attachmentBytes > archiveAttachmentByteLimit
                            )
                                throw new TicketAttachmentError(
                                    'El ticket supera el límite de archivo (20 adjuntos o 32 MiB). Exporta las pruebas manualmente; el ticket se conserva.',
                                );
                        }
                    }
                    const attachments =
                        msg.attachments.size > 0
                            ? `\n[Attachments]: ${msg.attachments.map((a) => a.url).join(', ')}`
                            : '';
                    // Form answers and the announced estimate are in the opening embed.
                    const embeds = msg.embeds?.length
                        ? `\n[Embeds]: ${JSON.stringify(msg.embeds.map((embed) => embed.toJSON()))}`
                        : '';
                    const identity = `\n[Message metadata]: ${JSON.stringify({
                        messageId: msg.id,
                        authorId: msg.author.id,
                        bot: msg.author.bot,
                        editedAt: msg.editedAt,
                    })}`;
                    const line = `[${msg.createdAt.toISOString()}] ${msg.author.tag}: ${msg.content || '[no text content]'}${attachments}${embeds}${identity}\n`;
                    bytes += Buffer.byteLength(line, 'utf8');
                    if (bytes > transcriptByteLimit)
                        throw new Error(
                            'Transcript exceeds the 8 MiB export budget; export it manually before closing or deleting.',
                        );
                    return line;
                }),
            );
        }
        return { text: header + lines.flat().join(''), fingerprint: digest.digest('hex') };
    }

    async recoverIncompleteTickets(guild: Guild): Promise<void> {
        const incomplete = db
            .select()
            .from(tickets)
            .where(
                and(
                    eq(tickets.guildId, guild.id),
                    inArray(tickets.status, ['creating', 'creation_failed']),
                ),
            )
            .all();
        for (const ticket of incomplete) {
            if (
                !this.creating.has(ticket.id) &&
                !isWorking('create-ticket:' + ticket.userId) &&
                db
                    .select({ id: tickets.id })
                    .from(tickets)
                    .where(
                        and(
                            eq(tickets.id, ticket.id),
                            inArray(tickets.status, ['creating', 'creation_failed']),
                        ),
                    )
                    .get()
            )
                await this.cleanupIncompleteTicket(ticket, guild);
        }
    }

    private async cleanupIncompleteTicket(
        ticket: TicketRecord,
        guild: Guild,
        knownChannel?: TextChannel,
    ) {
        try {
            // The topic also finds a channel when Discord accepted create but the response was lost.
            const channels = knownChannel
                ? [knownChannel]
                : [...(await guild.channels.fetch()).values()];
            const channel = channels.find(
                (candidate) =>
                    candidate &&
                    (candidate.id === ticket.channelId ||
                        ('topic' in candidate &&
                            candidate.topic === `snoojote-ticket:${ticket.id}`)),
            );
            if (channel) await channel.delete('Incomplete ticket creation rollback');
            await db.delete(tickets).where(eq(tickets.id, ticket.id));
        } catch (error) {
            await db
                .update(tickets)
                .set({ status: 'creation_failed' })
                .where(eq(tickets.id, ticket.id));
            logger.error('Incomplete ticket requires recovery', {
                ticketId: ticket.id,
                guildId: guild.id,
                error,
            });
        }
    }

    private async requireTicket(channel: TextChannel): Promise<TicketRecord> {
        const ticket = await this.getTicketByChannel(channel.id);
        if (!ticket || !['open', 'closed'].includes(ticket.status)) {
            throw new Error('This channel is not an active ticket.');
        }
        return ticket;
    }

    private openTicketControls() {
        return new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
                .setCustomId('close_ticket')
                .setLabel('Cerrar solicitud')
                .setStyle(ButtonStyle.Danger)
                .setEmoji('🔒'),
        );
    }

    private closedTicketControls() {
        return new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
                .setCustomId('reopen_ticket')
                .setLabel('Reabrir')
                .setStyle(ButtonStyle.Success)
                .setEmoji('🔓'),
            new ButtonBuilder()
                .setCustomId('delete_ticket')
                .setLabel('Eliminar')
                .setStyle(ButtonStyle.Danger)
                .setEmoji('🗑️'),
        );
    }

    private transcriptFile(channel: TextChannel, transcript: string) {
        return new AttachmentBuilder(Buffer.from(transcript, 'utf-8'), {
            name: `transcript-${channel.name}.txt`,
        });
    }

    private async requireStaffArchive(channel: TextChannel): Promise<TextChannel> {
        const archive = await channel.client.channels
            .fetch(config.channels.transcripts, { force: true })
            .catch(() => null);
        if (!archive)
            throw new Error(
                'Ticket transcript log channel is unavailable; the ticket was preserved.',
            );

        if (
            archive.type !== ChannelType.GuildText ||
            archive.id === channel.id ||
            archiveProblem(
                archive.type,
                archive.guildId,
                channel.guild.id,
                channel.client.user.id,
                archive.guild.roles.everyone.permissions.has(PermissionFlagsBits.Administrator),
                archive.permissionOverwrites.cache.map(({ id, type, allow, deny }) => ({
                    id,
                    type,
                    allow: allow.bitfield.toString(),
                    deny: deny.bitfield.toString(),
                })),
            )
        )
            throw new TicketAttachmentError(
                'El canal de transcripciones debe ser privado, de este servidor y exclusivo del equipo. El ticket se conserva.',
            );
        return archive;
    }

    private async canReuseArchive(channel: TextChannel, receipt: ArchiveReceipt) {
        const archive = await this.requireStaffArchive(channel);
        if (receipt.archiveChannelId !== archive.id || !receipt.files.length) return false;
        for (const file of receipt.files) {
            try {
                const post = await archive.messages.fetch({
                    message: file.messageId,
                    force: true,
                    cache: false,
                });
                if (
                    post.id !== file.messageId ||
                    post.channelId !== archive.id ||
                    post.author.id !== channel.client.user.id ||
                    post.webhookId ||
                    !post.attachments.has(file.attachmentId)
                )
                    return false;
            } catch (error) {
                if (error && typeof error === 'object' && 'code' in error && error.code === 10008)
                    return false;
                throw error;
            }
        }
        // Inspect the source last so messages added while checking archive files are included.
        const digest = createHash('sha256');
        for await (const messages of this.history(channel)) {
            this.fingerprintPage(digest, messages, channel.client.user.id, receipt.noticeId);
        }
        return receipt.fingerprint === digest.digest('hex');
    }

    private async sendTranscriptToLog(
        channel: TextChannel,
        ticket: TicketRecord,
        actor: User,
        reason: string,
        transcript: string,
        attachments: ReadonlyMap<string, TranscriptAttachment>,
    ): Promise<Pick<ArchiveReceipt, 'archiveChannelId' | 'files'>> {
        // Preflight before downloading evidence, then recheck after each external transfer.
        if (attachments.size) await this.requireStaffArchive(channel);

        return withAttachmentTransfer(async () => {
            try {
                const manifest: string[] = [];
                const files: ArchiveReceipt['files'] = [];
                const signal = AbortSignal.timeout(60_000);
                // Copy one file at a time: bounded memory and no dependence on expiring source URLs.
                for (const { messageId, attachment } of attachments.values()) {
                    const data = await downloadAttachment(
                        attachment,
                        this.attachmentFetcher,
                        signal,
                    );
                    const destination = await this.requireStaffArchive(channel);
                    const archived = await destination.send({
                        content: `📎 Evidence for ticket ${ticket.id} (${channel.id}); source message ${messageId}.`,
                        allowedMentions: { parse: [] },
                        files: [new AttachmentBuilder(data, { name: archiveFilename(attachment) })],
                    });
                    const copy = archived.attachments.first();
                    if (!copy)
                        throw new Error(
                            'Discord did not return the archived attachment; ticket preserved.',
                        );
                    files.push({ messageId: archived.id, attachmentId: copy.id });
                    manifest.push(
                        JSON.stringify({
                            sourceMessageId: messageId,
                            sourceAttachmentId: attachment.id,
                            originalName: attachment.name,
                            archiveMessageUrl: archived.url,
                            archiveAttachmentId: copy.id,
                            archiveFilename: copy.name,
                        }),
                    );
                }
                if (manifest.length)
                    transcript +=
                        '\nArchived attachment files (open the Discord message to retrieve each file):\n' +
                        manifest.join('\n') +
                        '\n';
                if (Buffer.byteLength(transcript, 'utf8') > transcriptByteLimit)
                    throw new Error(
                        'Transcript and attachment manifest exceed the 8 MiB export budget; ticket preserved.',
                    );
                const destination = await this.requireStaffArchive(channel);
                const post = await destination.send({
                    content: `📄 Transcript for ${channel.name}\nOwner: <@${ticket.userId}>\nAction by: ${actor.toString()}\nReason: ${reason}`,
                    allowedMentions: { parse: [] },
                    files: [this.transcriptFile(channel, transcript)],
                });
                const copy = post.attachments.first();
                if (!copy)
                    throw new Error('Discord did not return the transcript; ticket preserved.');
                files.push({ messageId: post.id, attachmentId: copy.id });
                return { archiveChannelId: destination.id, files };
            } catch (error) {
                logger.error('Failed to send ticket transcript to log channel', {
                    channelId: channel.id,
                    transcriptChannelId: config.channels.transcripts,
                    ticketOwnerId: ticket.userId,
                    actorId: actor.id,
                    error,
                });
                throw error;
            }
        });
    }
}

export default new TicketService();
