import type { ResponseModel } from '../../../core/ai/ResponseModel.js';
import { staffPublicToolLabel } from './StaffAIToolFormatting.js';
import { renderStaffAnsiStatus } from './StaffAIAnsiStatus.js';
import type { OpenAIChatCompletionChunk } from '../../../types/openai.js';
import type { ToolExecutionStep, ToolCallStreamDelta, ResponseApiStreamDelta, PrefillTiming } from '../../../core/ai/ChatGPTClient.js';
import type { APIEmbed, InteractionEditReplyOptions } from 'discord.js';
import { stripDiscordStreamMetadata } from '../../../core/ai/AIConversationHistory.js';
import { formatDiscordResponse, clipDiscordResponse } from '../../../core/ai/DiscordResponseFormatting.js';
import type { StaffAIProgressDetails } from './StaffAIProgressPanel.js';
import type { StaffOutcome, StaffPhase } from './StaffAITurn.js';

type StaffAIReply = { content: string; embeds: APIEmbed[]; allowedMentions: {parse: []};
    files?: Array<{attachment: Buffer; name: string}> };

type ToolPreview = {
    id: string;
    index: number;
    name: string;
    arguments: string;
    phase: '準備中' | '実行中' | '完了' | '失敗';
    round?: number;
    itemId?: string;
    argumentCharacters?: number;
    argumentsComplete?: boolean;
    startedAt?: number;
    endedAt?: number;
    resultSummary?: string;
};

const DISCORD_LIMIT = 2000;

/**
 * Prefill waiting display. Backends that report real per-token progress (Strata's
 * strata.prefill, forwarded by EndPoint as response.prefill_progress) get a measured
 * progress bar; other backends fall back to measured elapsed wall time only. Neither
 * path ever shows inferred/estimated progress.
 */
export function formatPrefillProgress(_promptTokens: number, elapsedMs: number,
    progress?: { done: number; total: number; layer?: { index: number; count: number } } | null): string | null {
    if (!Number.isFinite(elapsedMs)) return null;
    const seconds = Math.floor(elapsedMs / 1000);
    if (progress && progress.total > 0 && Number.isFinite(progress.done)) {
        const done = Math.min(Math.max(progress.done, 0), progress.total);
        const pct = Math.floor((done / progress.total) * 100);
        const filled = Math.floor(pct / 10);
        const bar = '█'.repeat(filled) + '░'.repeat(10 - filled);
        const layer = progress.layer && done < progress.total ? `・層 ${progress.layer.index}/${progress.layer.count} 処理中` : '';
        return `⏳ Prefill 中 ${bar} ${pct}%（${done.toLocaleString('en-US')} / ${progress.total.toLocaleString('en-US')} tok・${seconds}秒経過${layer}）`;
    }
    if (elapsedMs < 700) return null;
    return `⏳ AIからの初回出力を待機中（${seconds}秒経過）`;
}

type PrefillStep = {
    layer?: { index: number; count: number };
    round: number;
    startedAt: number;
    done?: number;
    total?: number;
    sampledAt?: number;
    observedRate?: number;
    timing?: PrefillTiming;
};

type ThinkingPreview = {
    number: number;
    characters: number;
    finished: boolean;
};
type Activity = {kind: 'thinking'; thinking: ThinkingPreview} | {kind: 'tool'; tool: ToolPreview};

export class StaffAIStreamState {
    constructor(private readonly ansiColors = true, private readonly nativeCards = false,
        private readonly measuredTimingOnly = false, private readonly modelName = 'Staff AI') {}

    private responseModel?: ResponseModel;

    public noteResponseModel(model: ResponseModel): void {
        this.responseModel = model;
    }

    public content = '';
    private hasReasoning = false;
    private reasoningCharacters = 0;
    private currentThinking?: ThinkingPreview;
    private thinkingPhases = 0;
    private activities: Activity[] = [];
    private tools: ToolPreview[] = [];
    private promptTokens = 0;
    private cacheTokens = 0;
    private cacheAvailable = false;
    private streamingFrom = 0;
    private completionTokens = 0;
    private usageReceived = false;
    private timedOutputTokens = 0;
    private timedOutputSeconds = 0;
    private callIndex = 0;
    private prefill: PrefillStep | null = null;
    private prefillSteps = new Map<number, PrefillStep>();

    private drafting = false;
    private readonly startedAt = Date.now();

    public noteBufferedAnswer(): void {
        this.drafting = true;
        this.prefill = null;
        this.finishThinkingPhase();
    }

    /** Live preview of the buffered answer while the round is still streaming. */
    public previewAnswer(text: string): void {
        if (!text) return;
        if (!this.streamingFrom) this.streamingFrom = Date.now();
        this.prefill = null;
        this.finishThinkingPhase();
        this.content = text;
        this.drafting = true;
    }

    get thinkingPhaseCount(): number { return this.thinkingPhases; }

    private finishThinkingPhase():void {
        if (this.currentThinking) {
            this.currentThinking.finished=true;
        }
        this.currentThinking=undefined;
    }

    private addTool(tool: ToolPreview): void {
        this.finishThinkingPhase();
        this.tools.push(tool);
        this.activities.push({kind: 'tool', tool});
    }

    private appendThinking(text: string): void {
        if (!text) return;
        this.hasReasoning = true;
        this.reasoningCharacters += text.length;
        const thinking = this.currentThinking ??= {
            number: ++this.thinkingPhases, characters: 0, finished: false,
        };
        if (thinking.characters === 0) this.activities.push({kind: 'thinking', thinking});
        thinking.characters += text.length;
    }

    consume(chunk: OpenAIChatCompletionChunk): void {
        // SSE may begin with an empty role delta. Wait for actual text, reasoning or tool output.
        const delta = chunk.choices?.[0]?.delta;
        if (delta?.content || delta?.reasoning_content || delta?.reasoning || (delta?.tool_calls?.length ?? 0) > 0) {
            this.prefill = null;
        }
        const usage = chunk.usage;
        if (usage && Number.isFinite(usage.prompt_tokens) && Number.isFinite(usage.completion_tokens)) {
            this.promptTokens += usage.prompt_tokens;
            this.completionTokens += usage.completion_tokens;
            this.usageReceived = true;
        }
        const timing = chunk.timings;
        if (timing) {
            const speed = timing.predicted_per_second;
            const n = timing.predicted_n;
            if (typeof speed === 'number' && Number.isFinite(speed) && speed > 0) {
                const weight = typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 1;
                this.timedOutputTokens += weight;
                this.timedOutputSeconds += weight / speed;
            }
        }
        const reasoning = delta?.reasoning_content || delta?.reasoning || '';
        this.appendThinking(reasoning);
        if (delta?.content) { this.finishThinkingPhase(); this.content += delta.content; }
        for (const entry of delta?.tool_calls ?? []) {
            const id = entry.id || '';
            let tool = id ? this.tools.find(item => item.id === id) : undefined;
            if (!tool) {
                tool = [...this.tools].reverse().find(item =>
                    item.index === entry.index && (item.phase === '準備中' || item.phase === '実行中'));
            }
            if (!tool) {
                tool = { id: id || `pending-${++this.callIndex}`, index: entry.index, name: '', arguments: '', phase: '準備中' };
                this.addTool(tool);
            }
            if (id) tool.id = id;
            if (entry.function?.name) tool.name = entry.function.name;
            if (entry.function?.arguments && (!this.nativeCards || tool.round === undefined)) {
                tool.arguments += entry.function.arguments;
            }
        }
    }

    /** Native /v1/responses SSE: reasoning and output text arrive independently. */
    consumeResponse(delta: ResponseApiStreamDelta): void {
        if ((delta.type === 'thinking' || delta.type === 'text') && delta.text) this.prefill = null;
        if (delta.type === 'thinking') {
            if (delta.text) {
                if (!this.streamingFrom) this.streamingFrom = Date.now();
                this.appendThinking(delta.text);
            }
            return;
        }
        if (delta.type === 'text') {
            if (delta.text) {
                if (!this.streamingFrom) this.streamingFrom = Date.now();
                this.finishThinkingPhase();
                if (this.content && delta.text.startsWith(this.content)) this.content = delta.text;
                else this.content += delta.text;
            }
            return;
        }
        if (delta.type !== 'usage') return;
        if (typeof delta.inputTokens === 'number' && typeof delta.outputTokens === 'number') {
            this.promptTokens += delta.inputTokens;
            this.completionTokens += delta.outputTokens;
            this.usageReceived = true;
        }
        if (typeof delta.cachedInputTokens === 'number') {
            this.cacheTokens += delta.cachedInputTokens;
            this.cacheAvailable = true;
        }
        if (delta.generatedSeconds && delta.generatedSeconds > 0 && (delta.outputTokens || 0) > 0) {
            this.timedOutputTokens += delta.predictedTokens ?? delta.outputTokens!;
            this.timedOutputSeconds += delta.generatedSeconds;
        } else if (delta.predictedPerSecond && delta.predictedPerSecond > 0) {
            const count = delta.predictedTokens && delta.predictedTokens > 0 ? delta.predictedTokens : 1;
            this.timedOutputTokens += count;
            this.timedOutputSeconds += count / delta.predictedPerSecond;
        } else if (!this.measuredTimingOnly && this.streamingFrom && (delta.outputTokens || 0) > 0) {
            // Approximate when native llama timings are absent.
            this.timedOutputTokens += delta.outputTokens!;
            this.timedOutputSeconds += Math.max(0.001, (Date.now() - this.streamingFrom) / 1000);
        }
        this.streamingFrom = 0;
    }

    recordToolCall(call: ToolCallStreamDelta): boolean {
        this.prefill = null;
        let tool = this.tools.find(item => (call.callId && item.id === call.callId && (item.round === undefined || item.round === call.round))
            || (call.itemId && item.itemId === call.itemId && item.round === call.round));
        tool ??= this.tools.find(item => item.round === call.round && item.index === call.index
            && item.phase === '準備中' && item.id.startsWith('stream:'));
        const created = !tool;
        if (!tool) {
            tool = {id: call.callId ?? `stream:${call.round}:${call.itemId ?? call.index ?? ++this.callIndex}`,
                index: call.index ?? -1, name: call.name, arguments: '', phase: '準備中', round: call.round};
            this.addTool(tool);
        }
        if (call.callId) tool.id = call.callId;
        if (call.itemId) tool.itemId = call.itemId;
        tool.name = call.name;
        tool.argumentCharacters = Math.max(tool.argumentCharacters ?? 0, call.argumentCharacters);
        tool.argumentsComplete ||= call.argumentsComplete;
        if (call.arguments) tool.arguments = call.arguments;
        return created;
    }

    recordToolStep(step: ToolExecutionStep): void {
        this.prefill = null;
        const id = step.callId || `step-${step.round}-${step.name}`;
        const active = this.tools.find(item => item.id === id && (item.round === undefined || item.round === step.round)) ?? (!step.callId ? [...this.tools].reverse().find(item =>
            item.name === step.name && (item.phase === '準備中' || item.phase === '実行中')) : undefined);
        const tool = active ?? {
            id, index: -1, name: step.name,
            arguments: '', phase: '準備中' as const,
        };
        if (!active) this.addTool(tool);
        tool.round = step.round;
        if (step.arguments) tool.arguments = step.arguments;
        if (step.phase === 'started') tool.startedAt ??= Date.now();
        else tool.endedAt = Date.now();
        tool.resultSummary = step.phase === 'started' ? undefined : step.resultSummary
            ?? (step.phase === 'failed' ? step.error?.startsWith('Tool not found:') ? '指定されたツールは登録されていません' : '入力・取得・実行に失敗しました' : undefined);
        tool.phase = step.phase === 'started' ? '実行中'
            : step.phase === 'completed' ? '完了' : '失敗';
    }

    /** A tool can remain in progress after the Discord attachment has appeared:
     * show what is really happening (image visual review) rather than 'executing'.
     */
    recordToolProgress(name: string, description: string): void {
        const tool = [...this.tools].reverse().find(item => item.name === name
            && (item.phase === '準備中' || item.phase === '実行中'));
        if (tool) {
            tool.phase = '実行中';
            tool.startedAt ??= Date.now();
            tool.resultSummary = description;
        }
    }

    /** No completed response should falsely display a still-running tool. */
    finalizePendingTools(): void {
        for (const tool of this.tools) {
            if (tool.phase === '準備中' || tool.phase === '実行中') {
                tool.phase = '失敗';
                tool.endedAt = Date.now();
                tool.resultSummary = '処理を終了しました（完了イベントを受信できませんでした）';
            }
        }
    }

    /** Discord's standard markdown: no embeds or raw tool JSON. */
    render(isComplete = false, answer = ''): string {
        const speed = this.timedOutputSeconds > 0
            ? (this.timedOutputTokens / this.timedOutputSeconds).toFixed(1) : '—';
        const footer = isComplete
            ? `-# 出力 ${speed} toks/s · 合計 ${this.usageReceived ? `${this.promptTokens + this.completionTokens} toks (in ${this.promptTokens} / out ${this.completionTokens})` : '未取得 (API未提供)'}`
            : '-# ▌ 生成中…';
        const latest = this.tools.slice(-2);
        const statusLines = latest.map(tool => {
            return `-# ${staffPublicToolLabel(tool.name)} — ${tool.phase}`;
        });
        const prefillLine = !isComplete ? this.prefillProgressLine(Date.now()) : null;
        const prefillHistory = this.prefillHistoryLines(isComplete);
        if (prefillHistory.length) statusLines.unshift(...prefillHistory.map(line => `-# ${line}`));
        if (prefillLine) statusLines.unshift(`-# ${prefillLine}`);
        // Keep the rolling thought preview visible while answer text streams too.
        const showThinking = !isComplete && this.hasReasoning;
        if (!this.ansiColors && showThinking) {
            statusLines.unshift(`-# 💭 Thinking · ストリーミング中（${this.reasoningCharacters}文字）`);
        }
        if (!this.ansiColors && isComplete && this.hasReasoning) {
            statusLines.unshift(`-# 💭 Thinking · 完了（${this.reasoningCharacters}文字）`);
        }
        if (!this.ansiColors && !isComplete && !this.hasReasoning) {
            statusLines.unshift('-# 💭 Thinking · 詳細待機中');
        }
        const textStatusLines = this.ansiColors
            ? [prefillLine, ...prefillHistory].filter(Boolean).map(line => `-# ${line}`)
            : statusLines;
        const activity = textStatusLines.length ? '\n' + textStatusLines.join('\n') : '';
        // Optional ANSI decoration for desktop Discord. Plain Markdown above it
        // stays readable on mobile and other clients without ANSI rendering.
        const ansi = this.ansiColors
            ? renderStaffAnsiStatus(latest.map(tool=>({...tool,arguments:'',resultSummary:undefined,name:staffPublicToolLabel(tool.name)})), isComplete
                ? this.hasReasoning ? { active: false, characters: this.reasoningCharacters } : undefined
                : this.hasReasoning
                    ? { active: true, characters: this.reasoningCharacters }
                    : { active: true, characters: 0, waiting: true })
            : '';
        const status = activity + ansi;
        const statusText = status.trim();
        const prefix=showThinking?statusText:'';
        // Keep token usage at the very bottom, after optional tool progress.
        const suffix = (showThinking ? '' : status) + '\n' + footer;
        const response = formatDiscordResponse(stripDiscordStreamMetadata(answer)) || (
            showThinking ? '' : isComplete ? '（応答なし）' : this.drafting ? '回答を生成中…' : this.tools.length ? '処理中…' : '考え中…'
        );
        const separatorLength = showThinking && prefix && response ? 1 : 0;
        const available = Math.max(0, DISCORD_LIMIT - prefix.length - suffix.length - separatorLength);
        const visible = response.length > available
            ? clipDiscordResponse(response, available)
            : response;
        const body = showThinking
            ? [prefix, visible].filter(Boolean).join('\n')
            : visible;
        return (body + suffix).slice(0, DISCORD_LIMIT);
    }

    /** Request sent; until real telemetry arrives, only the actual wait is shown. */
    public notePrefillStart(_estimatedTokens: number, round = 0, now = Date.now()): void {
        this.drafting = false;
        this.finishThinkingPhase();
        this.prefill = { round, startedAt: now };
        this.prefillSteps.set(round, this.prefill);
    }

    /** Real token counts. A rate from two events is labeled receipt delta, not engine timing. */
    public notePrefillProgress(done: number, total: number, round = 0, now = Date.now(), layer?: { index: number; count: number }): void {
        if (!Number.isSafeInteger(done) || !Number.isSafeInteger(total) || done < 0 || total <= 0) return;
        if (!this.prefill && !this.prefillSteps.has(round)) this.notePrefillStart(0, round, now);
        const step = this.prefill;
        if (!step || step.round !== round) return;
        const clamped = Math.min(done, total);
        if (step.done !== undefined) {
            // Ignore stale/duplicate progress so it cannot create a false change in speed.
            if (step.total !== total || clamped < step.done) return;
            if (clamped === step.done) {
                if (layer && clamped < total && (!step.layer || layer.index > step.layer.index)) step.layer = layer;
                return;
            }
            const dt = now - (step.sampledAt ?? now);
            if (dt >= 50) step.observedRate = ((clamped - step.done) / dt) * 1000;
        }
        step.layer = clamped < total ? layer : undefined;
        step.done = clamped;
        step.total = total;
        step.sampledAt = now;
    }

    public notePrefillTiming(timing: PrefillTiming, round = 0): void {
        let step = this.prefillSteps.get(round);
        if (!step) {
            step = { round, startedAt: Date.now() };
            this.prefillSteps.set(round, step);
        }
        const { tokens, elapsedMs, tokensPerSecond } = timing;
        step.timing = {
            tokens: tokens ?? step.timing?.tokens,
            elapsedMs: elapsedMs ?? step.timing?.elapsedMs,
            tokensPerSecond: tokensPerSecond ?? step.timing?.tokensPerSecond,
        };
    }

    private prefillMeasurements(step: PrefillStep): string {
        const rate = (n: number) => n.toLocaleString('en-US', {maximumFractionDigits: 1});
        const timing = step.timing;
        if (timing) {
            const tokens = timing.tokens !== undefined ? `${timing.tokens.toLocaleString('en-US')} tok` : '';
            const elapsed = timing.elapsedMs !== undefined ? `${(timing.elapsedMs / 1000).toFixed(2)}秒` : '';
            const speed = timing.tokensPerSecond !== undefined ? `${rate(timing.tokensPerSecond)} tok/s（バックエンド計測）` : '';
            return [tokens, elapsed, speed].filter(Boolean).join(' · ');
        }
        return step.observedRate !== undefined
            ? `${rate(step.observedRate)} tok/s（受信差分）` : '';
    }

    private prefillProgressLine(now: number): string | null {
        const step = this.prefill;
        if (!step) return null;
        const progress = step.done !== undefined && step.total !== undefined
            ? { done: step.done, total: step.total, layer: step.layer } : null;
        const line = formatPrefillProgress(0, now - step.startedAt, progress);
        const measurements = this.prefillMeasurements(step);
        if (!line && !measurements) return null;
        return [line, measurements].filter(Boolean).join(' · ') + (progress || measurements || step.round > 0 ? ` · Prefill #${step.round + 1}` : '');
    }

    private prefillHistoryLines(isComplete: boolean): string[] {
        const observed = [...this.prefillSteps.values()]
            .filter(step => (isComplete || step !== this.prefill) && (step.timing || step.done !== undefined));
        const lines = observed.slice(-6).map(step => {
            const counts = !step.timing && step.done !== undefined
                ? `${step.done.toLocaleString('en-US')} / ${step.total?.toLocaleString('en-US')} tok` : '';
            return `Prefill #${step.round + 1} · ${[counts, this.prefillMeasurements(step)].filter(Boolean).join(' · ')}`;
        });
        if (observed.length > lines.length) lines.unshift(`Prefill 計測: 直近${lines.length}回を表示`);
        return lines;
    }

    usageMetrics() {
        return {
            input: this.promptTokens, output: this.completionTokens,
            generatedSeconds: this.timedOutputSeconds,
            cached: this.cacheAvailable ? this.cacheTokens : undefined,
        };
    }

    /** Preserve usage from a failed attempt when a sanitized retry succeeds. */
    addUsageMetrics(metrics: ReturnType<StaffAIStreamState['usageMetrics']>): void {
        this.promptTokens += metrics.input;
        this.completionTokens += metrics.output;
        this.usageReceived ||= metrics.input > 0 || metrics.output > 0;
        this.timedOutputTokens += metrics.output;
        this.timedOutputSeconds += metrics.generatedSeconds;
        if (metrics.cached !== undefined) {
            this.cacheTokens += metrics.cached;
            this.cacheAvailable = true;
        }
    }

    /** Staff turn presentation. Neither reasoning, arguments, nor tool-result text are UI data. */
    renderRun(phase: StaffPhase, body: string, outcome?: StaffOutcome): {
        content: string; plainContent: string; embeds: APIEmbed[]; files?: InteractionEditReplyOptions['files'];
    } {
        const terminal = phase === 'final' || phase === 'error';
        const now = Date.now();
        const frame = ['◐','◓','◑','◒'][Math.floor(now / 1200) % 4];
        const elapsed = Math.max(0, Math.floor((now - this.startedAt) / 1000));
        const clock = [Math.floor(elapsed / 60), elapsed % 60].map(n => String(n).padStart(2, '0')).join(':');
        const active = this.tools.filter(tool => tool.phase === '準備中' || tool.phase === '実行中');
        const completed = this.tools.filter(tool => tool.phase === '完了').length;
        const failed = this.tools.filter(tool => tool.phase === '失敗').length;
        const prefill = terminal ? null : this.prefillProgressLine(now);
        const thinking = this.currentThinking;
        const state = phase === 'error' ? '処理終了 · 未完了'
            : terminal ? '完了'
            : prefill || this.prefill ? 'Context · 入力を処理中'
            : active.some(tool => tool.phase === '実行中') ? 'Running · ツール実行中'
            : active.length ? 'Calling · ツール呼び出しを生成中'
            : thinking ? 'Thinking · 推論中'
            : phase === 'draft' || this.drafting ? 'Responding · 回答を生成中'
            : 'Preparing · 次の処理を準備中';
        const statusIcon = phase === 'error' ? '⚠' : terminal ? '✓' : frame;
        const description = [
            '**' + statusIcon + ' ' + state + '**　' + clock,
            !terminal && thinking && !prefill ? '回答や次に使うツールを検討中' : '',
            prefill ?? '',
        ].filter(Boolean).join('\n');
        const fields: NonNullable<APIEmbed['fields']> = [];
        const visible = this.tools.filter(tool => active.includes(tool) || this.tools.slice(-6).includes(tool)).slice(-7);
        if (visible.length) {
            const rows = visible.map(tool => {
                const icon = tool.phase === '完了' ? '✓' : tool.phase === '失敗' ? '×' : frame;
                const duration = tool.startedAt === undefined ? '' : ' · ' + Math.max(0, ((tool.endedAt ?? now) - tool.startedAt) / 1000).toFixed(1) + 's';
                const detail = tool.phase === '実行中' ? '実行中' : tool.phase === '準備中' ? '実行待ち' : '';
                return icon + ' **' + staffPublicToolLabel(tool.name) + '**' + duration + (detail ? '\n　' + detail : '');
            });
            const hidden = this.tools.length - visible.length;
            if (hidden > 0) rows.unshift('… 以前の操作 ' + hidden + '件');
            fields.push({name:'Activity · ' + completed + ' 完了 / ' + failed + ' 失敗',value:rows.join('\n').slice(0,1024)});
        }
        const sourceLine = outcome?.kind === 'observation' ? outcome.sources.slice(0, 3)
            .map((url, index) => '[元の発言 ' + (index+1) + '](<' + url + '>)').join(' · ') : '';
        if (sourceLine) fields.push({name:'出典',value:sourceLine});
        const telemetry = [
            (this.responseModel?.state === 'verified' || this.responseModel?.state === 'alias'
                ? this.responseModel.reported
                : (this.responseModel?.requested ?? this.modelName) + '（要求）').slice(0,100),
            this.usageReceived ? '累計 ' + this.promptTokens.toLocaleString() + ' in / ' + this.completionTokens.toLocaleString() + ' out' : '',
            this.cacheAvailable ? 'Cache ' + this.cacheTokens.toLocaleString() + ' tok' : '',
            this.timedOutputSeconds > 0 ? (this.timedOutputTokens / this.timedOutputSeconds).toFixed(1) + ' tok/s' : '',
        ].filter(Boolean).join(' · ');
        const full = terminal || phase === 'draft'
            ? formatDiscordResponse(stripDiscordStreamMetadata(body)) : '';
        const plainStatus = ['Staff Agent · ' + state + ' · ' + clock,
            ...fields.map(field => field.name + '\n' + field.value),telemetry].join('\n').slice(0,1600);
        const useFile = terminal && full.length + plainStatus.length + 2 > DISCORD_LIMIT;
        const overflow = useFile ? '\n全文は添付の回答ファイルをご覧ください。' : '';
        const text = (max: number) => full ? clipDiscordResponse(full, Math.max(0,max-overflow.length)) + overflow : '';
        const plainContent = [text(DISCORD_LIMIT-plainStatus.length-2),plainStatus].filter(Boolean).join('\n\n');
        return {
            content:text(DISCORD_LIMIT),plainContent,
            embeds:[{title:'Staff Agent',color:phase==='error'?0xF59E0B:terminal?0x3BA55D:0x5865F2,
                description,fields,footer:{text:telemetry}}],
            ...(useFile?{files:[{attachment:Buffer.from(full,'utf8'),name:'ai-response.txt'}]}:{}),
        };
    }

    renderDiscord(isComplete = false, answer = ''): StaffAIReply {
        if (this.nativeCards) return this.renderNativeDiscord(isComplete, answer);
        const content = this.render(isComplete, answer);
        const full = formatDiscordResponse(stripDiscordStreamMetadata(answer));
        return {
            content,
            embeds: [] as [],
            allowedMentions: { parse: [] as [] },
            ...(isComplete && full && !content.includes(full)
                ? {files: [{attachment: Buffer.from(full, 'utf8'), name: 'ai-response.txt'}]} : {}),
        };
    }

    completedProgressDetails(): StaffAIProgressDetails | undefined {
        if (!this.nativeCards || this.tools.length < 3) return undefined;
        const {fields: _fields, ...summary} = this.renderNativeDiscord(true, '').embeds[0];
        // The live card's recent-history limit is unnecessary in a paginated viewer.
        summary.description = summary.description?.split('\n').filter(line => !line.startsWith('直近と実行中の')).join('\n');
        return {summary, entries: this.activities.map(item => item.kind === 'thinking'
            ? {kind: 'thinking', name: `💭 Thinking ${item.thinking.number} · 完了`,
                value: `${item.thinking.characters}文字を受信`, needsAttention: false}
            : {kind: 'tool', ...this.toolField(item.tool, Date.now(), true),
                needsAttention: item.tool.phase !== '完了'})};
    }

    private toolField(tool: ToolPreview, now: number, isComplete: boolean) {
        const info = {name:staffPublicToolLabel(tool.name),value:tool.phase};
        const detail = tool.phase === '準備中'
            ? isComplete ? '呼び出し未実行' : tool.argumentsComplete ? '引数の生成完了・実行待ち'
                : `引数を生成中（${tool.argumentCharacters ?? tool.arguments.length}文字）`
            : tool.startedAt !== undefined ? `${Math.max(0, Math.floor(((tool.endedAt ?? now) - tool.startedAt) / 1000))}秒` : '';
        return {name: info.name, value: [info.value, detail].filter(Boolean).join('\n'), inline: false};
    }

    private renderNativeDiscord(isComplete: boolean, answer: string) {
        const now = Date.now();
        const prefillLine = !isComplete ? this.prefillProgressLine(now) : null;
        const active = this.tools.filter(tool => tool.phase === '準備中' || tool.phase === '実行中');
        const completed = this.tools.filter(tool => tool.phase === '完了').length;
        const failed = this.tools.filter(tool => tool.phase === '失敗').length;
        // Keep active work visible even if newer calls have already finished.
        const history = this.activities.filter(item => !isComplete || item.kind === 'tool');
        const activeItems = history.filter(item => item.kind === 'tool' && active.includes(item.tool));
        const selected = new Set([...history.filter(item => !activeItems.includes(item))
            .slice(-Math.max(0, 8 - activeItems.length)), ...activeItems].slice(-8));
        const visible = history.filter(item => selected.has(item));
        const visibleTools = visible.filter(item => item.kind === 'tool').length;
        const description = [
            !isComplete ? active.length ? 'ツールを使用しています。'
                : (this.content || this.drafting) ? '回答を生成しています。' : this.hasReasoning ? 'Thinkingを受信しています。' : '💭 応答を準備しています。' : '',
            prefillLine ?? '',
            ...this.prefillHistoryLines(isComplete),
            isComplete && this.hasReasoning ? `💭 Thinking · 完了（${this.reasoningCharacters}文字）` : '',
            this.tools.length ? `ツール ${this.tools.length}件 · 完了 ${completed}件 · 失敗 ${failed}件` : '',
            isComplete && active.length ? `未完了 ${active.length}件` : '',
            history.length > visible.length ? `直近と実行中の進捗${visible.length}件（ツール${visibleTools}件）を表示` : '',
        ].filter(Boolean).join('\n');
        const fields = isComplete ? [] : visible.map(item => {
            if (item.kind === 'thinking') {
                const thinking = item.thinking;
                return {name: `💭 Thinking ${thinking.number} · ${thinking.finished ? '完了' : '処理中'}（${thinking.characters}文字）`,
                    value: thinking.finished ? '推論完了' : '推論中…', inline: false};
            }
            return this.toolField(item.tool, now, isComplete);
        });
        const speed = this.timedOutputSeconds > 0 ? (this.timedOutputTokens / this.timedOutputSeconds).toFixed(1) : '—';
        const tokens = this.usageReceived ? `合計 ${this.promptTokens + this.completionTokens} toks (in ${this.promptTokens} / out ${this.completionTokens})`
            : '合計 未取得 (API未提供)';
        const embed: APIEmbed = {
            title: isComplete ? failed || active.length ? '回答完了（一部ツールが失敗・未完了）' : '回答完了'
                : active.some(tool => tool.phase === '実行中') ? '🛠️ ツール実行中'
                : active.length ? '🧩 ツール呼び出しを生成中' : (this.content || this.drafting) ? '✍️ 回答を生成中' : this.hasReasoning && !prefillLine ? '💭 Thinking中' : prefillLine ? '⏳ 入力を読み込み中' : '💭 応答を準備中',
            color: isComplete ? failed || active.length ? 0xF4A261 : 0x47C989 : 0x53C4E6,
            ...(description ? {description} : {}),
            ...(fields.length ? {fields} : {}),
            footer: {text: `出力 ${speed} toks/s · ${tokens}`},
        };
        const full = formatDiscordResponse(stripDiscordStreamMetadata(answer));
        const overflow = full.length > DISCORD_LIMIT;
        return {content: full ? overflow ? clipDiscordResponse(full, isComplete ? 1900 : DISCORD_LIMIT)
            + (isComplete ? '\n\n全文は添付の回答ファイルをご覧ください。' : '') : full
            : isComplete ? '（応答なし）' : '', embeds: [embed], allowedMentions: {parse: [] as []},
            ...(isComplete && overflow ? {files: [{attachment: Buffer.from(full, 'utf8'), name: 'ai-response.txt'}]} : {})};
    }
}
