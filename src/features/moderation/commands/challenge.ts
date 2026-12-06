export const permissionLevel = 'staff' as const;
import { SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import { type DiscordBot } from '../../../core/client.js';
import verificationService from '../services/VerificationService.js';
import { createEmbed, Colors } from '../../../shared/utils/embeds.js';

import { challengePermissions } from '../services/manualChallenge.js';

export const data = new SlashCommandBuilder()
    .setName('challenge')
    .setDescription('Manually trigger verification for a user.')
    .addUserOption((option) =>
        option.setName('user').setDescription('The user to challenge').setRequired(true),
    )
    .setDefaultMemberPermissions(challengePermissions);

export const execute = async (interaction: ChatInputCommandInteraction, client: DiscordBot) => {
    if (!interaction.inGuild() || !interaction.guild) {
        await interaction.reply({
            content: 'This command can only be used in a server.',
            ephemeral: true,
        });
        return;
    }

    const targetUser = interaction.options.getUser('user', true);
    await interaction.deferReply({ ephemeral: true });
    try {
        const guild = interaction.guild;
        const [actor, targetMember] = await Promise.all([
            guild.members.fetch({ user: interaction.user.id, force: true }),
            guild.members.fetch({ user: targetUser.id, force: true }),
        ]);
        const started = await verificationService.handleMemberJoin(
            targetMember,
            client,
            Date.now() - targetMember.user.createdTimestamp,
            actor,
        );
        if (!started) {
            await interaction.editReply('No se puede iniciar la verificación para este miembro.');
            return;
        }

        const embed = createEmbed(
            'Challenge Initiated',
            `Verification process started for ${targetMember.toString()}.`,
            Colors.Success,
        );
        await interaction.editReply({ embeds: [embed] });
    } catch (error) {
        client.logger.error('Failed to initiate manual challenge', { error });
        await interaction.editReply({ content: 'Failed to initiate challenge.' });
    }
};
