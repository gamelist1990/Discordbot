import { isUnverifiedDiscordPostClaim, protectStaffAnswerFromHistoryLeak, recoverStaffFinalAnswer, staffNarrationDetected, staffVisibleAnswer } from './StaffAIAnswerIntegrity.js';
import type { StaffOutcome } from './StaffAITurn.js';

type Recovery = Parameters<Parameters<typeof recoverStaffFinalAnswer>[1]>[0];
type Phase = 'prepare' | 'answer' | 'drawing' | 'drawing-retry' | 'recover' | 'final';
type Drawing = {
    generate: () => Promise<void>;
    retryWithoutThinking: () => Promise<void>;
    verified: () => string | null;
    failure: () => string | null;
    onRefinementFailed: (error: unknown) => void;
};
interface Pipeline {
    signal: AbortSignal;
    prepare?: () => Promise<void>;
    run: () => Promise<void>;
    read: () => string;
    reset: () => void;
    recover: (options: Recovery) => Promise<void>;
    withUploadedFiles: (text: string) => string | null;
    requireUploadedFiles?: boolean;
    drawing?: Drawing;
    observation?: {
        required: () => boolean;
        resolve: (text: string) => StaffOutcome | undefined;
        continue: () => Promise<void>;
        excerptFallback: () => StaffOutcome | undefined;
        failure: () => StaffOutcome;
    };
    retryBareAcknowledgment?: boolean;
    onPhase?: (phase: Phase) => void;
}

function clean(answer: string): string {
    return protectStaffAnswerFromHistoryLeak(staffVisibleAnswer(answer), false);
}

function isBareAcknowledgment(answer: string): boolean {
    return /^(?:了解(?:です|しました)?|承知(?:です|しました)?|分かりました|わかりました|はい|OK)[。.!！\s]*$/iu.test(answer.trim());
}

/** Owns the turn, not the Discord message. One deadline for every phase. */
export async function runStaffAIResponseHarness(p: Pipeline): Promise<StaffOutcome> {
    const step = (phase: Phase): void => {
        p.signal.throwIfAborted();
        p.onPhase?.(phase);
    };
    if (p.prepare) {
        step('prepare');
        await p.prepare();
    }
    const drawing = p.drawing;
    if (drawing) {
        step('drawing');
        try {
            await drawing.generate();
        } catch (error) {
            // A confirmed post survives failed refinements. An unconfirmed timeout
            // never justifies a second image post.
            if (drawing.verified() !== null) drawing.onRefinementFailed(error);
            else {
                if (!(error instanceof Error) || !error.message.includes('Required tool was not called: draw_image')) throw error;
                step('drawing-retry');
                await drawing.retryWithoutThinking();
            }
        }
        const posted = drawing.verified();
        if (posted === null) {
            const failure = drawing.failure();
            throw new Error(failure
                ? '画像の編集・投稿に失敗しました: ' + failure.slice(0, 280)
                : '画像生成ツールの呼び出しがありませんでした。画像は投稿していません。');
        }
        p.onPhase?.('final');
        return {kind:'answer', body:posted};
    }

    step('answer');
    try { await p.run(); }
    catch (error) {
        const verified = p.requireUploadedFiles ? p.withUploadedFiles('') : null;
        if (verified) return {kind:'answer', body:'確認できた添付はこちらです。残りの処理は確認できませんでした。\n' + verified};
        throw error;
    }
    const first = clean(p.read());
    if (p.observation?.required()) {
        const initial = p.observation.resolve(first);
        if (initial) return initial;
        step('recover');
        p.reset();
        await p.observation.continue();
        step('final');
        return p.observation.resolve(clean(p.read())) ?? p.observation.excerptFallback() ?? p.observation.failure();
    }
    const existingFile = p.withUploadedFiles(first);
    if (existingFile?.trim()) {
        p.onPhase?.('final');
        return {kind:'answer', body:existingFile};
    }
    if (p.requireUploadedFiles) return {kind:'error', body:'ファイルの添付を確認できませんでした。Discordに添付がないか確認してから、ファイル名を指定して試してください。'};
    if (isUnverifiedDiscordPostClaim(first))
        return {kind:'error', body:'別途投稿したことは確認できません。投稿が必要なら、投稿先と内容を指定してください。'};
    const missing = p.retryBareAcknowledgment && isBareAcknowledgment(first) ? '' : first;
    let recoveredText = '';
    const result = await recoverStaffFinalAnswer(missing, async options => {
        step('recover');
        p.reset();
        await p.recover(p.retryBareAcknowledgment
            ? { ...options, reasoningEffort: 'xhigh', chatTemplateKwargs: { enable_thinking: true } }
            : options);
        recoveredText = p.read();
        return clean(recoveredText);
    });
    const verified = clean(result);
    // Planning narration is unseparable from the answer and must never be published.
    if (staffNarrationDetected(recoveredText) && !verified.trim())
        return {kind:'error', body:'思考や方針の文だけが返ってきたため、本文としては投稿していません。依頼をもう一度、短く指定してください。'};
    if (isUnverifiedDiscordPostClaim(verified))
        return {kind:'error', body:'別途投稿したことは確認できません。投稿が必要なら、投稿先と内容を指定してください。'};
    if (!verified.trim() || (p.retryBareAcknowledgment && isBareAcknowledgment(verified))) throw new Error('The model completed without final answer text');
    step('final');
    return {kind:'answer', body:verified};
}
