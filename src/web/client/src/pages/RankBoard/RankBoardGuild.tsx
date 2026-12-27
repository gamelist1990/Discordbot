import React, { useState, useEffect } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import styles from './RankBoard.module.css';

interface RankPanel {
  id: string;
  channelId: string;
  messageId: string;
  preset: string;
  lastUpdate: string;
  topCount?: number;
}

interface GuildInfo {
  id: string;
  name: string;
  icon?: string | null;
  iconURL?: string | null;
}

const RankBoardGuild: React.FC = () => {
  const { guildId } = useParams<{ guildId: string }>();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [guild, setGuild] = useState<GuildInfo | null>(null);
  const [panels, setPanels] = useState<RankPanel[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [isAuthenticated, setIsAuthenticated] = useState<boolean | null>(null);

  useEffect(() => {
    if (!guildId) return;
    let active = true;
    setLoading(true);
    setError(null);
    fetch(`/api/rank/guild/${guildId}`, { credentials: 'include' })
      .then(async res => {
        if (res.status === 401) {
          if (active) { setIsAuthenticated(false); setGuild(null); setPanels([]); }
          return null;
        }
        if (!res.ok) throw new Error('サーバー情報の取得に失敗しました');
        return res.json();
      })
      .then(data => {
        if (active && data) {
          setGuild(data.guild);
          setPanels(data.panels || []);
          setIsAuthenticated(true);
        }
      })
      .catch(err => {
        if (active) setError(err instanceof Error ? err.message : 'サーバー情報の取得に失敗しました');
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [guildId]);

  const getGuildIconUrl = (id: string, icon?: string | null, iconURL?: string | null) => {
    const resolved = icon || iconURL;
    if (!resolved) return '';
    if (/^https?:\/\//.test(resolved)) return resolved;
    return `https://cdn.discordapp.com/icons/${id}/${resolved}.png?size=128`;
  };

  const formatDate = (dateString?: string) => {
    if (!dateString) return '未取得';
    const d = new Date(dateString);
    if (isNaN(d.getTime())) return '未取得';
    return d.toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  };

  if (loading) {
    return (
      <div className={styles.page}>
        <div className={styles.stateBox}>
          <span className="material-icons" style={{ fontSize: 36 }}>hourglass_top</span>
          <p>ランキングパネルを読み込んでいます…</p>
        </div>
      </div>
    );
  }

  if (isAuthenticated === false) {
    return (
      <div className={styles.page}>
        <div className={styles.stateBox}>
          <span className="material-icons" style={{ fontSize: 44 }}>login</span>
          <h2>ログインが必要です</h2>
          <p>Discordでログインすると、このサーバーのランキングパネルを表示できます。</p>
          <a href="/api/auth/discord" className={styles.primaryBtn}>Discordでログイン</a>
        </div>
      </div>
    );
  }

  if (error || !guild) {
    return (
      <div className={styles.page}>
        <div className={styles.stateBox}>
          <span className="material-icons" style={{ fontSize: 40, color: 'var(--app-danger)' }}>error_outline</span>
          <h2>サーバーが見つかりませんでした</h2>
          <p>{error || 'ランキング情報を取得できませんでした。'}</p>
          <button type="button" className={styles.secondaryBtn} onClick={() => navigate('/rank')}>
            サーバー一覧に戻る
          </button>
        </div>
      </div>
    );
  }

  const iconUrl = getGuildIconUrl(guild.id, guild.icon, guild.iconURL);

  return (
    <div className={styles.page}>
      <section className={styles.hero}>
        <div className={styles.heroMain}>
          <button type="button" className={styles.backLink} onClick={() => navigate('/rank')}>
            <span className="material-icons" style={{ fontSize: 16 }}>arrow_back</span>
            サーバー一覧に戻る
          </button>
          <div className={styles.heroTitleRow}>
            {iconUrl ? (
              <img src={iconUrl} alt={guild.name} className={styles.guildAvatar} />
            ) : (
              <div className={styles.guildAvatarFallback}>{guild.name.slice(0, 1)}</div>
            )}
            <div>
              <span className={styles.eyebrow}>RANKING PANELS</span>
              <h1>{guild.name}</h1>
            </div>
          </div>
          <p className={styles.heroSub}>閲覧したいランキングボードを選択してください。</p>
        </div>
        <div className={styles.heroActions}>
          <Link to={`/library/${guild.id}`} className={styles.secondaryBtn}>
            <span className="material-icons" style={{ fontSize: 18 }}>local_library</span>
            このサーバーの日記図書館
          </Link>
        </div>
      </section>

      {panels.length === 0 ? (
        <div className={styles.stateBox}>
          <span className="material-icons" style={{ fontSize: 42 }}>leaderboard</span>
          <h3>ランキングパネルがまだありません</h3>
          <p>Discordサーバー内でランキングパネルを作成するとここに表示されます。</p>
        </div>
      ) : (
        <div className={styles.cardGrid}>
          {panels.map(panel => (
            <button
              key={panel.id}
              type="button"
              className={styles.selectCard}
              onClick={() => navigate(`/rank/${guildId}/${panel.id}`)}
            >
              <div className={styles.panelIconBox}>
                <span className="material-icons">leaderboard</span>
              </div>
              <div className={styles.selectCardBody}>
                <div className={styles.selectCardTitle}>{panel.preset} ランキング</div>
                <div className={styles.selectCardMeta}>
                  トップ {panel.topCount || 10} ・ 更新: {formatDate(panel.lastUpdate)}
                </div>
              </div>
              <span className="material-icons" style={{ color: 'var(--app-ink-muted)' }}>arrow_forward</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

export default RankBoardGuild;
