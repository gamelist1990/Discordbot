import type { ChatOptions } from '../../../core/ai/ChatGPTClient.js';
import { ToolProtocolTextFilter } from '../../../core/ai/ToolProtocolTextFilter.js';

export function isStaffReasoningDump(answer: string): boolean {
    return /^\s*(?:#{1,6}\s*)?(?:\*\*)?思考過程\s*[：:]/u.test(answer)
        || staffNarrationDetected(answer);
}

export function staffNarrationDetected(answer: string): boolean {
    const text = answer.normalize('NFKC');
    const persona = /(?:ペルソナ|人格設定|キャラクター設定|ロール設定|システムプロンプト)(?:（[^）]{0,24}）)?(?:に|の指示に)(?:基づ|沿|従|よ)/u.test(text);
    const selfTurn = /(?:ユーザー|相手|依頼者)の(?:依頼|要求|質問|入力)|(?:この|その)情報(?:だけ)?では.{0,60}(?:できない|判断でき|把握でき|分からな)|情報が(?:取得|得られ|足り)な(?:い|かった)/u.test(text);
    const outputPlan = /(?:返答|回答|返信|応答|報告|説明|伝え|述べ|書い)(?:する|します|しよう|すべき|する必要|した方|する方針|するのが)/u.test(text);
    const attempt = /(?:取得|検索|確認|読み込み|読み取|参照)を(?:試み|行っ|しようと)|(?:取得|検索|確認)(?:したところ|してみた)|エラーが返ってきた|ツール(?:を)?(?:使|呼)/u.test(text);
    const cannotContinue = /これ以上(?:の)?(?:会話|応答|回答|やり取り)(?:は|が)?(?:できない|続けられない)|それ以上の(?:会話|やり取り)(?:は|が)?(?:できない|不要)/u.test(text);
    const planHeading = /(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?(?:対応方針|回答方針|応答方針|返答方針|内部推論|Reasoning|Thought process)(?:\*\*)?\s*[：:]/iu.test(text);
    const personaMeta = /(?:ペルソナ|人格設定|サーバーの話し方|システムプロンプト).{0,100}(?:維持|従う|守る|考慮)/u.test(text);
    const finalMeta = /(?:最終的な回答|最終回答|最終的な返答|最終応答).{0,120}(?:伝える形|返す形|まとめる形|口調に合わせ|として返|を書く|とする|を生成|を伝え|を返す)/u.test(text);
    const roleMeta = /(?:ペルソナ|人格設定|キャラクター設定|サーバーの話し方).{0,60}(?:口調に合わせ|に合わせる|に沿って|を維持|に従う)/u.test(text);
    const taskMeta = /(?:これで(?:タスク|依頼|作業)(?:は|が)完了|タスクは完了した|依頼を遂行した)/u.test(text);
    // Work-report style: the model narrates the request and its own legwork
    // (「ユーザーは…と依頼した」「私は…を実行し、…を取得した」) and lays out
    // 対応方針/出力構成 before the answer. That whole report is internal
    // process, not a chat reply, no matter how the answer reads after it.
    const requestRestated = /(?:ユーザー|依頼者|本人)は「[^」]{1,100}」と(?:依頼|質問|指示)/u.test(text)
        || /(?:ユーザー|依頼者|本人)は「[^」]{1,100}」[^。]{0,40}(?:求めている|探している|希望している)/u.test(text);
    const workLog = /私(?:は|が)[^。]{0,48}(?:を実行|を取得|を検索|を確認)(?:し|した)/u.test(text)
        || /(?:^|[。\n])\s*`?[A-Za-z][A-Za-z0-9_]{2,}`?\s*を実行(?:し|した)/u.test(text);
    const reportHeading = /(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?(?:対応方針|出力構成|検索結果から|判明したこと|結果の分析|分析結果)(?:\*\*)?\s*[：:]/u.test(text)
        || /検索結果から以下のことが判明/u.test(text);
    const workReport = (requestRestated || workLog) && (reportHeading || workLog && requestRestated || /キャラクター設定|ペルソナ/u.test(text));
    return workReport
        || isStaffPlanningDump(text)
        || persona && (selfTurn || attempt || cannotContinue)
        || selfTurn && (outputPlan || planHeading || personaMeta || finalMeta || roleMeta)
        || taskMeta && (finalMeta || roleMeta)
        || attempt && cannotContinue;
}

// Planning dumps: after tool rounds the model sometimes writes its whole
// composition process on the text channel — restating the request, logging
// the tool call, summarising results, then planning the reply against the
// persona ("回答構成案", "トーンチェック") before the actual answer. The
// planning is internal process; only a clean tail after it may be shown.
const PLANNING_STRONG: readonly RegExp[] = [
    /(?:ユーザー|依頼者|本人)は「[^」]{1,100}」/u,
    /(?:ユーザー|依頼者)の意図は「[^」]{1,100}」/u,
    /現在の会話は[^。]{0,48}行われている/u,
    /(?:投稿|送信)は(?:実行しない|保留|見送)/u,
    /(?:ツール|関数)を実行(?:し|した)/u,
    /`?[A-Za-z][A-Za-z0-9_]{2,}`?\s*(?:ツール)?\s*を実行(?:し|した)/u,
    /(?:キャラクター設定|ペルソナ|性格設定|サーバーの話し方|話し方設定)[（(はにをの、,や]/u,
    /(?:自然な会話|口語|話し言葉)[^。\n]{0,28}(?:として)?(?:出力|返答|回答|返信)する[。．]/u,
    /（※[^）]{0,140}(?:判断が難しい|判断に迷う|問題ない|ものとする)[^）]{0,40}）/u,
    /`[a-z][a-z0-9_]{3,}`[^。\n]{0,16}の結果/u,
    /(?:The user asked|tool was called|successfully returned|Analyze the previous tool output)/u,
    /(?:The persona is|The response should|The request is fulfilled|match the persona)/u,
    /"kind"\s*:\s*"prior human request"|"referencedAnswer"\s*:/u,
    /最終回答は[^。\n]{0,24}(?:のみ|だけ)/u,
    /ユーザーに提供します|ツール呼び出しは不要/u,
    /過去のやり取りで「/u,
    /(?:ユーザー|依頼者)が求めているのは/u,
    /応答は[^。\n]{0,48}形が良い/u,
    /（自己評価[^）]{0,60}）/u,
];
const PLANNING_WEAK: readonly RegExp[] = [
    /(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?(?:結果の要約|結果の分析|分析結果|対応方針|出力構成|回答構成案|トーンチェック|構成案)(?:\*\*)?\s*[：:]?/u,
    /(?:^|\n)\s*(?:\*\*)?結論[：:]/u,
    /現在の状況でできること[：:]/u,
    /(?:^|\n)\s*[*・-]\s*(?:一人称|口調|文の長さ|トーン|語尾)[：:]/u,
];

export function staffPlanningSignalCount(text: string): number {
    const normalized = text.normalize('NFKC');
    return PLANNING_STRONG.filter(pattern => pattern.test(normalized)).length * 2
        + PLANNING_WEAK.filter(pattern => pattern.test(normalized)).length;
}

export function isStaffPlanningDump(text: string): boolean {
    const normalized = text.normalize('NFKC');
    const strong = PLANNING_STRONG.filter(pattern => pattern.test(normalized)).length;
    const weak = PLANNING_WEAK.filter(pattern => pattern.test(normalized)).length;
    return strong >= 1 && strong + weak >= 2 || strong + weak >= 3;
}

/** Cut a planning prefix when the real answer follows it; otherwise fail closed. */
function salvageAfterPlanning(text: string): string {
    const pivotPattern = /(?:として出力する|として返す|口語で返す|話し言葉で返す|会話として出力する)[。．]/gu;
    let match: RegExpExecArray | null;
    let pivotEnd = -1;
    while ((match = pivotPattern.exec(text)) !== null) pivotEnd = match.index + match[0].length;
    if (pivotEnd > 0 && isStaffPlanningDump(text.slice(0, pivotEnd))) {
        let rest = text.slice(pivotEnd).trim();
        const note = /^\s*（※[^）]*）/u.exec(rest);
        if (note) rest = rest.slice(note[0].length).trim();
        const sentences = rest.split(/(?<=[。！？])/u);
        let index = 0;
        while (index < sentences.length - 1 && staffPlanningSignalCount(sentences[index]) > 0) index++;
        rest = sentences.slice(index).join('').trim();
        if (rest && !staffNarrationDetected(rest)) return rest;
    }
    const paragraphs = text.split(/\n{2,}/u);
    const droppable = (paragraph: string): boolean => {
        const normalized = paragraph.normalize('NFKC');
        return PLANNING_STRONG.some(pattern => pattern.test(normalized))
            || /(?:対応方針|出力構成|回答構成案|トーンチェック)[：:]/u.test(normalized)
            || /^\s*（補足）/u.test(normalized)
            || /現在の会話の文脈|取得した(?:履歴|メッセージ)は|特定することはできない|提示してもらう必要がある/u.test(normalized)
            || /過去の履歴には「|現在の状況でできること[：:]|取得は完了したが|提示を求めるのが最善/u.test(normalized)
            || /(?:^|\n)\s*結論[：:]|に徹する[。．]/u.test(normalized);
    };
    let first = 0;
    while (first < paragraphs.length && droppable(paragraphs[first])) {
        if (first === paragraphs.length - 1) {
            // The answer may be glued after reply-strategy sentences in the
            // final paragraph; strip those sentences instead of dropping all.
            let rest = paragraphs[first].trim();
            for (let i = 0; i < 3; i++) {
                const stripped = rest.replace(/^[^。\n]{0,80}?(?:形が良い|のが最善である|に徹する)[。．]\s*/u, '');
                if (stripped === rest) break;
                rest = stripped.trim();
            }
            if (rest && rest !== paragraphs[first].trim() && !staffNarrationDetected(rest)) return rest;
        }
        first++;
    }
    if (first > 0 && first < paragraphs.length) {
        const rest = paragraphs.slice(first).join('\n\n').trim();
        if (rest && !staffNarrationDetected(rest)) return rest;
    }
    // Single-block dumps (no paragraph breaks, often English work logs or
    // echoed history records): drop every meta sentence and keep the rest.
    const sentences = text.split(/(?<=[。！？])|(?<=\.\s)/u).map(s => s.trim()).filter(Boolean);
    const dropSentence = (s: string): boolean => staffPlanningSignalCount(s) > 0
        || /^(?:したがって|そのため)[、,]/u.test(s)
        || /記録されてい(?:ます|る)[。．]?$/u.test(s)
        || /^[\s`"'\]}\)、,.:：・\-—]+$/u.test(s);
    const kept = sentences.filter(s => !dropSentence(s));
    if (kept.length && kept.length < sentences.length) {
        const rest = kept.join('').trim().replace(/^[\s）)］｝」』]+/u, '');
        if (rest && !staffNarrationDetected(rest)) return rest;
    }
    return '';
}

/** Retain only an explicitly labelled answer; unlabelled thought fails closed. */
export function stripStaffReasoningSection(answer: string): string {
    if (!isStaffReasoningDump(answer)) return answer;
    const final = /\n[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*)?(?:最終回答|回答|返答|結論|Final Answer|Answer)(?:[ \t]*[：:][ \t]*(?:\*\*)?|(?:\*\*)?[ \t]*\r?\n)/iu.exec(answer);
    return final ? answer.slice(final.index + final[0].length).trim() : '';
}

// Some native backends emit self-instructions on the visible text channel.
const internalNarration = /(?:この情報に基づいて.{0,36}(?:伝える|必要)|ユーザーに.{0,44}(?:伝える必要|フィードバック|報告する)|ユーザーの依頼.{0,30}(?:含む|タスク遂行)|現在の指示は|内部的には|エラー.{0,32}報告する(?:のが最善)?|Botの応答は.{0,30}(?:望ましい|話し言葉)|システム的な制約.{0,35}(?:簡潔に|ユーザーに)伝える)/u;
function removeInternalNarration(text:string):string {
    const lines=text.split('\n');
    const flagged=lines.map(line=>internalNarration.test(line));
    if(!flagged.some(Boolean))return text;
    const last=flagged.lastIndexOf(true);
    const tail=lines.slice(last+1).join('\n').trim();
    return tail||'';
}

/** Shared by plain previews, native cards and overflow attachments. */
export function staffVisibleAnswer(answer: string): string {
    const protocol = new ToolProtocolTextFilter();
    const text = protocol.push(answer) + protocol.finish();
    if (protocol.detected) return '';
    if (isStaffPlanningDump(text)) return salvageAfterPlanning(text);
    return removeInternalNarration(stripStaffReasoningSection(text))
        .replace(/^\s*（(?:自己修正|自省|反省)[：:][^）]*）\s*/u, '');
}

/** Posting has a separate receipt path; generated prose is not a Discord receipt. */
export function isUnverifiedDiscordPostClaim(answer: string): boolean {
    return /^(?:\s*[\p{Extended_Pictographic}✓✅⚠️*#-]+\s*)?(?:[^。\n]{0,45}(?:に|へ))?(?:投稿|送信)(?:が|を)?(?:しました|しましたよ|したよ|しといた|しておいた|完了(?:しました)?)(?:[。！\s]|$)/mu.test(answer)
        || /\b(?:I (?:just )?posted (?:it|that)|posted (?:to|in) #|message sent successfully)\b/iu.test(answer);
}

type RecoveryOptions = Pick<ChatOptions, 'maxTokens' | 'reasoningEffort' | 'chatTemplateKwargs'>;

/** One recovery attempt for empty/reasoning-only final turns, never a retry loop. */
export async function recoverStaffFinalAnswer(answer: string,
    retry: (options: RecoveryOptions) => Promise<string>): Promise<string> {
    if (answer.trim() && !isStaffReasoningDump(answer)) return answer;
    return stripStaffReasoningSection(await retry({
        maxTokens: 8192, reasoningEffort: 'none', chatTemplateKwargs: { enable_thinking: false },
    }));
}

/**
 * Guard the /staff ai answer from echoes of Discord channel-history metadata.
 * A text-only model output must not masquerade as a fresh uploaded picture.
 */
export function protectStaffAnswerFromHistoryLeak(answer: string, verifiedDrawing: boolean): string {
    if (verifiedDrawing) return answer;
    const imageClaim = /(?:^|\n)\s*(?:🎨\s*)?[A-Za-z0-9][A-Za-z0-9._-]*\.png\s*[（(](?:\d+回目?の描画|\d+回の描画で完了)[）)]/im.test(answer);
    const copiedAttachment = /\[添付:\s*(?:画像|ファイル):\s*[^\]\n]{1,200}\]/.test(answer);
    if (imageClaim && copiedAttachment) {
        // The tool did not confirm a Discord upload. Never repeat fabricated
        // "attached" metadata as if it were an actual attachment.
        return '⚠️ 過去の画像投稿の情報が回答に混入しました。今回、新しい画像の生成・添付は確認できていません。画像を作る場合は、作りたい絵を「描いて」と指定してください。';
    }
    // Provenance brackets belong to prompt context only, never to the answer.
    return answer
        .replace(/(?:^|\n)\s*\[添付:\s*[^\]\n]*\]/g, '')
        .replace(/(?:^|\n)\s*\[この投稿の返信先:\s*[^\]\n]*\](?:[^\n]*)?/g, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}
