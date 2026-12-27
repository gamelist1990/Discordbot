import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { fetchBotStatus } from "../../services/api";
import type { BotStatusResponse } from "../../types";
import styles from "./HomePage.module.css";

interface SessionUser {
  userId: string;
  username: string;
  permissionLevel?: number;
}

const HomePage: React.FC = () => {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [status, setStatus] = useState<BotStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let mounted = true;
    Promise.all([
      fetch("/api/auth/session", { credentials: "include" })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      fetchBotStatus().catch(() => null),
    ]).then(([session, bot]) => {
      if (mounted) {
        setUser(session?.user || null);
        setStatus(bot);
        setLoading(false);
      }
    });
    return () => {
      mounted = false;
    };
  }, []);

  const isStaff = Boolean(user?.permissionLevel && user.permissionLevel >= 1);
  const isOnline = Boolean(status?.ready);

  return (
    <div className={styles.page}>
      <section className={styles.hero} aria-label="メイン案内">
        <div className={styles.heroText}>
          <div className={styles.eyebrow}>
            <span>PEXServer</span>
            <span className={styles.eyebrowSlash}>/</span>
            <span>Community Hub</span>
          </div>
          <h1 className={styles.heroTitle}>
            サーバーの毎日を、
            <br />
            <span className={styles.heroTitleAccent}>残して、楽しむ場所。</span>
          </h1>
          <p className={styles.intro}>
            チャンネルごとの日記をたどる図書館、活動の積み重ねがわかるランキング、
            そしてサーバー管理まで。コミュニティの記録と運用をひとつにまとめたポータルです。
          </p>
          <div className={styles.actions}>
            {user ? (
              <Link className={styles.primaryBtn} to="/library">
                <span className={`material-icons-outlined ${styles.btnIcon}`}>
                  local_library
                </span>
                日記図書館を開く
              </Link>
            ) : (
              <a className={styles.primaryBtn} href="/api/auth/discord">
                <span className={`material-icons-outlined ${styles.btnIcon}`}>
                  login
                </span>
                Discord でログイン
              </a>
            )}
            <Link className={styles.secondaryBtn} to="/rank">
              <span className={`material-icons-outlined ${styles.btnIcon}`}>
                leaderboard
              </span>
              ランキングを見る
            </Link>
          </div>
        </div>

        <figure className={styles.postcard}>
          <div className={styles.postcardFrame}>
            <div className={styles.postcardTop}>
              <span className={styles.live}>
                <span
                  className={`${styles.liveDot} ${isOnline ? styles.liveDotOnline : ""}`}
                />
                {loading
                  ? "Bot 稼働確認中…"
                  : isOnline
                    ? "Bot オンライン稼働中"
                    : "Bot 接続確認中"}
              </span>
              <span className={styles.postcardHost}>pexbot.mooo.com</span>
            </div>

            <div className={styles.postcardMetrics}>
              <div className={styles.metricCell}>
                <span className={styles.metricLabel}>Connected Servers</span>
                <span className={styles.metricValue}>
                  {status?.guildCount != null ? `${status.guildCount} サーバー` : "—"}
                </span>
              </div>
              <div className={styles.metricCell}>
                <span className={styles.metricLabel}>Uptime</span>
                <span className={styles.metricValue}>
                  {status?.uptimeFormatted || "—"}
                </span>
              </div>
            </div>

            <div className={styles.postcardList}>
              <Link className={styles.postcardItem} to="/library">
                <span className={styles.postcardItemIcon}>
                  <span className="material-icons-outlined">local_library</span>
                </span>
                <span className={styles.postcardItemBody}>
                  <span className={styles.postcardItemTitle}>サーバー日記図書館</span>
                  <span className={styles.postcardItemSub}>
                    チャンネル別に整理された日記を本のように開いて読む
                  </span>
                </span>
                <span className={`material-icons-outlined ${styles.postcardArrow}`}>
                  chevron_right
                </span>
              </Link>

              <Link className={styles.postcardItem} to="/rank">
                <span className={styles.postcardItemIcon}>
                  <span className="material-icons-outlined">leaderboard</span>
                </span>
                <span className={styles.postcardItemBody}>
                  <span className={styles.postcardItemTitle}>ランキングボード</span>
                  <span className={styles.postcardItemSub}>
                    トップ3表彰台と XP 進捗をサーバーごとにチェック
                  </span>
                </span>
                <span className={`material-icons-outlined ${styles.postcardArrow}`}>
                  chevron_right
                </span>
              </Link>

              <Link className={styles.postcardItem} to={user ? "/profile" : "/settings"}>
                <span className={styles.postcardItemIcon}>
                  <span className="material-icons-outlined">
                    {user ? "person_outline" : "tune"}
                  </span>
                </span>
                <span className={styles.postcardItemBody}>
                  <span className={styles.postcardItemTitle}>
                    {user ? `${user.username} のプロフィール` : "サーバー管理・設定"}
                  </span>
                  <span className={styles.postcardItemSub}>
                    {user
                      ? "自己紹介カードやサーバー記録を編集・共有"
                      : "ロール権限や各種パネル設定をまとめて調整"}
                  </span>
                </span>
                <span className={`material-icons-outlined ${styles.postcardArrow}`}>
                  chevron_right
                </span>
              </Link>
            </div>

            <figcaption className={styles.postcardCaption}>
              <span className={styles.captionTag}>
                {user ? `${user.username} で接続中` : "ゲスト閲覧中"}
              </span>
              <span>{isStaff ? "スタッフ権限あり" : "Discord 連携ポータル"}</span>
            </figcaption>
          </div>
        </figure>
      </section>

      <section className={styles.section} aria-labelledby="spaces-heading">
        <div className={styles.groupTitle}>
          <h2 id="spaces-heading">ふたつのメインスペース</h2>
          <Link className={styles.textlink} to="/profile">
            プロフィールへ →
          </Link>
        </div>

        <div className={styles.worldGrid}>
          <article className={styles.world}>
            <div className={styles.worldId}>
              <div className={styles.pixel} aria-hidden="true">
                <span className="material-icons-outlined">local_library</span>
              </div>
              <div className={styles.worldHeading}>
                <span className={styles.label}>Archive Library</span>
                <h3>サーバー日記図書館</h3>
              </div>
              <span className={styles.worldBadge}>NEW</span>
            </div>
            <p className={styles.worldDesc}>
              チャンネルごとに記録されたサーバーの日記を、書庫のように検索・絞り込みして読み返せます。
              参加中のサーバーで閲覧権限のあるチャンネルだけが表示されます。
            </p>
            <Link className={styles.actionBar} to="/library">
              <span className={styles.actionBarText}>参加サーバーの日記を読む</span>
              <span className={styles.actionBarCta}>開く →</span>
            </Link>
          </article>

          <article className={styles.world}>
            <div className={styles.worldId}>
              <div className={styles.pixel} aria-hidden="true">
                <span className="material-icons-outlined">leaderboard</span>
              </div>
              <div className={styles.worldHeading}>
                <span className={styles.label}>Leaderboard</span>
                <h3>ランキングボード</h3>
              </div>
              <span className={styles.worldBadge}>
                <span className={`${styles.liveDot} ${styles.liveDotOnline}`} />
                リアルタイム集計
              </span>
            </div>
            <p className={styles.worldDesc}>
              日々のやり取りや活動で積み重なる XP・レベルを、トップ3表彰台とランク帯別のリーダーボードで一覧できます。
            </p>
            <Link className={styles.actionBar} to="/rank">
              <span className={styles.actionBarText}>サーバー別の順位を見る</span>
              <span className={styles.actionBarCta}>開く →</span>
            </Link>
          </article>
        </div>

        <p className={styles.fine}>
          ※ サーバー日記図書館の閲覧には Discord ログインが必要です。閲覧権限のあるチャンネルの日記のみ表示されます。
        </p>
      </section>

      <section className={styles.section} aria-labelledby="menu-heading">
        <div className={styles.groupTitle}>
          <h2 id="menu-heading">メニューとツール</h2>
        </div>

        <div className={styles.split}>
          <div className={styles.postlist}>
            <Link className={styles.post} to="/profile">
              <div className={styles.postMain}>
                <span className={`material-icons-outlined ${styles.postIcon}`}>
                  person_outline
                </span>
                <div>
                  <div className={styles.postTitleRow}>
                    <span className={styles.postTitle}>プロフィール</span>
                  </div>
                  <p className={styles.postDesc}>
                    自分のサーバー記録や自己紹介カードを編集して、みんなに共有できます。
                  </p>
                </div>
              </div>
              <span className={`material-icons-outlined ${styles.postArrow}`}>
                arrow_forward
              </span>
            </Link>

            <Link className={styles.post} to="/settings">
              <div className={styles.postMain}>
                <span className={`material-icons-outlined ${styles.postIcon}`}>
                  tune
                </span>
                <div>
                  <div className={styles.postTitleRow}>
                    <span className={styles.postTitle}>サーバー管理・設定</span>
                  </div>
                  <p className={styles.postDesc}>
                    ロール設定・権限・パネル構成など、コミュニティの運用をまとめて調整します。
                  </p>
                </div>
              </div>
              <span className={`material-icons-outlined ${styles.postArrow}`}>
                arrow_forward
              </span>
            </Link>

            {isStaff ? (
              <Link className={styles.post} to="/staff">
                <div className={styles.postMain}>
                  <span className={`material-icons-outlined ${styles.postIcon}`}>
                    admin_panel_settings
                  </span>
                  <div>
                    <div className={styles.postTitleRow}>
                      <span className={styles.postTitle}>スタッフ運用コンソール</span>
                      <span className={styles.postTag}>STAFF</span>
                    </div>
                    <p className={styles.postDesc}>
                      AI 設定・日記アーカイブ管理・ロール運用などスタッフ専用ツールを開きます。
                    </p>
                  </div>
                </div>
                <span className={`material-icons-outlined ${styles.postArrow}`}>
                  arrow_forward
                </span>
              </Link>
            ) : (
              <Link className={styles.post} to="/tools/minecraft">
                <div className={styles.postMain}>
                  <span className={`material-icons-outlined ${styles.postIcon}`}>
                    view_in_ar
                  </span>
                  <div>
                    <div className={styles.postTitleRow}>
                      <span className={styles.postTitle}>Minecraft ビューア</span>
                    </div>
                    <p className={styles.postDesc}>
                      関連ユーティリティやビューア機能をブラウザから確認できます。
                    </p>
                  </div>
                </div>
                <span className={`material-icons-outlined ${styles.postArrow}`}>
                  arrow_forward
                </span>
              </Link>
            )}
          </div>

          <aside className={styles.libraryTile}>
            <div>
              <div className={styles.tileHeader}>
                <div className={styles.tileIcon} aria-hidden="true">
                  <span className="material-icons-outlined">
                    {isStaff ? "auto_awesome" : user ? "verified_user" : "login"}
                  </span>
                </div>
                <div>
                  <span className={styles.label}>
                    {isStaff ? "Staff Console" : user ? "Signed In" : "Discord Login"}
                  </span>
                  <h3 className={styles.tileTitle}>
                    {isStaff
                      ? "スタッフ運用メニュー"
                      : user
                        ? `${user.username} でログイン中`
                        : "ログインして全機能を使う"}
                  </h3>
                </div>
              </div>
              <p className={styles.tileText} style={{ marginTop: 14 }}>
                {isStaff
                  ? "Staff AI の設定、日記アーカイブの編集、サーバー管理ツールへすぐ移動できます。"
                  : user
                    ? "参加中サーバーの日記図書館やプロフィール設定がすべて利用できます。"
                    : "Discord アカウントでサインインすると、参加中サーバーの日記図書館や設定画面が利用できます。"}
              </p>
            </div>

            {isStaff ? (
              <Link className={styles.tileBtn} to="/staff">
                スタッフページへ →
              </Link>
            ) : user ? (
              <Link className={styles.tileBtn} to="/library">
                日記図書館を開く →
              </Link>
            ) : (
              <a className={styles.tileBtn} href="/api/auth/discord">
                Discord でログイン →
              </a>
            )}
          </aside>
        </div>
      </section>

      <footer className={styles.footer}>
        <div className={styles.footerGrid}>
          <div>
            <div className={styles.footerBrand}>PEXServer Bot Portal</div>
            <div className={styles.footerSub}>
              コミュニティの日記・ランキング・管理をひとつに。
            </div>
          </div>
          <nav className={styles.footerLinks} aria-label="フッターナビゲーション">
            <Link to="/library">日記図書館</Link>
            <Link to="/rank">ランキング</Link>
            <Link to="/profile">プロフィール</Link>
            <Link to="/settings">サーバー設定</Link>
            {isStaff && <Link to="/staff">スタッフ</Link>}
          </nav>
        </div>
        <div className={styles.copyright}>
          © {new Date().getFullYear()} PEXServer
        </div>
      </footer>
    </div>
  );
};

export default HomePage;
