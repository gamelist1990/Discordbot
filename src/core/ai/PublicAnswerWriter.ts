import { OpenAIChatManager, type GenerateTextOptions } from './OpenAIChatManager.js';
import { ModelRequestBudget } from './ChatGPTClient.js';
import { PublicAnswer, PUBLIC_ANSWER_ATTEMPTS, type AnswerContext, type BoundaryMessage, type WorkerFindings } from './PublicAnswerBoundary.js';
import { staffAILocalNow } from './StaffAITimeContext.js';
import { extractWorkerFindings, FINDINGS_PROTOCOL } from './WorkerFindings.js';

/** Fresh, tool-free clients: no working transcript, callbacks, or registered effects. */
export async function writePublicAnswer(context: AnswerContext, options: GenerateTextOptions = {}): Promise<PublicAnswer> {
    return PublicAnswer.write(withNow(context), generator(options, PUBLIC_ANSWER_ATTEMPTS * 2), options.signal);
}

export async function reviewPublicAnswer(context: AnswerContext, body: string, options: GenerateTextOptions = {}): Promise<PublicAnswer> {
    return PublicAnswer.review(withNow(context), body, generator(options, 1), options.signal);
}

/** Dedicated final worker phase: receives only tool data, never worker free-form text.
 * A missing/malformed digest leaves raw references available; cancellation still stops the turn. */
export async function summarizeWorkerFindings(context: Pick<AnswerContext, 'request' | 'now'>,
    tools: readonly unknown[], options: GenerateTextOptions = {}): Promise<WorkerFindings | undefined> {
    options.signal?.throwIfAborted();
    if (!tools.length) return;
    try {
        const raw = await generator(options, 1)([
            {role:'system', content:FINDINGS_PROTOCOL},
            {role:'user', content:JSON.stringify({...withNow(context), tools})},
        ], 'findings');
        options.signal?.throwIfAborted();
        return extractWorkerFindings(raw);
    } catch {
        options.signal?.throwIfAborted();
        return;
    }
}

function withNow(context: AnswerContext): AnswerContext {
    return {...context, now:context.now ?? staffAILocalNow()};
}

function generator(options: GenerateTextOptions, requests: number) {
    const budget = new ModelRequestBudget(requests);
    const generate = async (messages: BoundaryMessage[], phase: 'write' | 'review' | 'findings') => {
        const manager = new OpenAIChatManager({suppressContentDiagnostics:true});
        let raw = '';
        await manager.streamResponseText(messages, delta => {
            if (delta.type === 'text') raw += delta.text;
        }, {
            model:options.model, strictModel:true,
            signal:options.signal, priority:options.priority,
            maxTokens:phase === 'write' ? (options.maxTokens ?? 8192) : 2048,
            reasoningEffort:'medium', chatTemplateKwargs:{enable_thinking:true},
            disableTools:true, allowedToolNames:[], maxToolRounds:0,
            requireCompletedResponse:true, suppressToolTurnText:true, nativeToolsOnly:true,
            maxRateLimitRounds:0, requestBudget:budget,
            includeUsage:true, usageContext:{...options.usageContext,
                purpose:(options.usageContext?.purpose ?? 'public-answer')+'-'+phase},
            // Telemetry is status-only. No answer preview/raw text callbacks cross this boundary.
            onPrefillStart:options.onPrefillStart, onPrefillProgress:options.onPrefillProgress,
            onPrefillTiming:options.onPrefillTiming,
        });
        return raw;
    };
    return generate;
}
