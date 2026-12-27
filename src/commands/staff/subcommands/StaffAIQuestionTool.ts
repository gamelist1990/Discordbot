import { randomUUID } from 'node:crypto';
import {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelSelectMenuBuilder, ChannelType,
    ComponentType, InteractionCollector, InteractionType, ModalBuilder, StringSelectMenuBuilder,
    TextInputBuilder, TextInputStyle,
    type ChatInputCommandInteraction, type MessageComponentInteraction, type ModalSubmitInteraction,
} from 'discord.js';

export type StaffQuestionInput =
    | { kind: 'choice'; question: string; choices: Array<{ label: string; value: string; description?: string }> }
    | { kind: 'channel'; question: string }
    | { kind: 'text'; question: string; label?: string; placeholder?: string; initialValue?: string; modalTitle?: string; parts?: 1 | 2 | 3 };

export type StaffQuestionResult =
    | { status: 'answered'; kind: StaffQuestionInput['kind']; value: string }
    | { status: 'timeout' | 'aborted' | 'invalid' | 'unavailable' };

export interface StaffQuestionOptions {
    signal?: AbortSignal;
    timeoutMs?: number;
    /** A bounded draft or other already-visible body to retain above the question. */
    contextText?: string;
}

const NO_MENTIONS = { parse: [] as never[], repliedUser: false };
const CHANNEL_TYPES = [
    ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice,
    ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread,
];
const MAX_QUESTION = 550;

function cleanQuestion(value: unknown, limit = MAX_QUESTION): string {
    return typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, '').trim().slice(0, limit) : '';
}

function trimTitle(value: string, limit: number): string {
    return value.replace(/\s+/gu, ' ').trim().slice(0, limit);
}

const activeQuestions = new WeakSet<ChatInputCommandInteraction>();

/** Edit and collect on the existing Discord reply, not a different channel. */
export async function showStaffQuestion(
    interaction: ChatInputCommandInteraction,
    input: StaffQuestionInput,
    options: StaffQuestionOptions = {},
): Promise<StaffQuestionResult> {
    const question = cleanQuestion(input?.question);
    if (!question || !['choice', 'channel', 'text'].includes(input.kind)) return { status: 'invalid' };
    if (!interaction.deferred && !interaction.replied) return { status: 'unavailable' };
    if (options.signal?.aborted) return { status: 'aborted' };
    if (activeQuestions.has(interaction)) return { status: 'unavailable' };

    const requestedTimeout = options.timeoutMs ?? 120_000;
    const timeout = Math.min(180_000, Math.max(500, Number.isFinite(requestedTimeout) ? requestedTimeout : 120_000));
    const until = Date.now() + timeout;
    const control = `staff-q:${interaction.id}:${randomUUID().slice(0, 12)}`;
    const owner = interaction.user.id;
    const context = cleanQuestion(options.contextText, 1250);
    const displayedQuestion = context ? `${context}\n\n${question}` : question;
    let row: ActionRowBuilder<ButtonBuilder | ChannelSelectMenuBuilder | StringSelectMenuBuilder>;
    let choiceValues: string[] = [];

    if (input.kind === 'choice') {
        if (!Array.isArray(input.choices) || input.choices.length < 1 || input.choices.length > 25) return { status: 'invalid' };
        const entries = input.choices.map((c, index) => ({
            label: trimTitle(cleanQuestion(c?.label, 100), 100),
            value: String(index),
            description: trimTitle(cleanQuestion(c?.description, 100), 100),
            answer: typeof c?.value === 'string' ? c.value : '',
        }));
        if (entries.some(e => !e.label || !e.answer.trim() || e.answer.length > 100)
            || new Set(entries.map(e => e.answer)).size !== entries.length) return { status: 'invalid' };
        choiceValues = entries.map(e => e.answer);
        row = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder()
            .setCustomId(control).setPlaceholder('選択してください').setMinValues(1).setMaxValues(1)
            .addOptions(entries.map(({ label, value, description }) => ({ label, value, ...(description ? { description } : {}) }))));
    } else if (input.kind === 'channel') {
        if (!interaction.guildId) return { status: 'invalid' };
        row = new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(new ChannelSelectMenuBuilder()
            .setCustomId(control).setPlaceholder('このサーバーのチャンネルを選択').setMinValues(1).setMaxValues(1)
            .setChannelTypes(CHANNEL_TYPES));
    } else {
        if (input.parts !== undefined && ![1, 2, 3].includes(input.parts)) return { status: 'invalid' };
        row = new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(control)
            .setStyle(ButtonStyle.Primary).setLabel('入力を開く'));
    }

    activeQuestions.add(interaction);
    let shown = false;
    try {
        const message = await interaction.editReply({ content: displayedQuestion, embeds: [], components: [row], allowedMentions: NO_MENTIONS });
        shown = true;
        if (options.signal?.aborted) return { status: 'aborted' };
        const expected = input.kind === 'choice' ? ComponentType.StringSelect : input.kind === 'channel' ? ComponentType.ChannelSelect : ComponentType.Button;
        const component = message.createMessageComponentCollector({
            max: 1, time: Math.max(1, until - Date.now()),
            filter: (m: MessageComponentInteraction) => m.customId === control && m.user.id === owner
                && m.guildId === interaction.guildId && m.channelId === interaction.channelId && m.componentType === expected,
        });
        const selected = await waitFirst<MessageComponentInteraction>(component, options.signal);
        if (!selected) return { status: options.signal?.aborted ? 'aborted' : 'timeout' };
        if (options.signal?.aborted) return { status: 'aborted' };
        if (input.kind === 'choice' && selected.isStringSelectMenu()) {
            await selected.deferUpdate();
            const v = selected.values[0];
            const answer = selected.values.length === 1 && /^\d{1,2}$/u.test(v ?? '') ? choiceValues[Number(v)] : undefined;
            return answer ? { status: 'answered', kind: 'choice', value: answer } : { status: 'invalid' };
        }
        if (input.kind === 'channel' && selected.isChannelSelectMenu()) {
            await selected.deferUpdate();
            const id = selected.values[0];
            if (selected.values.length !== 1 || !/^\d{17,20}$/u.test(id ?? '')) return { status: 'invalid' };
            // Selection grants no access by itself; the caller rechecks the channel's current permissions.
            return { status: 'answered', kind: 'channel', value: id };
        }
        if (input.kind !== 'text' || !selected.isButton()) return { status: 'invalid' };

        const modalId = control + ':input';
        const parts = input.parts ?? 3;
        const label = trimTitle(cleanQuestion(input.label, 45), 39) || '回答';
        const placeholder = cleanQuestion(input.placeholder, 100);
        const modal = new ModalBuilder().setCustomId(modalId).setTitle(trimTitle(cleanQuestion(input.modalTitle ?? question), 45) || '回答を入力');
        for (let index = 0; index < parts; index++) {
            const field = new TextInputBuilder().setCustomId(`part_${index}`).setStyle(TextInputStyle.Paragraph)
                .setLabel(parts === 1 ? label : `${label} (${index + 1}/${parts})`).setMaxLength(4000).setRequired(index === 0);
            if (index === 0 && placeholder) field.setPlaceholder(placeholder);
            if (index === 0 && input.initialValue) field.setValue(input.initialValue.slice(0, 4000));
            modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(field));
        }
        if (Date.now() >= until) return { status: 'timeout' };
        // Start the collector before showing the modal; no late modal can resume a cancelled turn.
        const collector = new InteractionCollector<ModalSubmitInteraction>(interaction.client, {
            interactionType: InteractionType.ModalSubmit, max: 1, time: Math.max(1, until - Date.now()),
            filter: sub => sub.customId === modalId && sub.user.id === owner && sub.guildId === interaction.guildId && sub.channelId === interaction.channelId,
        });
        const pending = waitFirst<ModalSubmitInteraction>(collector, options.signal);
        try { await selected.showModal(modal); }
        catch (error) { collector.stop('showFailed'); throw error; }
        const submitted = await pending;
        if (!submitted) return { status: options.signal?.aborted ? 'aborted' : 'timeout' };
        if (options.signal?.aborted) return { status: 'aborted' };
        await submitted.deferUpdate();
        const fields = Array.from({ length: parts }, (_, n) => submitted.fields.getTextInputValue(`part_${n}`));
        if (!fields[0]?.trim() || fields.some(text => text.length > 4000)) return { status: 'invalid' };
        const value = fields.filter(text => text.length > 0).join('\n');
        return { status: 'answered', kind: 'text', value };
    } catch {
        return { status: options.signal?.aborted ? 'aborted' : 'unavailable' };
    } finally {
        if (shown) await interaction.editReply({ components: [], allowedMentions: NO_MENTIONS }).catch(() => {});
        activeQuestions.delete(interaction);
    }
}

interface QuestionCollector<T> {
    once(event: 'collect', listener: (value: T) => void): unknown;
    once(event: 'end', listener: () => void): unknown;
    stop(reason?: string): unknown;
}

function waitFirst<T>(collector: QuestionCollector<T>, signal?: AbortSignal): Promise<T | undefined> {
    return new Promise(resolve => {
        let done = false;
        const finish = (value?: T) => {
            if (done) return;
            done = true;
            signal?.removeEventListener('abort', abort);
            resolve(value);
        };
        const abort = () => { finish(); collector.stop('aborted'); };
        collector.once('collect', value => { finish(value); });
        collector.once('end', () => finish());
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
    });
}
