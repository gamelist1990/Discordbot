import { normalizeSearchText } from './SearchText.js';
import type { GuildEpisode } from './GuildEpisodeMemory.js';
import type { StaffMemory } from './StaffAIMemory.js';

/**
 * メモリー＆出来事ライブラリ（辞書式の閲覧用グルーピング）。
 *
 * 日次メモリー（日記）と蓄積された出来事エピソードを「年月 → 週 → 日記・出来事」の階層に統合する純粋関数群。
 * 週は日本時間のカレンダーで月曜始まりとし、週は「その週の月曜日が属する月」に帰属させる
 * （月をまたぐ週を分割しないため、月初の日曜などは前月の最終週に入る）。
 * 並びはすべて新しい順。日付は保存済みの JST 日付（YYYY-MM-DD）を正とする。
 */

export interface EpisodeLibraryItem {
    id: string;
    /** epoch ms */
    at: number;
    /** YYYY-MM-DD（日本時間） */
    date: string;
    /** 11月8日 */
    dateLabel: string;
    /** 19:24（日本時間） */
    timeLabel: string;
    actor: string;
    summary: string;
    channelName: string;
    /** 元の発言への Discord ジャンプリンク（材料がある場合のみ）。 */
    jumpUrl?: string;
}

export interface EpisodeLibraryDiaryItem {
    id: string;
    /** YYYY-MM-DD（日本時間） */
    date: string;
    /** 11月8日 */
    dateLabel: string;
    title: string;
    content: string;
    channelName: string;
    updatedAt: string;
    evidenceCount: number;
    editedByStaff?: boolean;
}

export interface EpisodeLibraryWeek {
    /** 週の月曜日 YYYY-MM-DD */
    key: string;
    /** 11月2日〜8日 / 10月26日〜11月1日 / 2026年12月28日〜2027年1月3日 */
    label: string;
    startDate: string;
    endDate: string;
    count: number;
    episodes: EpisodeLibraryItem[];
    diaries: EpisodeLibraryDiaryItem[];
}

export interface EpisodeLibraryMonth {
    /** YYYY-MM（週の月曜日の属する月） */
    key: string;
    /** 2026年11月 */
    label: string;
    count: number;
    weeks: EpisodeLibraryWeek[];
}

export interface EpisodeLibraryData {
    /** ストア全体の合計件数（出来事＋日記、検索前）。 */
    total: number;
    /** 検索で一致した合計件数（出来事＋日記）。 */
    matched: number;
    /** 出来事エピソードの総件数（検索前）。 */
    totalEpisodes: number;
    /** 検索で一致した出来事エピソード件数。 */
    matchedEpisodes: number;
    /** 日記（日次メモリー）の総件数（検索前）。 */
    totalDiaries: number;
    /** 検索で一致した日記件数。 */
    matchedDiaries: number;
    query: string;
    months: EpisodeLibraryMonth[];
}

const jstTimeFormat = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', hour12: false,
});

interface DateParts { y: number; m: number; d: number }

function parseDateParts(date: string): DateParts | null {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!match) return null;
    return { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
}

function formatDateParts(parts: DateParts): string {
    const mm = String(parts.m).padStart(2, '0');
    const dd = String(parts.d).padStart(2, '0');
    return `${parts.y}-${mm}-${dd}`;
}

function shiftDate(parts: DateParts, days: number): DateParts {
    const utc = new Date(Date.UTC(parts.y, parts.m - 1, parts.d + days));
    return { y: utc.getUTCFullYear(), m: utc.getUTCMonth() + 1, d: utc.getUTCDate() };
}

/** YYYY-MM-DD（日本時間のカレンダー日付）の属する週の月曜日を YYYY-MM-DD で返す。 */
export function mondayOfWeek(date: string): string {
    const parts = parseDateParts(date);
    if (!parts) return date;
    const utc = new Date(Date.UTC(parts.y, parts.m - 1, parts.d));
    // getUTCDay: 日曜=0 … 土曜=6。月曜始まりまでの戻り量は (day + 6) % 7。
    const back = (utc.getUTCDay() + 6) % 7;
    return formatDateParts(shiftDate(parts, -back));
}

function weekLabel(start: DateParts, end: DateParts): string {
    if (start.y !== end.y) {
        return `${start.y}年${start.m}月${start.d}日〜${end.y}年${end.m}月${end.d}日`;
    }
    if (start.m !== end.m) {
        return `${start.m}月${start.d}日〜${end.m}月${end.d}日`;
    }
    return `${start.m}月${start.d}日〜${end.d}日`;
}

function toLibraryItem(episode: GuildEpisode, guildId: string): EpisodeLibraryItem {
    const parts = parseDateParts(episode.date);
    const firstMessageId = episode.messageIds.find(id => /^\d{17,20}$/.test(id));
    return {
        id: episode.id,
        at: episode.at,
        date: episode.date,
        dateLabel: parts ? `${parts.m}月${parts.d}日` : episode.date,
        timeLabel: jstTimeFormat.format(new Date(episode.at)),
        actor: episode.actor,
        summary: episode.summary,
        channelName: episode.channelName,
        ...(firstMessageId && /^\d{17,20}$/.test(episode.channelId)
            ? { jumpUrl: `https://discord.com/channels/${guildId}/${episode.channelId}/${firstMessageId}` }
            : {}),
    };
}

function diaryDateOf(memory: StaffMemory): string {
    if (memory.day && parseDateParts(memory.day)) return memory.day;
    const match = /(\d{4}-\d{2}-\d{2})/.exec(memory.id) || /(\d{4}-\d{2}-\d{2})/.exec(memory.updatedAt);
    return match ? match[1] : '1970-01-01';
}

function toDiaryItem(memory: StaffMemory): EpisodeLibraryDiaryItem {
    const date = diaryDateOf(memory);
    const parts = parseDateParts(date);
    return {
        id: memory.id,
        date,
        dateLabel: parts ? `${parts.m}月${parts.d}日` : date,
        title: memory.title,
        content: memory.content,
        channelName: memory.sourceChannelName ?? '',
        updatedAt: memory.updatedAt,
        evidenceCount: memory.evidenceCount,
        ...(memory.editedByStaff ? { editedByStaff: true } : {}),
    };
}

/** 検索語を空白で割って正規化した語のリストにする（すべて部分一致で AND 検索）。 */
export function episodeQueryTerms(query: string): string[] {
    return normalizeSearchText(query).split(/\s+/).map(term => term.trim()).filter(Boolean);
}

function matchesQuery(episode: GuildEpisode, terms: string[]): boolean {
    if (!terms.length) return true;
    const haystack = normalizeSearchText(`${episode.summary} ${episode.actor} ${episode.channelName}`);
    return terms.every(term => haystack.includes(term));
}

function matchesDiaryQuery(memory: StaffMemory, terms: string[]): boolean {
    if (!terms.length) return true;
    const haystack = normalizeSearchText(`${memory.title} ${memory.content} ${memory.sourceChannelName ?? ''}`);
    return terms.every(term => haystack.includes(term));
}

/**
 * エピソード一覧（＋任意の日次メモリー/日記）を年月→週の階層に統合して組み立てる。
 * query が空でない場合は要約・話者・チャンネル名・日記本文への部分一致（単語AND）で絞り込んでから組み立てる。
 */
export function buildEpisodeLibrary(
    episodes: GuildEpisode[],
    options: { guildId: string; query?: string; dailyMemories?: StaffMemory[] },
): EpisodeLibraryData {
    const query = (options.query ?? '').trim();
    const terms = episodeQueryTerms(query);
    const filteredEpisodes = episodes.filter(episode => matchesQuery(episode, terms));
    const sortedEpisodes = [...filteredEpisodes].sort((a, b) => b.at - a.at);

    const dailyMemories = (options.dailyMemories ?? []).filter(memory => memory.kind === 'daily');
    const filteredDiaries = dailyMemories.filter(memory => matchesDiaryQuery(memory, terms));
    const sortedDiaries = [...filteredDiaries].sort((a, b) =>
        diaryDateOf(b).localeCompare(diaryDateOf(a)) || b.updatedAt.localeCompare(a.updatedAt),
    );

    type WeekBucket = { episodes: EpisodeLibraryItem[]; diaries: EpisodeLibraryDiaryItem[] };
    const monthMap = new Map<string, Map<string, WeekBucket>>();

    const getBucket = (date: string): WeekBucket => {
        const monday = mondayOfWeek(date);
        const monthKey = monday.slice(0, 7);
        let weeks = monthMap.get(monthKey);
        if (!weeks) {
            weeks = new Map();
            monthMap.set(monthKey, weeks);
        }
        let bucket = weeks.get(monday);
        if (!bucket) {
            bucket = { episodes: [], diaries: [] };
            weeks.set(monday, bucket);
        }
        return bucket;
    };

    for (const episode of sortedEpisodes) {
        getBucket(episode.date).episodes.push(toLibraryItem(episode, options.guildId));
    }
    for (const memory of sortedDiaries) {
        const diary = toDiaryItem(memory);
        getBucket(diary.date).diaries.push(diary);
    }

    const months: EpisodeLibraryMonth[] = [...monthMap.entries()]
        .sort((a, b) => b[0].localeCompare(a[0]))
        .map(([monthKey, weeks]) => {
            const [y, m] = monthKey.split('-').map(Number);
            const weekList: EpisodeLibraryWeek[] = [...weeks.entries()]
                .sort((a, b) => b[0].localeCompare(a[0]))
                .map(([monday, bucket]) => {
                    const start = parseDateParts(monday) ?? { y, m, d: 1 };
                    const end = shiftDate(start, 6);
                    return {
                        key: monday,
                        label: weekLabel(start, end),
                        startDate: monday,
                        endDate: formatDateParts(end),
                        count: bucket.episodes.length + bucket.diaries.length,
                        episodes: bucket.episodes,
                        diaries: bucket.diaries,
                    };
                });
            return {
                key: monthKey,
                label: `${y}年${m}月`,
                count: weekList.reduce((sum, week) => sum + week.count, 0),
                weeks: weekList,
            };
        });

    return {
        total: episodes.length + dailyMemories.length,
        matched: filteredEpisodes.length + filteredDiaries.length,
        totalEpisodes: episodes.length,
        matchedEpisodes: filteredEpisodes.length,
        totalDiaries: dailyMemories.length,
        matchedDiaries: filteredDiaries.length,
        query,
        months,
    };
}
