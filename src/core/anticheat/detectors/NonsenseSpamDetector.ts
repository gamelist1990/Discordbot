import type { Message } from 'discord.js';
import type { Detector, DetectionContext, DetectionResult } from '../types.js';
import { getDetectorConfig, getEffectiveContent } from '../utils.js';

const POS_LABELS = /\[(?:感動詞|名詞|動詞|助詞|助動詞|形容動詞|形容詞|副詞|連体詞|接続詞|代名詞|数詞|接頭詞|接尾詞|補助動詞|記号)\]/g;
const MENTION = /<@(?:!|&)?\d{10,20}>/g;
const URL = /(?:https?:\/\/|www\.)[^\s<>]+/gi;

function setting(value: unknown, fallback: number, lower: number, upper: number): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= lower
        ? Math.min(upper, Math.floor(parsed))
        : fallback;
}

export interface NonsenseSpamAnalysis {
    kind: 'pos-label-flood' | 'latin-noise' | null;
    mentionCount: number;
    posLabelCount: number;
    latinCharacterCount: number;
    longRunCount: number;
    longRunCharacterCount: number;
}

/** A conservative, deterministic high-confidence spam check, not a language-quality classifier. */
export function analyzeNonsenseSpam(content: string, options: Record<string, unknown> = {}): NonsenseSpamAnalysis {
    const minPosLabels = setting(options.minPosLabels, 14, 8, 100);
    const minLatinCharacters = setting(options.minLatinCharacters, 120, 70, 1500);
    const minRunLength = setting(options.minRunLength, 24, 12, 150);
    const minLongRuns = setting(options.minLongRuns, 2, 2, 30);
    const noMentionLatinCharacters = setting(options.noMentionLatinCharacters, 260, 150, 1800);

    const withoutCode = content.normalize('NFKC')
        .replace(/\x60{3}[\s\S]*?\x60{3}/g, ' ')
        .replace(/\x60[^\x60\n]+\x60/g, ' ')
        .replace(URL, ' ');
    const mentions = withoutCode.match(MENTION) || [];
    const withoutMentions = withoutCode.replace(MENTION, ' ').replace(/<a?:[A-Za-z0-9_]+:\d+>/g, ' ');
    const posLabels = withoutMentions.match(POS_LABELS) || [];
    const japaneseOutsideLabels = (withoutMentions.replace(POS_LABELS, '').match(/[一-龠々ぁ-ゖァ-ヺ]/g) || []).length;
    const posCoverage = posLabels.reduce((sum, label) => sum + label.length, 0) / Math.max(1, withoutMentions.trim().length);
    const bare = withoutMentions.replace(POS_LABELS, ' ');
    const latinCharacterCount = (bare.match(/[A-Za-z]/g) || []).length;
    // Spammers often insert ^ ; or digits inside unbroken roman runs.
    const tokens = bare.match(/[A-Za-z][A-Za-z0-9;:^']*/g) || [];
    const longRuns = tokens.filter(token => token.length >= minRunLength);
    const longRunCharacterCount = longRuns.reduce((sum, run) => sum + (run.match(/[A-Za-z]/g) || []).length, 0);

    // Mixed-script spam often inserts the same short Japanese phrase between
    // otherwise unbroken random Latin runs. A blanket Japanese character limit
    // lets those messages bypass the original check. Only relax it when the
    // Japanese fragments themselves are highly repetitive and a small minority
    // of the content, so normal Japanese prose remains exempt.
    const japaneseFragments = bare.match(/[一-龠々ぁ-ゖァ-ヺー]{3,}/g) || [];
    const fragmentCounts = new Map<string, number>();
    for (const fragment of japaneseFragments) {
        fragmentCounts.set(fragment, (fragmentCounts.get(fragment) || 0) + 1);
    }
    const repeatedJapaneseChars = japaneseFragments.reduce((sum, fragment) =>
        sum + ((fragmentCounts.get(fragment) || 0) >= 2 ? fragment.length : 0), 0);
    const mixedJapaneseFiller = japaneseOutsideLabels > 8
        && japaneseOutsideLabels <= Math.min(120, latinCharacterCount * 0.25)
        && repeatedJapaneseChars / japaneseOutsideLabels >= 0.8
        && [...fragmentCounts.values()].some(count => count >= 2);

    let kind: NonsenseSpamAnalysis['kind'] = null;
    if (posLabels.length >= minPosLabels && posCoverage >= 0.72 && japaneseOutsideLabels <= 5) {
        kind = 'pos-label-flood';
    } else if (latinCharacterCount >= minLatinCharacters
        && longRuns.length >= minLongRuns
        && longRunCharacterCount >= minLatinCharacters * 0.85
        && longRunCharacterCount / latinCharacterCount >= 0.8
        && (japaneseOutsideLabels <= 8 || mixedJapaneseFiller)
        && (mentions.length >= 1 || latinCharacterCount >= noMentionLatinCharacters)) {
        kind = 'latin-noise';
    }

    return {
        kind, mentionCount: mentions.length, posLabelCount: posLabels.length,
        latinCharacterCount, longRunCount: longRuns.length, longRunCharacterCount
    };
}

export class NonsenseSpamDetector implements Detector {
    name = 'nonsenseSpam';

    async detect(message: Message, context: DetectionContext): Promise<DetectionResult> {
        const detector = getDetectorConfig(context, this.name);
        const analysis = analyzeNonsenseSpam(getEffectiveContent(message), detector.config);
        if (!analysis.kind) return { scoreDelta: 0, reasons: [] };
        return {
            // Default score=0: delete only this message, no bulk 10-minute cleanup.
            scoreDelta: detector.score,
            reasons: [analysis.kind === 'pos-label-flood'
                ? '品詞タグを大量に並べた意味不明な投稿を検知しました'
                : '無意味な英数字の長文を含むスパムを検知しました'],
            metadata: { ...analysis },
            deleteMessage: detector.deleteMessage !== false
        };
    }
}
