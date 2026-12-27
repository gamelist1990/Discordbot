import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import ui from '../ManagementDashboard.module.css';
import styles from './EpisodeLibrary.module.css';
import { CollapsibleSection } from './StaffAI';
import MarkdownView from '../../components/Common/MarkdownView';

/**
 * 日記・出来事ライブラリ（統合版）:
 * AIが書いた日次メモリー（日記）と、dot常駐・バックフィルが記録した出来事エピソードを、
 * 年月 → 週（月曜始まり）の1つのタイムラインに統合して閲覧・検索・編集できるページ。
 */

type Guild = { id: string; name: string };
type EpisodeItem = {
  id: string; at: number; date: string; dateLabel: string; timeLabel: string;
  actor: string; summary: string; channelName: string; jumpUrl?: string;
};
type DiaryItem = {
  id: string; date: string; dateLabel: string; title: string; content: string;
  channelName: string; updatedAt: string; evidenceCount: number; editedByStaff?: boolean;
};
type EpisodeWeek = {
  key: string; label: string; startDate: string; endDate: string;
  count: number; episodes: EpisodeItem[]; diaries?: DiaryItem[];
};
type EpisodeMonth = { key: string; label: string; count: number; weeks: EpisodeWeek[] };
type LibraryData = {
  total: number; matched: number;
  totalEpisodes?: number; matchedEpisodes?: number;
  totalDiaries?: number; matchedDiaries?: number;
  query: string; months: EpisodeMonth[];
};
type ViewFilter = 'all' | 'diaries' | 'episodes';

const icon = (value: string, className = '') =>
  <span className={`material-icons ${className || ui.icon}`} aria-hidden="true">{value}</span>;

async function readJson(url: string, options?: RequestInit) {
  const headers = new Headers(options?.headers);
  if (options?.body != null && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const r = await fetch(url, { credentials: 'include', cache: 'no-store', ...options, headers });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body;
}

const EpisodeLibraryPage: React.FC = () => {
  const [guilds, setGuilds] = useState<Guild[]>([]);
  const [guildId, setGuildId] = useState('');
  const selectedGuildRef = useRef(guildId);
  selectedGuildRef.current = guildId;
  const [library, setLibrary] = useState<LibraryData | null>(null);
  const [search, setSearch] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [filter] = useState<ViewFilter>('diaries');
  const [editingDiaryId, setEditingDiaryId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [loadingGuilds, setLoadingGuilds] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    void readJson('/api/staff/guilds')
      .then(data => {
        if (!active) return;
        const list = (data.guilds || []) as Guild[];
        setGuilds(list);
        setGuildId(list[0]?.id ?? '');
      })
      .catch(err => { if (active) setError(err instanceof Error ? err.message : 'サーバー一覧の取得に失敗しました'); })
      .finally(() => { if (active) setLoadingGuilds(false); });
    return () => { active = false; };
  }, []);

  // 入力が止まって少し待ってから検索する（打つたびに全件照合しない）。
  useEffect(() => {
    const timer = setTimeout(() => setAppliedQuery(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);

  const refresh = useCallback(async (selectedGuild: string, query: string, showLoading = false) => {
    if (!selectedGuild) return;
    if (showLoading) setLoading(true);
    try {
      const params = query ? `?q=${encodeURIComponent(query)}` : '';
      const data = await readJson(`/api/staff/ai/${selectedGuild}/episodes${params}`) as LibraryData;
      if (selectedGuild !== selectedGuildRef.current) return;
      setLibrary(data);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'ライブラリの取得に失敗しました');
    } finally {
      if (showLoading) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (guildId) void refresh(guildId, appliedQuery);
  }, [guildId, appliedQuery, refresh]);

  const saveDiary = async (diaryId: string) => {
    if (!guildId || !editDraft.trim()) return;
    setSaving(true);
    try {
      await readJson(`/api/staff/ai/${guildId}/memories/${encodeURIComponent(diaryId)}`, {
        method: 'PUT',
        body: JSON.stringify({ content: editDraft.trim() }),
      });
      setEditingDiaryId(null);
      await refresh(guildId, appliedQuery);
    } catch (e) {
      setError(e instanceof Error ? e.message : '日記の保存に失敗しました');
    } finally {
      setSaving(false);
    }
  };

  const deleteDiary = async (diaryId: string) => {
    if (!guildId || !window.confirm('この日記を削除しますか？')) return;
    setSaving(true);
    try {
      await readJson(`/api/staff/ai/${guildId}/memories/${encodeURIComponent(diaryId)}`, { method: 'DELETE' });
      if (editingDiaryId === diaryId) setEditingDiaryId(null);
      await refresh(guildId, appliedQuery);
    } catch (e) {
      setError(e instanceof Error ? e.message : '日記の削除に失敗しました');
    } finally {
      setSaving(false);
    }
  };

  const searching = appliedQuery !== '';
  const selected = guilds.find(g => g.id === guildId);
  const totalDiaries = library?.totalDiaries ?? 0;
  const totalEpisodes = library?.totalEpisodes ?? library?.total ?? 0;

  const visibleMonths = (library?.months ?? []).map(month => {
    const weeks = month.weeks.map(week => {
      const diaries = filter === 'episodes' ? [] : (week.diaries ?? []);
      const episodes = filter === 'diaries' ? [] : week.episodes;
      return { ...week, diaries, episodes, count: diaries.length + episodes.length };
    }).filter(week => week.count > 0);
    return { ...month, weeks, count: weeks.reduce((sum, w) => sum + w.count, 0) };
  }).filter(month => month.count > 0);

  return <div className={`${ui.page} ${styles.pageRoot}`}>
    <header className={ui.hero}>
      <div>
        <Link to="/staff/ai" className={ui.muted}>{icon('arrow_back')} Staff AIに戻る</Link>
        <div style={{ marginTop: 14 }}><span className={ui.eyebrow}>{icon('menu_book')} Memory & Episode Library</span></div>
        <h1>日記ライブラリ</h1>
        <p>AIが記録したサーバーの日記（メモリー）を月ごと・週ごとにまとめて閲覧・検索・編集できます。</p>
      </div>
      <div className={ui.heroActions}>
        <label className={ui.label}>対象サーバー
          <select className={ui.select} aria-label="管理対象サーバー" value={guildId}
            onChange={e => setGuildId(e.target.value)} disabled={loadingGuilds}>
            {!guildId && <option value="">サーバーを選択</option>}
            {guilds.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
        </label>
        <button type="button" className={`${ui.button} ${ui.serverRefreshButton}`} onClick={() => void refresh(guildId, appliedQuery, true)} disabled={loading || !guildId}>
          {icon('refresh')} {loading ? '更新中…' : '更新'}
        </button>
      </div>
    </header>

    {error && <div className={ui.error} role="alert">{icon('error_outline')} <span>{error}</span></div>}
    {loadingGuilds ? <div className={ui.state} role="status">{icon('hourglass_top')}<p>サーバー情報を読み込んでいます…</p></div>
      : !guildId ? <div className={ui.state}>{icon('dns')}<h3>管理できるサーバーがありません</h3><p>Staff権限のあるサーバーでログインしてください。</p></div>
        : <>
          <div className={ui.toolbar}>

            <label className={ui.searchWrap}>{icon('search')}<input aria-label="日記・出来事を検索" placeholder="キーワードで検索（日記・タイトル・チャンネル）" value={search} onChange={e => setSearch(e.target.value)} /></label>
            {library ? <span className={ui.muted} role="status">
              {searching
                ? `「${appliedQuery}」に一致 ${library.matched} 件（全 ${library.total} 件）`
                : `${selected?.name ?? ''} 日記 ${totalDiaries} 件`}
            </span> : null}
          </div>

          {!library ? <div className={ui.state} role="status">{icon('hourglass_top')}<p>ライブラリを読み込んでいます…</p></div>
            : library.total === 0 ? <div className={ui.panel}><div className={ui.emptyInner}>
              <div className={ui.emptyIcon}>{icon('menu_book')}</div>
              <h3>まだ日記が記録されていません</h3>
              <p>通常のサーバー会話が蓄積されると、ここに日記が月ごと・週ごとに並びます。</p>
            </div></div>
              : visibleMonths.length === 0 ? <div className={ui.panel}><div className={ui.emptyInner}>
                <div className={ui.emptyIcon}>{icon('search_off')}</div>
                <h3>一致する記録はありません</h3>
                <p>{searching ? `「${appliedQuery}」を含む記録は見つかりませんでした。` : '選択したタブに該当する記録がまだありません。'}</p>
              </div></div>
                : visibleMonths.map((month, index) => (
                  <CollapsibleSection
                    key={searching ? `${month.key}:${appliedQuery}:${filter}` : `${month.key}:${filter}`}
                    eyebrow={<span className={ui.eyebrow}>{icon('calendar_month')} {month.key}</span>}
                    title={month.label}
                    badge={<span className={ui.badge}>{icon('event_note')} {month.count} 件</span>}
                    defaultOpen={searching || index === 0}
                  >
                    <div className={styles.monthBody}>
                      {month.weeks.map(week => <div className={styles.week} key={week.key}>
                        <div className={styles.weekHeader}>
                          <h3 className={styles.weekTitle}>{week.label}</h3>
                          <span className={ui.badge}>{week.count} 件</span>
                        </div>
                        <div className={styles.episodeList}>
                          {week.diaries.map(diary => <article className={styles.episodeItem} key={`diary:${diary.id}`}>
                            <div className={styles.episodeMeta}>
                              <span className={ui.badge}>{icon('auto_stories')} 日記</span>
                              <span className={styles.episodeDate}>{diary.dateLabel}</span>
                              <span className={styles.episodeActor}>{diary.title}</span>
                              {diary.channelName ? <span className={styles.episodeChannel}>#{diary.channelName}</span> : null}
                              {diary.editedByStaff ? <span className={ui.muted}>（Staff編集済み）</span> : null}
                              <div className={styles.diaryActions}>
                                <button type="button" className={ui.button} style={{ padding: '4px 10px', fontSize: 12 }}
                                  disabled={saving} onClick={() => { setEditingDiaryId(diary.id); setEditDraft(diary.content); }}>
                                  編集
                                </button>
                                <button type="button" className={ui.buttonDanger} style={{ padding: '4px 10px', fontSize: 12 }}
                                  disabled={saving} onClick={() => void deleteDiary(diary.id)}>
                                  削除
                                </button>
                              </div>
                            </div>
                            {editingDiaryId === diary.id ? (
                              <div style={{ marginTop: 8 }}>
                                <textarea className={ui.textarea} rows={5} value={editDraft} onChange={e => setEditDraft(e.target.value)} />
                                <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                                  <button type="button" className={ui.buttonPrimary} disabled={saving} onClick={() => void saveDiary(diary.id)}>保存</button>
                                  <button type="button" className={ui.button} disabled={saving} onClick={() => setEditingDiaryId(null)}>キャンセル</button>
                                </div>
                              </div>
                            ) : (
                              <div className={styles.diaryMarkdown}><MarkdownView content={diary.content} variant="compact" /></div>
                            )}
                          </article>)}
                          {week.episodes.map(item => <article className={styles.episodeItem} key={`ep:${item.id}`}>
                            <div className={styles.episodeMeta}>
                              <span className={styles.episodeDate}>{item.dateLabel} {item.timeLabel}</span>
                              <span className={styles.episodeActor}>{item.actor}</span>
                              {item.channelName ? <span className={styles.episodeChannel}>#{item.channelName}</span> : null}
                              {item.jumpUrl ? <a className={styles.jumpLink} href={item.jumpUrl} target="_blank" rel="noreferrer" aria-label={`${item.actor} の元の発言をDiscordで開く`}>
                                {icon('open_in_new', styles.jumpIcon)} 元の発言
                              </a> : null}
                            </div>
                            <p className={styles.episodeSummary}>{item.summary}</p>
                          </article>)}
                        </div>
                      </div>)}
                    </div>
                  </CollapsibleSection>
                ))}
        </>}
  </div>;
};

export default EpisodeLibraryPage;
