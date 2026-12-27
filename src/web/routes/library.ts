import { Router, Request, Response } from 'express';
import { ChannelType, PermissionsBitField } from 'discord.js';
import type { BotClient } from '../../core/platform/BotClient.js';
import type { SettingsSession } from '../types/index.js';
import { staffMemoryList } from '../../core/ai/StaffAIMemory.js';
import { buildEpisodeLibrary } from '../../core/ai/EpisodeLibrary.js';
import { Logger } from '../../utils/Logger.js';
import {
    getCachedDopagakiShortOnly,
    getDopagakiCatalogForGuild,
    recordDopagakiView,
    resolveDopagakiAudioFile,
    toggleDopagakiLike,
    type DopagakiDiaryInput,
} from '../services/DopagakiShortsService.js';
import { exportDopagakiShortMp4 } from '../services/DopagakiVideoExportService.js';

function stripMarkdownPreview(md: string, maxLen = 160): string {
    const plain = md
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/[*_~>]+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return plain.length > maxLen ? `${plain.slice(0, maxLen)}…` : plain;
}

function getGuildIconUrl(guildId: string, icon: string | null | undefined): string | null {
    if (!icon) return null;
    if (/^https?:\/\//.test(icon)) return icon;
    const ext = icon.startsWith('a_') ? 'gif' : 'png';
    return `https://cdn.discordapp.com/icons/${guildId}/${icon}.${ext}?size=128`;
}

/**
 * 一般サーバーメンバー向け「日記・出来事図書館」API
 * - Discord OAuth ログイン済みかつ該当サーバーの現在のメンバーであれば閲覧可能（Staff権限不要）
 * - チャンネル単位で ViewChannel 権限がないプライベートチャンネルの日記は除外
 */
export function createLibraryRoutes(sessions: Map<string, SettingsSession>, botClient: BotClient): Router {
    const router = Router();

    function requireLogin(req: Request, res: Response): SettingsSession | null {
        const sessionId = req.cookies?.sessionId;
        const session = sessionId ? sessions.get(sessionId) : undefined;
        if (!session?.userId) {
            res.status(401).json({ error: 'Discordでログインしてください' });
            return null;
        }
        return session;
    }

    async function resolveAccessibleDiary(
        req: Request,
        res: Response,
    ): Promise<DopagakiDiaryInput | null> {
        const session = requireLogin(req, res);
        if (!session) return null;

        const guildId = String(req.params.guildId || '').trim();
        if (!/^\d{17,20}$/.test(guildId)) {
            res.status(400).json({ error: 'サーバーIDが不正です' });
            return null;
        }

        const rawRecordId = String(req.params.recordId || '').trim();
        let recordId = rawRecordId;
        try {
            recordId = decodeURIComponent(rawRecordId);
        } catch {
            // Keep raw value if already decoded
        }
        if (!recordId || recordId.length > 200) {
            res.status(400).json({ error: '日記IDが不正です' });
            return null;
        }

        const guild = botClient.client.guilds.cache.get(guildId)
            ?? await botClient.client.guilds.fetch(guildId).catch(() => null);
        if (!guild) {
            res.status(404).json({ error: 'サーバーが見つかりません' });
            return null;
        }

        const member = guild.members.cache.get(session.userId)
            ?? await guild.members.fetch(session.userId).catch(() => null);
        if (!member) {
            res.status(403).json({ error: 'このサーバーに参加しているメンバーのみ閲覧できます' });
            return null;
        }

        const hiddenChannelNames = new Set<string>();
        for (const ch of guild.channels.cache.values()) {
            if (
                ch.type === ChannelType.GuildText ||
                ch.type === ChannelType.GuildAnnouncement ||
                ch.type === ChannelType.GuildForum
            ) {
                const perms = ch.permissionsFor(member);
                if (perms && !perms.has(PermissionsBitField.Flags.ViewChannel)) {
                    hiddenChannelNames.add(ch.name);
                }
            }
        }

        const dailyMemories = await staffMemoryList(guildId).catch(() => []);
        const fullLib = buildEpisodeLibrary([], { guildId, dailyMemories });

        for (const month of fullLib.months) {
            for (const week of month.weeks) {
                for (const d of (week.diaries ?? [])) {
                    if (d.id !== recordId) continue;
                    if (d.channelName && hiddenChannelNames.has(d.channelName)) {
                        res.status(403).json({ error: 'このチャンネルの日記を閲覧する権限がありません' });
                        return null;
                    }
                    return {
                        id: d.id,
                        guildId,
                        date: d.date,
                        dateLabel: d.dateLabel,
                        title: d.title,
                        content: d.content,
                        channelName: d.channelName || '一般',
                        updatedAt: d.updatedAt,
                    };
                }
            }
        }

        res.status(404).json({ error: '指定された日記が見つかりません' });
        return null;
    }

    // GET /api/library/guilds — ログインユーザーが参加しているサーバーと蔵書サマリー一覧
    router.get('/guilds', async (req: Request, res: Response) => {
        const session = requireLogin(req, res);
        if (!session) return;

        try {
            const botGuilds = Array.from(botClient.client.guilds.cache.values());
            const results: Array<{
                id: string;
                name: string;
                icon: string | null;
                memberCount: number;
                diaryCount: number;
                episodeCount: number;
                channelCount: number;
                latestDate: string | null;
            }> = [];

            const concurrency = 4;
            let idx = 0;
            const workers = Array.from({ length: Math.min(concurrency, botGuilds.length) }, async () => {
                while (idx < botGuilds.length) {
                    const guild = botGuilds[idx++];
                    try {
                        const member = guild.members.cache.get(session.userId)
                            ?? await guild.members.fetch(session.userId).catch(() => null);
                        if (!member) continue;

                        const dailyMemories = await staffMemoryList(guild.id).catch(() => []);
                        const lib = buildEpisodeLibrary([], { guildId: guild.id, dailyMemories });
                        const channels = new Set<string>();
                        let latestDate: string | null = null;
                        for (const m of lib.months) {
                            for (const w of m.weeks) {
                                for (const d of (w.diaries ?? [])) {
                                    if (d.channelName) channels.add(d.channelName);
                                    if (!latestDate || d.date > latestDate) latestDate = d.date;
                                }
                                for (const ep of w.episodes) {
                                    if (ep.channelName) channels.add(ep.channelName);
                                    if (!latestDate || ep.date > latestDate) latestDate = ep.date;
                                }
                            }
                        }
                        results.push({
                            id: guild.id,
                            name: guild.name,
                            icon: getGuildIconUrl(guild.id, guild.icon),
                            memberCount: guild.memberCount ?? 0,
                            diaryCount: lib.totalDiaries ?? 0,
                            episodeCount: lib.totalEpisodes ?? 0,
                            channelCount: channels.size,
                            latestDate,
                        });
                    } catch {
                        // Skip guilds that fail lookup
                    }
                }
            });
            await Promise.all(workers);

            results.sort((a, b) => (b.diaryCount - a.diaryCount) || a.name.localeCompare(b.name, 'ja'));
            res.json({ guilds: results });
        } catch (err) {
            Logger.error('[LibraryRoutes] Failed to list guilds:', err);
            res.status(500).json({ error: '図書館サーバー一覧の取得に失敗しました' });
        }
    });

    // GET /api/library/:guildId/shorts-catalog — 生成済みショート動画のサムネイル・タイトル一覧
    router.get('/:guildId/shorts-catalog', async (req: Request, res: Response) => {
        const session = requireLogin(req, res);
        if (!session) return;

        const guildId = String(req.params.guildId || '').trim();
        if (!/^\d{17,20}$/.test(guildId)) {
            res.status(400).json({ error: 'サーバーIDが不正です' });
            return;
        }

        const guild = botClient.client.guilds.cache.get(guildId)
            ?? await botClient.client.guilds.fetch(guildId).catch(() => null);
        if (!guild) {
            res.status(404).json({ error: 'サーバーが見つかりません' });
            return;
        }

        const member = guild.members.cache.get(session.userId)
            ?? await guild.members.fetch(session.userId).catch(() => null);
        if (!member) {
            res.status(403).json({ error: 'このサーバーに参加しているメンバーのみ閲覧できます' });
            return;
        }

        try {
            const hiddenChannelNames = new Set<string>();
            for (const ch of guild.channels.cache.values()) {
                if (
                    ch.type === ChannelType.GuildText ||
                    ch.type === ChannelType.GuildAnnouncement ||
                    ch.type === ChannelType.GuildForum
                ) {
                    const perms = ch.permissionsFor(member);
                    if (perms && !perms.has(PermissionsBitField.Flags.ViewChannel)) {
                        hiddenChannelNames.add(ch.name);
                    }
                }
            }
            const dailyMemories = await staffMemoryList(guildId).catch(() => []);
            const fullLib = buildEpisodeLibrary([], { guildId, dailyMemories });
            const allowedIds = new Set<string>();
            for (const m of fullLib.months) {
                for (const w of m.weeks) {
                    for (const d of (w.diaries ?? [])) {
                        if (d.channelName && hiddenChannelNames.has(d.channelName)) continue;
                        allowedIds.add(d.id);
                    }
                }
            }
            const catalog = await getDopagakiCatalogForGuild(guildId, allowedIds, session.userId);
            res.json({ catalog });
        } catch (err) {
            Logger.error('[LibraryRoutes] Failed to load dopagaki shorts catalog:', err);
            res.status(500).json({ error: 'ショート一覧の取得に失敗しました' });
        }
    });

    // GET /api/library/:guildId/shorts/:recordId — 生成済みショート動画の取得（キャッシュ済のみ配信しA8過負荷を防止）
    router.get('/:guildId/shorts/:recordId', async (req: Request, res: Response) => {
        try {
            const session = requireLogin(req, res);
            if (!session) return;
            const diary = await resolveAccessibleDiary(req, res);
            if (!diary) return;
            const record = await getCachedDopagakiShortOnly(diary.guildId, diary.id, session.userId);
            if (!record) {
                res.status(404).json({
                    error: 'この日記のショート動画はまだ生成されていません',
                    notGenerated: true,
                });
                return;
            }
            res.json(record);
        } catch (err) {
            Logger.error('[LibraryRoutes] Failed to load dopagaki short:', err);
            res.status(500).json({ error: 'ショート動画の読み込みに失敗しました' });
        }
    });

    // GET /api/library/:guildId/shorts/:recordId/audio — 日本語ニューラル音声ナレーションMP3配信
    router.get('/:guildId/shorts/:recordId/thumb', async (req, res) => {
    try {
        const guildId = String(req.params.guildId || "").trim();
        const recordId = decodeURIComponent(String(req.params.recordId || "").trim());
        const cached = await getCachedDopagakiShort(guildId, recordId);
        if (!cached?.sourceHash) return res.status(404).end();
        const filePath = dopagakiThumbFilePath(guildId, cached.sourceHash);
        if (!fsSync.existsSync(filePath)) return res.status(404).end();
        res.setHeader("Content-Type", "image/png");
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        return res.sendFile(filePath);
    } catch {
        return res.status(500).end();
    }
});

router.get('/:guildId/shorts/:recordId/audio', async (req: Request, res: Response) => {
        try {
            const diary = await resolveAccessibleDiary(req, res);
            if (!diary) return;
            const audioPath = await resolveDopagakiAudioFile(diary.guildId, diary.id);
            if (!audioPath) {
                res.status(404).json({ error: '音声データが見つかりません' });
                return;
            }
            res.setHeader('Content-Type', 'audio/mpeg');
            res.setHeader('Cache-Control', 'private, max-age=86400');
            res.sendFile(audioPath);
        } catch (err) {
            Logger.error('[LibraryRoutes] Failed to serve dopagaki audio:', err);
            res.status(500).json({ error: '音声の配信に失敗しました' });
        }
    });

    // GET /api/library/:guildId/shorts/:recordId/download — 音声付きHD 9:16 MP4動画ダウンロード
    router.get('/:guildId/shorts/:recordId/download', async (req: Request, res: Response) => {
        try {
            const session = requireLogin(req, res);
            if (!session) return;
            const diary = await resolveAccessibleDiary(req, res);
            if (!diary) return;
            const record = await getCachedDopagakiShortOnly(diary.guildId, diary.id, session.userId);
            if (!record) {
                res.status(404).json({ error: '生成済みショート動画が見つかりません' });
                return;
            }
            const mp4Path = await exportDopagakiShortMp4(record);
            const safeTitle = (record.short.title || diary.date).replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 48);
            const fallbackName = `pex-short-${diary.date}.mp4`;
            res.setHeader('Content-Type', 'video/mp4');
            res.setHeader(
                'Content-Disposition',
                `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodeURIComponent(`${safeTitle}.mp4`)}`,
            );
            res.setHeader('Cache-Control', 'private, max-age=86400');
            res.sendFile(mp4Path);
        } catch (err) {
            Logger.error('[LibraryRoutes] Failed to export dopagaki MP4:', err);
            res.status(500).json({ error: 'MP4動画の書き出しに失敗しました' });
        }
    });

    // POST /api/library/:guildId/shorts/:recordId/view — 実視聴回数を永続カウント
    router.post('/:guildId/shorts/:recordId/view', async (req: Request, res: Response) => {
        try {
            const session = requireLogin(req, res);
            if (!session) return;
            const diary = await resolveAccessibleDiary(req, res);
            if (!diary) return;
            const stats = await recordDopagakiView(diary.guildId, diary.id, session.userId);
            res.json(stats);
        } catch (err) {
            Logger.error('[LibraryRoutes] Failed to record dopagaki view:', err);
            res.status(500).json({ error: '視聴回数の記録に失敗しました' });
        }
    });

    // POST /api/library/:guildId/shorts/:recordId/like — ユーザー別の実いいね切替
    router.post('/:guildId/shorts/:recordId/like', async (req: Request, res: Response) => {
        try {
            const session = requireLogin(req, res);
            if (!session) return;
            const diary = await resolveAccessibleDiary(req, res);
            if (!diary) return;
            const stats = await toggleDopagakiLike(diary.guildId, diary.id, session.userId);
            res.json(stats);
        } catch (err) {
            Logger.error('[LibraryRoutes] Failed to toggle dopagaki like:', err);
            res.status(500).json({ error: 'いいねの更新に失敗しました' });
        }
    });

    // GET /api/library/:guildId — 特定サーバーの日記・出来事図書館データ
    router.get('/:guildId', async (req: Request, res: Response) => {
        const session = requireLogin(req, res);
        if (!session) return;

        const guildId = String(req.params.guildId || '').trim();
        if (!/^\d{17,20}$/.test(guildId)) {
            res.status(400).json({ error: 'サーバーIDが不正です' });
            return;
        }

        const guild = botClient.client.guilds.cache.get(guildId)
            ?? await botClient.client.guilds.fetch(guildId).catch(() => null);
        if (!guild) {
            res.status(404).json({ error: 'サーバーが見つかりません' });
            return;
        }

        const member = guild.members.cache.get(session.userId)
            ?? await guild.members.fetch(session.userId).catch(() => null);
        if (!member) {
            res.status(403).json({ error: 'このサーバーに参加しているメンバーのみ閲覧できます' });
            return;
        }

        const query = typeof req.query.q === 'string' ? req.query.q.slice(0, 100).trim() : '';
        const channelFilter = typeof req.query.channel === 'string' ? req.query.channel.slice(0, 120).trim() : '';

        try {
            // メンバーが閲覧権限を持たない非公開テキストチャンネル名を特定して除外する
            const hiddenChannelNames = new Set<string>();
            for (const ch of guild.channels.cache.values()) {
                if (
                    ch.type === ChannelType.GuildText ||
                    ch.type === ChannelType.GuildAnnouncement ||
                    ch.type === ChannelType.GuildForum
                ) {
                    const perms = ch.permissionsFor(member);
                    if (perms && !perms.has(PermissionsBitField.Flags.ViewChannel)) {
                        hiddenChannelNames.add(ch.name);
                    }
                }
            }

            const dailyMemories = await staffMemoryList(guildId).catch(() => []);
            const fullLib = buildEpisodeLibrary([], { guildId, dailyMemories });

            const allDiaries: Array<{
                id: string;
                date: string;
                dateLabel: string;
                monthKey: string;
                monthLabel: string;
                title: string;
                content: string;
                excerpt: string;
                channelName: string;
                updatedAt: string;
                charCount: number;
                editedByStaff?: boolean;
            }> = [];

            const allEpisodes: Array<{
                id: string;
                at: number;
                date: string;
                dateLabel: string;
                timeLabel: string;
                monthKey: string;
                actor: string;
                summary: string;
                channelName: string;
                jumpUrl?: string;
            }> = [];

            for (const month of fullLib.months) {
                for (const week of month.weeks) {
                    for (const d of (week.diaries ?? [])) {
                        if (d.channelName && hiddenChannelNames.has(d.channelName)) continue;
                        allDiaries.push({
                            id: d.id,
                            date: d.date,
                            dateLabel: d.dateLabel,
                            monthKey: month.key,
                            monthLabel: month.label,
                            title: d.title,
                            content: d.content,
                            excerpt: stripMarkdownPreview(d.content, 150),
                            channelName: d.channelName || '一般',
                            updatedAt: d.updatedAt,
                            charCount: d.content.length,
                            editedByStaff: d.editedByStaff,
                        });
                    }
                    for (const ep of week.episodes) {
                        if (ep.channelName && hiddenChannelNames.has(ep.channelName)) continue;
                        allEpisodes.push({
                            id: ep.id,
                            at: ep.at,
                            date: ep.date,
                            dateLabel: ep.dateLabel,
                            timeLabel: ep.timeLabel,
                            monthKey: month.key,
                            actor: ep.actor,
                            summary: ep.summary,
                            channelName: ep.channelName || '一般',
                            jumpUrl: ep.jumpUrl,
                        });
                    }
                }
            }

            // チャンネル棚の集計（フィルタ前の全蔵書ベース）
            const channelMap = new Map<string, { name: string; diaryCount: number; episodeCount: number; latestDate: string }>();
            for (const d of allDiaries) {
                const cur = channelMap.get(d.channelName) || { name: d.channelName, diaryCount: 0, episodeCount: 0, latestDate: '' };
                cur.diaryCount += 1;
                if (d.date > cur.latestDate) cur.latestDate = d.date;
                channelMap.set(d.channelName, cur);
            }
            for (const ep of allEpisodes) {
                const cur = channelMap.get(ep.channelName) || { name: ep.channelName, diaryCount: 0, episodeCount: 0, latestDate: '' };
                cur.episodeCount += 1;
                if (ep.date > cur.latestDate) cur.latestDate = ep.date;
                channelMap.set(ep.channelName, cur);
            }
            const channels = Array.from(channelMap.values())
                .sort((a, b) => (b.diaryCount - a.diaryCount) || (b.episodeCount - a.episodeCount) || a.name.localeCompare(b.name, 'ja'));

            const monthMap = new Map<string, { key: string; label: string; count: number }>();
            for (const d of allDiaries) {
                const cur = monthMap.get(d.monthKey) || { key: d.monthKey, label: d.monthLabel, count: 0 };
                cur.count += 1;
                monthMap.set(d.monthKey, cur);
            }
            const months = Array.from(monthMap.values()).sort((a, b) => b.key.localeCompare(a.key));

            // 検索＆チャンネルフィルタ適用
            const qLower = query.toLowerCase();
            const matchText = (parts: Array<string | undefined>) =>
                !qLower || parts.some(p => (p || '').toLowerCase().includes(qLower));

            const diaries = allDiaries
                .filter(d => (!channelFilter || d.channelName === channelFilter)
                    && matchText([d.title, d.content, d.channelName, d.date, d.dateLabel]))
                .sort((a, b) => b.date.localeCompare(a.date) || b.updatedAt.localeCompare(a.updatedAt));

            const episodes = allEpisodes
                .filter(ep => (!channelFilter || ep.channelName === channelFilter)
                    && matchText([ep.summary, ep.actor, ep.channelName, ep.date]))
                .sort((a, b) => b.at - a.at);

            res.json({
                guild: {
                    id: guild.id,
                    name: guild.name,
                    icon: getGuildIconUrl(guild.id, guild.icon),
                    memberCount: guild.memberCount ?? 0,
                },
                stats: {
                    totalDiaries: allDiaries.length,
                    totalEpisodes: allEpisodes.length,
                    channelCount: channels.length,
                    monthCount: months.length,
                    latestDate: diaries[0]?.date || allDiaries[0]?.date || null,
                },
                channels,
                months,
                diaries,
                episodes: episodes.slice(0, 200),
            });
        } catch (err) {
            Logger.error('[LibraryRoutes] Failed to load guild library:', err);
            res.status(500).json({ error: '図書館データの取得に失敗しました' });
        }
    });

    return router;
}
