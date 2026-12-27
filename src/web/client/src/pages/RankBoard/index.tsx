import React, { useState, useEffect, useMemo } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import { useAppToast } from "../../AppToastProvider";
import styles from "./RankBoard.module.css";

interface RankEntry {
  userId: string;
  username: string;
  xp: number;
  rank: string;
  rankColor?: string;
  avatar?: string;
}

interface RankPanel {
  channelId: string;
  messageId: string;
  preset: string;
  lastUpdate: string;
  topCount?: number;
}

interface RankPreset {
  name: string;
  description?: string;
  ranks: Array<{
    name: string;
    minXp: number;
    maxXp: number;
    color?: string;
  }>;
}

interface GuildInfo {
  id: string;
  name: string;
  icon?: string | null;
  iconURL?: string | null;
}

type TabType = "top" | "all" | "byrank";

const DEFAULT_AVATAR = "https://cdn.discordapp.com/embed/avatars/0.png";

const RankBoard: React.FC = () => {
  const { guildId, panelId } = useParams<{ guildId: string; panelId: string }>();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [guild, setGuild] = useState<GuildInfo | null>(null);
  const [panel, setPanel] = useState<RankPanel | null>(null);
  const [preset, setPreset] = useState<RankPreset | null>(null);
  const [topRankings, setTopRankings] = useState<RankEntry[]>([]);
  const [allRankings, setAllRankings] = useState<RankEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<TabType>("top");
  const [searchQuery, setSearchQuery] = useState("");
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  useAppToast();

  useEffect(() => {
    if (!guildId || !panelId) return;
    let active = true;
    setLoading(true);
    setError(null);

    fetch(`/api/rank/panel/${guildId}/${panelId}`)
      .then(async panelRes => {
        if (!panelRes.ok) throw new Error("ランキングデータが見つかりません");
        const panelData = await panelRes.json();
        if (!active) return;
        setGuild(panelData.guild);
        setPanel(panelData.panel);
        setPreset(panelData.preset);
        setTopRankings(panelData.leaderboard || []);

        const allRes = await fetch(
          `/api/rank/leaderboard/${guildId}?preset=${encodeURIComponent(panelData.panel.preset)}&limit=1000`
        );
        if (allRes.ok && active) {
          const allData = await allRes.json();
          setAllRankings(allData.leaderboard || []);
        }
      })
      .catch(err => {
        if (active) setError(err instanceof Error ? err.message : "ランキングデータの取得に失敗しました");
      })
      .finally(() => { if (active) setLoading(false); });

    return () => { active = false; };
  }, [guildId, panelId]);

  const formatDate = (dateString?: string) => {
    if (!dateString) return "未取得";
    const date = new Date(dateString);
    if (isNaN(date.getTime())) return "未取得";
    return date.toLocaleString("ja-JP", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  const sourceList = allRankings.length > 0 ? allRankings : topRankings;
  const maxXp = useMemo(() => Math.max(1, ...sourceList.map(e => e.xp || 0)), [sourceList]);
  const avgXp = useMemo(() => {
    if (!sourceList.length) return 0;
    return Math.round(sourceList.reduce((sum, e) => sum + (e.xp || 0), 0) / sourceList.length);
  }, [sourceList]);

  const podiumEntries = useMemo(() => sourceList.slice(0, 3), [sourceList]);

  const filteredList = useMemo(() => {
    const base = activeTab === "top" ? topRankings : sourceList;
    const q = searchQuery.trim().toLowerCase();
    if (!q) return base;
    return base.filter(e =>
      e.username.toLowerCase().includes(q) || (e.rank || "").toLowerCase().includes(q)
    );
  }, [activeTab, topRankings, sourceList, searchQuery]);

  const rankIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    sourceList.forEach((e, idx) => map.set(e.userId, idx + 1));
    return map;
  }, [sourceList]);

  const tiersWithMembers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const groups = new Map<string, RankEntry[]>();
    (preset?.ranks || []).forEach(r => groups.set(r.name, []));
    sourceList.forEach(entry => {
      if (q && !entry.username.toLowerCase().includes(q) && !entry.rank.toLowerCase().includes(q)) return;
      const list = groups.get(entry.rank) || [];
      list.push(entry);
      groups.set(entry.rank, list);
    });
    return Array.from(groups.entries())
      .map(([name, members]) => {
        const meta = preset?.ranks?.find(r => r.name === name);
        return { name, meta, members };
      })
      .filter(t => t.members.length > 0);
  }, [preset, sourceList, searchQuery]);

  const guildIcon = (() => {
    const raw = guild?.icon || guild?.iconURL;
    if (!raw || !guild?.id) return "";
    if (/^https?:\/\//.test(raw)) return raw;
    return `https://cdn.discordapp.com/icons/${guild.id}/${raw}.png?size=128`;
  })();

  if (loading) {
    return (
      <div className={styles.page}>
        <div className={styles.stateBox}>
          <span className="material-icons" style={{ fontSize: 36 }}>hourglass_top</span>
          <p>ランキングボードを読み込んでいます…</p>
        </div>
      </div>
    );
  }

  if (error || !guild || !panel) {
    return (
      <div className={styles.page}>
        <div className={styles.stateBox}>
          <span className="material-icons" style={{ fontSize: 42, color: "var(--app-danger)" }}>error_outline</span>
          <h2>ランキングを取得できませんでした</h2>
          <p>{error || "データが存在しません"}</p>
          <button type="button" className={styles.secondaryBtn} onClick={() => navigate(`/rank/${guildId || ""}`)}>
            戻る
          </button>
        </div>
      </div>
    );
  }

  // Podium display order on desktop: [2nd, 1st, 3rd]
  const podiumVisual = podiumEntries.length === 3
    ? [
        { entry: podiumEntries[1], rank: 2, cls: styles.podiumSecond, medalCls: styles.medal2 },
        { entry: podiumEntries[0], rank: 1, cls: styles.podiumFirst, medalCls: styles.medal1 },
        { entry: podiumEntries[2], rank: 3, cls: styles.podiumThird, medalCls: styles.medal3 },
      ]
    : podiumEntries.map((entry, idx) => ({
        entry,
        rank: idx + 1,
        cls: idx === 0 ? styles.podiumFirst : idx === 1 ? styles.podiumSecond : styles.podiumThird,
        medalCls: idx === 0 ? styles.medal1 : idx === 1 ? styles.medal2 : styles.medal3,
      }));

  return (
    <div className={styles.page}>
      <section className={styles.hero}>
        <div className={styles.heroMain}>
          <button type="button" className={styles.backLink} onClick={() => navigate(`/rank/${guild.id}`)}>
            <span className="material-icons" style={{ fontSize: 16 }}>arrow_back</span>
            {guild.name} のパネル一覧
          </button>
          <div className={styles.heroTitleRow}>
            {guildIcon ? (
              <img src={guildIcon} alt={guild.name} className={styles.guildAvatar} />
            ) : (
              <div className={styles.guildAvatarFallback}>{guild.name.slice(0, 1)}</div>
            )}
            <div>
              <span className={styles.eyebrow}>
                <span className="material-icons" style={{ fontSize: 14 }}>emoji_events</span>
                {guild.name}
              </span>
              <h1>{panel.preset} ランキング</h1>
            </div>
          </div>
          {preset?.description ? <p className={styles.heroSub}>{preset.description}</p> : null}
        </div>
        <div className={styles.heroActions}>
          <Link to={`/library/${guild.id}`} className={styles.secondaryBtn}>
            <span className="material-icons" style={{ fontSize: 18 }}>local_library</span>
            日記図書館
          </Link>
        </div>
      </section>

      <section className={styles.statsStrip} aria-label="ランキング統計">
        <div className={styles.statCard}>
          <span>参加メンバー</span>
          <strong>{sourceList.length.toLocaleString()} 人</strong>
        </div>
        <div className={styles.statCard}>
          <span>トップ XP</span>
          <strong>{(sourceList[0]?.xp ?? 0).toLocaleString()}</strong>
        </div>
        <div className={styles.statCard}>
          <span>平均 XP</span>
          <strong>{avgXp.toLocaleString()}</strong>
        </div>
        <div className={styles.statCard}>
          <span>最終更新</span>
          <strong>{formatDate(panel.lastUpdate)}</strong>
        </div>
      </section>

      {/* Top 3 Podium */}
      {!searchQuery.trim() && podiumVisual.length > 0 ? (
        <section className={styles.podium} aria-label="トップ3表彰台">
          {podiumVisual.map(({ entry, rank, cls, medalCls }) => (
            <Link key={entry.userId} to={`/profile/${entry.userId}`} className={`${styles.podiumCard} ${cls}`}>
              <span className={`${styles.medalBadge} ${medalCls}`}>
                <span className="material-icons" style={{ fontSize: 15 }}>
                  {rank === 1 ? "workspace_premium" : "military_tech"}
                </span>
                #{rank}
              </span>
              <img
                src={entry.avatar || DEFAULT_AVATAR}
                alt={entry.username}
                className={styles.podiumAvatar}
                onError={e => { e.currentTarget.src = DEFAULT_AVATAR; }}
              />
              <div className={styles.podiumName}>{entry.username}</div>
              <span className={styles.rankPill} style={{ display: "inline-flex" }}>
                <span className={styles.rankDot} style={{ background: entry.rankColor || "var(--app-accent)" }} />
                {entry.rank}
              </span>
              <div className={styles.podiumXp}>
                {(entry.xp || 0).toLocaleString()} <small style={{ fontSize: "0.75rem", color: "var(--app-ink-muted)" }}>XP</small>
              </div>
            </Link>
          ))}
        </section>
      ) : null}

      <div className={styles.toolbar}>
        <div className={styles.tabs} role="tablist" aria-label="表示モード">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "top"}
            className={`${styles.tabBtn} ${activeTab === "top" ? styles.tabBtnActive : ""}`}
            onClick={() => setActiveTab("top")}
          >
            トップ {panel.topCount || 10}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "all"}
            className={`${styles.tabBtn} ${activeTab === "all" ? styles.tabBtnActive : ""}`}
            onClick={() => setActiveTab("all")}
          >
            全体 ({sourceList.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "byrank"}
            className={`${styles.tabBtn} ${activeTab === "byrank" ? styles.tabBtnActive : ""}`}
            onClick={() => setActiveTab("byrank")}
          >
            ランク別
          </button>
        </div>

        <label className={styles.searchBox}>
          <span className="material-icons" style={{ fontSize: 18, color: "var(--app-ink-muted)" }}>search</span>
          <input
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            placeholder="ユーザー名・ランク名で検索…"
            aria-label="ランキングを検索"
          />
        </label>
      </div>

      {activeTab === "byrank" ? (
        tiersWithMembers.length === 0 ? (
          <div className={styles.stateBox}>
            <span className="material-icons" style={{ fontSize: 40 }}>search_off</span>
            <p>一致するメンバーがいません。</p>
          </div>
        ) : (
          <div className={styles.tierList}>
            {tiersWithMembers.map(tier => {
              const collapsed = Boolean(collapsedSections[tier.name]);
              return (
                <section key={tier.name} className={styles.tierCard}>
                  <button
                    type="button"
                    className={styles.tierHeader}
                    onClick={() => setCollapsedSections(prev => ({ ...prev, [tier.name]: !prev[tier.name] }))}
                    aria-expanded={!collapsed}
                  >
                    <div className={styles.tierTitleWrap}>
                      <span className={styles.rankDot} style={{ width: 11, height: 11, background: tier.meta?.color || "var(--app-accent)" }} />
                      <span className={styles.tierTitle}>{tier.name}</span>
                      {tier.meta ? (
                        <span className={styles.tierRange}>
                          {tier.meta.minXp.toLocaleString()} 〜 {tier.meta.maxXp >= 999999999 ? "∞" : tier.meta.maxXp.toLocaleString()} XP
                        </span>
                      ) : null}
                      <span className={styles.eyebrow}>{tier.members.length} 人</span>
                    </div>
                    <span className="material-icons">{collapsed ? "expand_more" : "expand_less"}</span>
                  </button>
                  {!collapsed ? (
                    <div>
                      {tier.members.map(entry => {
                        const globalPos = rankIndexMap.get(entry.userId) ?? 0;
                        const pct = Math.max(4, Math.min(100, Math.round(((entry.xp || 0) / maxXp) * 100)));
                        return (
                          <Link key={entry.userId} to={`/profile/${entry.userId}`} className={styles.rankRow}>
                            <span className={`${styles.rankNum} ${globalPos <= 3 ? styles.rankNumTop : ""}`}>#{globalPos}</span>
                            <img
                              src={entry.avatar || DEFAULT_AVATAR}
                              alt={entry.username}
                              className={styles.rowAvatar}
                              onError={e => { e.currentTarget.src = DEFAULT_AVATAR; }}
                            />
                            <div className={styles.rowUser}>
                              <span className={styles.rowName}>{entry.username}</span>
                              <div className={styles.progressTrack}>
                                <div className={styles.progressFill} style={{ width: `${pct}%`, background: entry.rankColor || "var(--app-accent)" }} />
                              </div>
                            </div>
                            <span className={styles.rankPill}>
                              <span className={styles.rankDot} style={{ background: entry.rankColor || "var(--app-accent)" }} />
                              {entry.rank}
                            </span>
                            <span className={styles.rowXp}>{(entry.xp || 0).toLocaleString()}<small>XP</small></span>
                          </Link>
                        );
                      })}
                    </div>
                  ) : null}
                </section>
              );
            })}
          </div>
        )
      ) : filteredList.length === 0 ? (
        <div className={styles.stateBox}>
          <span className="material-icons" style={{ fontSize: 40 }}>search_off</span>
          <p>該当するメンバーが見つかりませんでした。</p>
        </div>
      ) : (
        <div className={styles.boardPanel}>
          {filteredList.map((entry, idx) => {
            const globalPos = rankIndexMap.get(entry.userId) ?? idx + 1;
            const pct = Math.max(4, Math.min(100, Math.round(((entry.xp || 0) / maxXp) * 100)));
            return (
              <Link key={entry.userId} to={`/profile/${entry.userId}`} className={styles.rankRow}>
                <span className={`${styles.rankNum} ${globalPos <= 3 ? styles.rankNumTop : ""}`}>#{globalPos}</span>
                <img
                  src={entry.avatar || DEFAULT_AVATAR}
                  alt={entry.username}
                  className={styles.rowAvatar}
                  onError={e => { e.currentTarget.src = DEFAULT_AVATAR; }}
                />
                <div className={styles.rowUser}>
                  <span className={styles.rowName}>{entry.username}</span>
                  <div className={styles.progressTrack}>
                    <div className={styles.progressFill} style={{ width: `${pct}%`, background: entry.rankColor || "var(--app-accent)" }} />
                  </div>
                </div>
                <span className={styles.rankPill}>
                  <span className={styles.rankDot} style={{ background: entry.rankColor || "var(--app-accent)" }} />
                  {entry.rank}
                </span>
                <span className={styles.rowXp}>{(entry.xp || 0).toLocaleString()}<small>XP</small></span>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default RankBoard;
