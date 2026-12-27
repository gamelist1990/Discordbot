import { DiscordAPIError, type ChatInputCommandInteraction, type InteractionEditReplyOptions, type Message } from 'discord.js';
import { StaffAILiveUpdates } from './StaffAILiveUpdates.js';
import { config } from '../../../config.js';
import { StaffAIStreamState } from './StaffAIStreamState.js';
import { ModelRequestBudget, type ChatOptions } from '../../../core/ai/ChatGPTClient.js';
import type { StaffTurnScope } from './StaffAITurnContext.js';

export type StaffPhase = 'thinking' | 'progress' | 'tool' | 'draft' | 'final' | 'error';
export type StaffOutcome =
    | { kind: 'answer' | 'error'; body: string }
    | { kind: 'observation'; body: string; sources: string[]; excerptOnly?: true }
    | { kind: 'receipt'; body: string; receipt: { channelId: string; messageId: string } };
export type StaffReplyPayload = ReturnType<StaffAIStreamState['renderRun']>;

export function staffWithin<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
        const aborted = () => reject(signal.reason);
        signal.addEventListener('abort', aborted, {once: true});
        if (signal.aborted) aborted();
        void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
    });
}

const NO_MENTIONS = { parse: [] as never[], repliedUser: false };
function needsPlain(error: unknown): boolean {
    return error instanceof DiscordAPIError && [50013, 50035].includes(Number(error.code));
}

/** One reply slot and deadline. Presentation failures do not revoke tool authority. */
export class StaffAITurn {
    readonly scope: StaffTurnScope;
    readonly signal: AbortSignal;
    readonly state = new StaffAIStreamState(false, false, true, config.pexAi.model);
    readonly budget: ModelRequestBudget;
    readonly prefixScope;
    private readonly updates: StaffAILiveUpdates<StaffReplyPayload>;
    private plain: boolean;
    private publicDraft = '';

    private sealed = false;
    private phase: Exclude<StaffPhase,'final'|'error'> = 'progress';
    private heartbeat: ReturnType<typeof setInterval>;
    private readonly invokerOnly: boolean;
    paused = false;

    constructor(private readonly i: ChatInputCommandInteraction, options: {
        deadlineMs?: number; maxRequests?: number; nativeCards: boolean; invokerOnly?: boolean;
    }) {
        this.scope = { guild: i.guildId ?? 'global', channel: i.channelId, actor: i.user.id, interaction: i.id };
        this.prefixScope = i.guildId ? { ...this.scope, surface: 'staff' as const } : undefined;
        this.signal = AbortSignal.timeout(options.deadlineMs ?? 180_000);
        this.budget = new ModelRequestBudget(options.maxRequests ?? 7);
        this.plain = !options.nativeCards;
        this.invokerOnly = options.invokerOnly === true;
        this.updates = new StaffAILiveUpdates(payload => this.edit(payload), 600,
            () => console.warn('[StaffAI] Live reply edit failed; continuing the turn'), 2, 300);
        this.heartbeat = setInterval(()=>{
            if(!this.sealed&&!this.paused&&!this.signal.aborted)
                this.updates.queue(this.state.renderRun(this.phase,this.phase==='draft'?this.publicDraft:''),false,true);
        },600);
        this.heartbeat.unref();
        this.signal.addEventListener('abort',()=>clearInterval(this.heartbeat),{once:true});
    }

    show(phase: Exclude<StaffPhase, 'final' | 'error'>, draft = '', milestone = false, progress = false): void {
        if (this.sealed || this.paused || this.signal.aborted) return;
        this.phase=phase;
        if(phase==='draft'&&draft)this.publicDraft=draft;
        this.updates.queue(this.state.renderRun(phase, phase==='draft'?this.publicDraft:''), milestone, progress);
    }

    flush(): Promise<boolean> { return this.updates.flush(); }

    telemetry: Pick<ChatOptions, 'onToolCallDelta' | 'onToolStep' | 'onPrefillStart' | 'onPrefillProgress' | 'onPrefillTiming'> = {
        onToolCallDelta: call => { this.show('tool', '', this.state.recordToolCall(call)); },
        onToolStep: step => { this.state.recordToolStep(step); this.show('tool', '', true); },
        onPrefillStart: info => { this.state.notePrefillStart(info.estimatedPromptTokens, info.round); this.show('progress'); },
        onPrefillProgress: info => { this.state.notePrefillProgress(info.done, info.total, info.round, Date.now(), info.layer); this.show('progress', '', false, true); },
        onPrefillTiming: info => { this.state.notePrefillTiming(info, info.round); this.show(this.phase, '', false, true); },
    };

    private edit(payload: StaffReplyPayload, plain = this.plain): Promise<Message> {
        if (this.invokerOnly && (!this.i.deferred || this.i.ephemeral !== true))
            return Promise.reject(new Error('Invoker-only reply not acknowledged'));
        const { plainContent, ...card } = payload;
        const body: InteractionEditReplyOptions = {
            ...card, ...(plain ? {content: plainContent, embeds: []} : {}),
            components: [], allowedMentions: NO_MENTIONS,
        };
        return staffWithin(this.i.editReply(body), AbortSignal.timeout(5000)).catch(error => {
            if (!plain && needsPlain(error)) {
                this.plain = true;
                return this.edit(payload, true);
            }
            throw error;
        });
    }

    async complete(outcome: StaffOutcome, files: InteractionEditReplyOptions['files'] = []): Promise<Message | null> {
        if (this.sealed) return null;
        this.sealed = true;
        clearInterval(this.heartbeat);
        this.state.finalizePendingTools();
        const payload = this.state.renderRun(outcome.kind === 'error' ? 'error' : 'final', outcome.body, outcome);
        payload.files = [...(payload.files ?? []), ...files].slice(0, 10);
        await this.updates.finish(true);
        try {
            return await this.edit(payload);
        } catch {
            // A failed edit may already have reached Discord. Reconcile the original
            // only; never create a second final reply or resend unknown attachments.
            const original = await staffWithin(this.i.fetchReply(), AbortSignal.timeout(4000)).catch(() => null);
            if (original && original.content === (this.plain ? payload.plainContent : payload.content)
                && (this.plain || original.embeds?.[0]?.title === payload.embeds[0]?.title)
                && (!payload.files?.length || original.attachments?.size >= payload.files.length)) return original;
            console.warn('[StaffAI] Final reply edit not verified');
            return null;
        }
    }
}
