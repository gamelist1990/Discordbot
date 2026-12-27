import React, { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import styles from './RankBoard.module.css';

interface GuildInfo {
  id: string;
  name: string;
  icon?: string | null;
  hasRanking?: boolean;
}

const RankBoardHome: React.FC = () => {
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [guilds, setGuilds] = useState<GuildInfo[]>([]);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isAuthenticated, setIsAuthenticated] = useState<boolean | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    fetch('/api/rank/guilds', { credentials: 'include' })
      .then(async res => {
        if (res.status === 401) {
          if (active) { setIsAuthenticated(false); setGuilds([]); }
          return null;
        }
        if (!res.ok) throw new Error('サーバー情報の取得に失敗しました');
        return res.json();
      })
      .then(data => {
        if (active && data) {
          setGuilds(data.guilds || []);
          setIsAuthenticated(true);
        }
      })
      .catch(err => {
        if (active) setError(err instanceof Error ? err.message : 'サーバー情報の取得に失敗しました');
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const getGuildIconUrl = (guildId: string, icon?: string | null) => {
    if (!icon) return '';
    if (/^https?:\/\//.test(icon)) return icon;
    return `https://cdn.discordapp.com/icons/${guildId}/${icon}.png?size=128`;
  };

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? guilds.filter(g => g.name.toLowerCase().includes(q)) : guilds;
  }, [guilds, query]);

  if (loading) {
    return (
      <div className={styles.page}>
        <div className={styles.stateBox}>
          <span className="material-icons" style={{ fontSize: 36 }}>hourglass_top</span>
          <p>参加サーバーのランキングを読み込んでいます…</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className={styles.page}>
        <div className={styles.stateBox}>
          <span className="material-icons" style={{ fontSize: 40, color: 'var(--app-danger)' }}>error_outline</span>
          <h2>読み込みエラー</h2>
          <p>{error}</p>
          <button type="button" className={styles.secondaryBtn} onClick={() => window.location.reload()}>
            再試行
          </button>
        </div>
      </div>
    );
  }

  if (isAuthenticated === false) {
    return (
      <div className={styles.page}>
        <div className={styles.stateBox}>
          <span className="material-icons" style={{ fontSize: 44 }}>leaderboard</span>
          <h2>ランキングボードを見るにはログインが必要です</h2>
          <p>Discordでログインすると、参加しているサーバーのランキングとXP推移を閲覧できます。</p>
          <a href="/api/auth/discord" className={styles.primaryBtn}>
            <span className="material-icons">login</span>
            Discordでログイン
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.page}>
      <section className={styles.hero}>
        <div className={styles.heroMain}>
          <span className={styles.eyebrow}>
            <span className="material-icons" style={{ fontSize: 15 }}>emoji_events</span>
            COMMUNITY LEADERBOARD
          </span>
          <h1>ランキングボード</h1>
          <p className={styles.heroSub}>
            参加しているDiscordサーバーの活動量・XPランキングを、表彰台とランク帯別のリーダーボードで確認できます。
          </p>
        </div>
        <div className={styles.heroActions}>
          <label className={styles.searchBox} style={{ minWidth: 230 }}>
            <span className="material-icons" style={{ fontSize: 18, color: 'var(--app-ink-muted)' }}>search</span>
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="サーバー名で検索…"
              aria-label="サーバー名で検索"
            />
          </label>
        </div>
      </section>

      {visible.length === 0 ? (
        <div className={styles.stateBox}>
          <span className="material-icons" style={{ fontSize: 42 }}>group_off</span>
          <h3>表示できるサーバーが見つかりません</h3>
          <p>参加しているサーバーにランキングパネルが設定されるとここに表示されます。</p>
        </div>
      ) : (
        <div className={styles.cardGrid}>
          {visible.map(guild => (
            <button
              key={guild.id}
              type="button"
              className={styles.selectCard}
              onClick={() => navigate(`/rank/${guild.id}`)}
            >
              {guild.icon ? (
                <img src={getGuildIconUrl(guild.id, guild.icon)} alt={guild.name} className={styles.guildAvatar} />
              ) : (
                <div className={styles.guildAvatarFallback}>{guild.name.slice(0, 1)}</div>
              )}
              <div className={styles.selectCardBody}>
                <div className={styles.selectCardTitle}>{guild.name}</div>
                <div className={styles.selectCardMeta}>ランキングパネルを見る</div>
              </div>
              <span className="material-icons" style={{ color: 'var(--app-ink-muted)' }}>arrow_forward</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

export default RankBoardHome;
