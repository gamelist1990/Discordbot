import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useParams } from "react-router-dom";
import { useTheme } from "../../theme/ThemeProvider";
import BookReaderModal, { type PageTurnState } from "./BookReaderModal";
import DopagakiShortsPlayer from "./DopagakiShortsPlayer";
import { dopagakiAudio } from "./dopagakiAudio";
import LibraryScene3D from "./LibraryScene3D";
import LobbyBookShowcase from "./LobbyBookShowcase";
import ShelfDirectoryDrawer from "./ShelfDirectoryDrawer";
import {
  buildLibraryShelves,
  displayDiaryTitle,
  prefersReducedMotion,
  readingMinutes,
  spinePaletteFor,
  type BookOriginRect,
  type GuildLibraryResponse,
  type LibraryDiary,
  type LibraryGuildSummary,
  type ShelfUnit,
} from "./types";
import styles from "./LibraryPage.module.css";

function getPerTierForWidth(width: number): number {
  if (width >= 900) return 7;
  return 6;
}

function useShelfDensity(): { perTier: number; booksPerShelf: number } {
  const [perTier, setPerTier] = useState<number>(() =>
    typeof window === "undefined" ? 7 : getPerTierForWidth(window.innerWidth),
  );

  useEffect(() => {
    const onResize = () => setPerTier(getPerTierForWidth(window.innerWidth));
    window.addEventListener("resize", onResize);
    onResize();
    return () => window.removeEventListener("resize", onResize);
  }, []);

  return { perTier, booksPerShelf: perTier * 2 };
}

const LibraryPage: React.FC = () => {
  const { guildId } = useParams<{ guildId?: string }>();
  const { theme } = useTheme();
  const { perTier, booksPerShelf } = useShelfDensity();

  // --- Lobby state (/library) ---
  const [guilds, setGuilds] = useState<LibraryGuildSummary[]>([]);
  const [guildsLoading, setGuildsLoading] = useState(!guildId);
  const [guildQuery, setGuildQuery] = useState("");

  // --- Guild 3D library state (/library/:guildId) ---
  const [data, setData] = useState<GuildLibraryResponse | null>(null);
  const [loading, setLoading] = useState(Boolean(guildId));
  const [authRequired, setAuthRequired] = useState(false);
  const [error, setError] = useState("");

  const [selectedMonth, setSelectedMonth] = useState("");
  const [search, setSearch] = useState("");
  const [searchDropdownOpen, setSearchDropdownOpen] = useState(false);
  const [sortOrder, setSortOrder] = useState<"newest" | "oldest">("newest");

  const [currentShelfIndex, setCurrentShelfIndex] = useState(0);
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [viewMode, setViewMode] = useState<"shelf" | "list">("shelf");
  const [dopagakiMode, setDopagakiMode] = useState(false);
  const [hoveredDiaryId, setHoveredDiaryId] = useState<string | null>(null);

  // --- 3D Book Pull -> Reader Open -> 3D Page Turn -> Close -> 3D Shelf Return ---
  const [pullingDiaryId, setPullingDiaryId] = useState<string | null>(null);
  const [returningDiaryId, setReturningDiaryId] = useState<string | null>(null);
  const [activeDiaryId, setActiveDiaryId] = useState<string | null>(null);
  const [readerListMode, setReaderListMode] = useState<"shelf" | "search">(
    "shelf",
  );
  const [bookOriginRect, setBookOriginRect] = useState<BookOriginRect | null>(
    null,
  );
  const [fontSize, setFontSize] = useState<"sm" | "md" | "lg">("md");
  const [showOpenAnim, setShowOpenAnim] = useState(false);
  const [openAnimKey, setOpenAnimKey] = useState(0);
  const [pageTurn, setPageTurn] = useState<PageTurnState | null>(null);
  const [isClosingReader, setIsClosingReader] = useState(false);
  const [mobileTocOpen, setMobileTocOpen] = useState(false);

  const searchBoxRef = useRef<HTMLDivElement>(null);
  const slotRectLookupRef = useRef<
    ((diaryId: string) => BookOriginRect | null) | null
  >(null);

  const pullTimerRef = useRef<number | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const turnTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const returnTimerRef = useRef<number | null>(null);
  const walkThenPullTimerRef = useRef<number | null>(null);

  const clearTimers = useCallback(() => {
    for (const ref of [
      pullTimerRef,
      openTimerRef,
      turnTimerRef,
      closeTimerRef,
      returnTimerRef,
      walkThenPullTimerRef,
    ]) {
      if (ref.current !== null) {
        window.clearTimeout(ref.current);
        ref.current = null;
      }
    }
  }, []);

  useEffect(() => () => clearTimers(), [clearTimers]);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (
        searchBoxRef.current &&
        !searchBoxRef.current.contains(e.target as Node)
      ) {
        setSearchDropdownOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, []);

  // Fetch guild list (/library)
  useEffect(() => {
    if (guildId) return;
    let mounted = true;
    setGuildsLoading(true);
    setError("");
    setAuthRequired(false);

    fetch("/api/library/guilds", { credentials: "include", cache: "no-store" })
      .then(async (res) => {
        if (res.status === 401) {
          if (mounted) setAuthRequired(true);
          return null;
        }
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        return body;
      })
      .then((body) => {
        if (mounted && body) setGuilds(body.guilds || []);
      })
      .catch((err) => {
        if (mounted) {
          setError(
            err instanceof Error
              ? err.message
              : "図書館データの読み込みに失敗しました",
          );
        }
      })
      .finally(() => {
        if (mounted) setGuildsLoading(false);
      });

    return () => {
      mounted = false;
    };
  }, [guildId]);

  // Fetch guild diary archive (/library/:guildId)
  useEffect(() => {
    if (!guildId) return;
    let mounted = true;
    clearTimers();
    setLoading(true);
    setError("");
    setAuthRequired(false);
    setSelectedMonth("");
    setSearch("");
    setSearchDropdownOpen(false);
    setCurrentShelfIndex(0);
    setDirectoryOpen(false);
    setHoveredDiaryId(null);
    setPullingDiaryId(null);
    setReturningDiaryId(null);
    setActiveDiaryId(null);
    setIsClosingReader(false);
    setPageTurn(null);
    setMobileTocOpen(false);

    fetch(`/api/library/${encodeURIComponent(guildId)}`, {
      credentials: "include",
      cache: "no-store",
    })
      .then(async (res) => {
        if (res.status === 401) {
          if (mounted) setAuthRequired(true);
          return null;
        }
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        return body as GuildLibraryResponse;
      })
      .then((body) => {
        if (mounted && body) setData(body);
      })
      .catch((err) => {
        if (mounted) {
          setError(
            err instanceof Error
              ? err.message
              : "日記の読み込みに失敗しました",
          );
        }
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });

    return () => {
      mounted = false;
    };
  }, [guildId, clearTimers]);

  const filteredGuilds = useMemo(() => {
    const q = guildQuery.trim().toLowerCase();
    if (!q) return guilds;
    return guilds.filter((g) => g.name.toLowerCase().includes(q));
  }, [guilds, guildQuery]);

  const monthFilteredDiaries = useMemo(() => {
    if (!data) return [];
    if (!selectedMonth) return data.diaries;
    return data.diaries.filter((d) => d.monthKey === selectedMonth);
  }, [data, selectedMonth]);

  const { shelves, sections, orderedDiaries } = useMemo(
    () =>
      buildLibraryShelves(
        monthFilteredDiaries,
        data?.channels || [],
        sortOrder,
        booksPerShelf,
      ),
    [monthFilteredDiaries, data?.channels, sortOrder, booksPerShelf],
  );

  const safeShelfIndex =
    shelves.length === 0 ? 0 : Math.min(currentShelfIndex, shelves.length - 1);
  const activeShelf: ShelfUnit | null = shelves[safeShelfIndex] || null;

  useEffect(() => {
    if (currentShelfIndex !== safeShelfIndex) {
      setCurrentShelfIndex(safeShelfIndex);
    }
  }, [currentShelfIndex, safeShelfIndex]);

  const diaryToShelfIndex = useMemo(() => {
    const map = new Map<string, number>();
    shelves.forEach((shelf) => {
      shelf.diaries.forEach((d) => map.set(d.id, shelf.globalIndex));
    });
    return map;
  }, [shelves]);

  const trimmedSearch = search.trim();
  const searchMatches = useMemo(() => {
    if (!trimmedSearch) return [];
    const q = trimmedSearch.toLowerCase();
    return orderedDiaries.filter(
      (d) =>
        d.title.toLowerCase().includes(q) ||
        d.content.toLowerCase().includes(q) ||
        d.channelName.toLowerCase().includes(q) ||
        d.date.toLowerCase().includes(q) ||
        (d.dateLabel || "").toLowerCase().includes(q),
    );
  }, [orderedDiaries, trimmedSearch]);

  const searchMatchIds = useMemo(
    () => new Set(searchMatches.map((d) => d.id)),
    [searchMatches],
  );

  const navigateToShelf = useCallback(
    (nextIndex: number) => {
      if (shelves.length === 0) return;
      const clamped = Math.max(0, Math.min(shelves.length - 1, nextIndex));
      setCurrentShelfIndex(clamped);
      setHoveredDiaryId(null);
    },
    [shelves.length],
  );

  // When searching, walk 3D camera smoothly to the shelf containing the first match
  useEffect(() => {
    if (!trimmedSearch || searchMatches.length === 0) return;
    const currentHasMatch = activeShelf?.diaries.some((d) =>
      searchMatchIds.has(d.id),
    );
    if (!currentHasMatch) {
      const targetIdx = diaryToShelfIndex.get(searchMatches[0].id);
      if (targetIdx !== undefined && targetIdx !== safeShelfIndex) {
        setCurrentShelfIndex(targetIdx);
      }
    }
  }, [
    trimmedSearch,
    searchMatches,
    searchMatchIds,
    activeShelf,
    diaryToShelfIndex,
    safeShelfIndex,
  ]);

  const previewDiary = useMemo(() => {
    if (!activeShelf || activeShelf.diaries.length === 0) return null;
    if (hoveredDiaryId) {
      const found = activeShelf.diaries.find((d) => d.id === hoveredDiaryId);
      if (found) return found;
    }
    if (trimmedSearch) {
      const matched = activeShelf.diaries.find((d) => searchMatchIds.has(d.id));
      if (matched) return matched;
    }
    return activeShelf.diaries[0];
  }, [activeShelf, hoveredDiaryId, trimmedSearch, searchMatchIds]);

  const readerDiaries = useMemo(() => {
    if (readerListMode === "search" && searchMatches.length > 0) {
      return searchMatches;
    }
    return orderedDiaries;
  }, [readerListMode, searchMatches, orderedDiaries]);

  const activeIndex = useMemo(() => {
    if (!activeDiaryId) return -1;
    return readerDiaries.findIndex((d) => d.id === activeDiaryId);
  }, [readerDiaries, activeDiaryId]);

  const activeDiary = activeIndex >= 0 ? readerDiaries[activeIndex] : null;

  const handleSwipeShelf = useCallback(
    (dir: "next" | "prev") => {
      navigateToShelf(dir === "next" ? safeShelfIndex + 1 : safeShelfIndex - 1);
    },
    [navigateToShelf, safeShelfIndex],
  );

  // Pull real 3D handcrafted book straight out of wooden shelf -> open hardcover smoothly into reader
  const openBook = useCallback(
    (
      diary: LibraryDiary,
      explicitRect?: BookOriginRect | null,
      mode: "shelf" | "search" = "shelf",
    ) => {
      if (pullingDiaryId || isClosingReader) return;
      clearTimers();
      setSearchDropdownOpen(false);
      setReaderListMode(mode);
      setMobileTocOpen(false);
      setPageTurn(null);
      setIsClosingReader(false);
      setReturningDiaryId(null);

      const targetShelfIdx = diaryToShelfIndex.get(diary.id);
      const needsWalk =
        targetShelfIdx !== undefined && targetShelfIdx !== safeShelfIndex;

      const beginPullAndOpen = () => {
        const rect = explicitRect || slotRectLookupRef.current?.(diary.id) || null;
        setBookOriginRect(rect);

        if (prefersReducedMotion()) {
          setActiveDiaryId(diary.id);
          setShowOpenAnim(false);
          return;
        }

        // Physical 3D pull-out from wooden shelf & smooth turn to embossed front hardcover
        setPullingDiaryId(diary.id);
        pullTimerRef.current = window.setTimeout(() => {
          setActiveDiaryId(diary.id);
          setOpenAnimKey((k) => k + 1);
          setShowOpenAnim(true);
          openTimerRef.current = window.setTimeout(() => {
            setShowOpenAnim(false);
          }, 580);
        }, 540);
      };

      if (needsWalk && targetShelfIdx !== undefined) {
        setCurrentShelfIndex(targetShelfIdx);
        if (prefersReducedMotion()) {
          beginPullAndOpen();
        } else {
          walkThenPullTimerRef.current = window.setTimeout(
            beginPullAndOpen,
            680,
          );
        }
      } else {
        beginPullAndOpen();
      }
    },
    [
      pullingDiaryId,
      isClosingReader,
      clearTimers,
      diaryToShelfIndex,
      safeShelfIndex,
    ],
  );

  const turnToIndex = useCallback(
    (nextIdx: number, dir: "next" | "prev") => {
      if (
        !activeDiary ||
        pageTurn ||
        isClosingReader ||
        nextIdx < 0 ||
        nextIdx >= readerDiaries.length ||
        nextIdx === activeIndex
      ) {
        return;
      }
      const nextDiary = readerDiaries[nextIdx];
      if (!nextDiary) return;

      const nextShelfIdx = diaryToShelfIndex.get(nextDiary.id);
      if (nextShelfIdx !== undefined && nextShelfIdx !== safeShelfIndex) {
        setCurrentShelfIndex(nextShelfIdx);
      }

      if (prefersReducedMotion()) {
        setActiveDiaryId(nextDiary.id);
        setPullingDiaryId(nextDiary.id);
        return;
      }

      setPageTurn({
        dir,
        fromDiary: activeDiary,
        toDiary: nextDiary,
        key: Date.now(),
      });
      setActiveDiaryId(nextDiary.id);
      setPullingDiaryId(nextDiary.id);

      if (turnTimerRef.current !== null) {
        window.clearTimeout(turnTimerRef.current);
      }
      turnTimerRef.current = window.setTimeout(() => {
        setPageTurn(null);
      }, 720);
    },
    [
      activeDiary,
      activeIndex,
      pageTurn,
      isClosingReader,
      readerDiaries,
      diaryToShelfIndex,
      safeShelfIndex,
    ],
  );

  // Close book -> page folds -> cover shuts -> real 3D book rotates back & glides smoothly into its 3D shelf slot!
  const requestCloseBook = useCallback(() => {
    if (!activeDiary || isClosingReader) return;
    if (turnTimerRef.current !== null) {
      window.clearTimeout(turnTimerRef.current);
      turnTimerRef.current = null;
    }
    setPageTurn(null);
    setMobileTocOpen(false);
    setShowOpenAnim(false);

    const closingId = activeDiary.id;
    const freshRect =
      slotRectLookupRef.current?.(closingId) || bookOriginRect;
    setBookOriginRect(freshRect);

    if (prefersReducedMotion()) {
      setActiveDiaryId(null);
      setPullingDiaryId(null);
      setIsClosingReader(false);
      return;
    }

    setIsClosingReader(true);
    closeTimerRef.current = window.setTimeout(() => {
      setActiveDiaryId(null);
      setIsClosingReader(false);
      setPullingDiaryId(null);
      setReturningDiaryId(closingId);

      returnTimerRef.current = window.setTimeout(() => {
        setReturningDiaryId(null);
      }, 560);
    }, 520);
  }, [activeDiary, isClosingReader, bookOriginRect]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

      if (activeDiary) {
        if (e.key === "Escape") {
          e.preventDefault();
          if (mobileTocOpen) {
            setMobileTocOpen(false);
          } else {
            requestCloseBook();
          }
          return;
        }
        if (inInput || pageTurn || isClosingReader) return;
        if (e.key === "ArrowRight") {
          e.preventDefault();
          turnToIndex(activeIndex + 1, "next");
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          turnToIndex(activeIndex - 1, "prev");
        }
        return;
      }

      if (inInput || directoryOpen || pullingDiaryId) return;
      if (e.key === "ArrowRight") {
        e.preventDefault();
        navigateToShelf(safeShelfIndex + 1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        navigateToShelf(safeShelfIndex - 1);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeDiary,
    activeIndex,
    mobileTocOpen,
    pageTurn,
    isClosingReader,
    directoryOpen,
    pullingDiaryId,
    safeShelfIndex,
    requestCloseBook,
    turnToIndex,
    navigateToShelf,
  ]);

  // ==================== AUTH REQUIRED ====================
  if (authRequired) {
    return (
      <div className={styles.pageShell}>
        <div className={styles.lobbyContainer}>
          <header className={styles.lobbyHeader}>
            <div>
              <h1 className={styles.lobbyTitle}>サーバー日記図書館</h1>
              <p className={styles.lobbySub}>
                参加中のサーバーに記録された日記を書庫として閲覧できます。
              </p>
            </div>
          </header>

          <div className={styles.stateCard}>
            <span
              className={`material-icons-outlined ${styles.stateIcon}`}
              aria-hidden="true"
            >
              lock_outline
            </span>
            <h2 className={styles.stateHeading}>ログインが必要です</h2>
            <p className={styles.stateText}>
              参加しているサーバーのうち、閲覧権限のあるチャンネルの日記を表示します。
            </p>
            <a className={styles.primaryBtn} href="/api/auth/discord">
              <span className="material-icons-outlined" style={{ fontSize: 18 }}>
                login
              </span>
              <span>Discord でログイン</span>
            </a>
          </div>
        </div>
      </div>
    );
  }

  // ==================== VIEW 1: SERVER BOOK SHOWCASE LOBBY (/library) ====================
  if (!guildId) {
    return (
      <div className={styles.pageShell}>
        <div className={styles.lobbyContainer}>
          <header className={styles.lobbyHeader}>
            <div>
              <h1 className={styles.lobbyTitle}>サーバー日記図書館</h1>
              <p className={styles.lobbySub}>
                表紙を左へスワイプまたはタップしてページを開くと、そのサーバーの3D木造書庫へ入室します。
              </p>
            </div>

            {guilds.length > 3 && (
              <div className={styles.lobbySearchWrap}>
                <span
                  className={`material-icons-outlined ${styles.inputIcon}`}
                  aria-hidden="true"
                >
                  search
                </span>
                <input
                  type="search"
                  className={styles.lobbySearchInput}
                  placeholder="サーバー名で絞り込む…"
                  value={guildQuery}
                  onChange={(e) => setGuildQuery(e.target.value)}
                />
              </div>
            )}
          </header>

          {error && (
            <div className={styles.errorBanner} role="alert">
              <span className="material-icons-outlined" style={{ fontSize: 18 }}>
                error_outline
              </span>
              <span>{error}</span>
            </div>
          )}

          {guildsLoading ? (
            <div className={styles.showcaseGrid}>
              {[0, 1, 2].map((n) => (
                <div key={n} className={styles.tomeSkeleton} />
              ))}
            </div>
          ) : filteredGuilds.length === 0 ? (
            <div className={styles.stateCard}>
              <span
                className={`material-icons-outlined ${styles.stateIcon}`}
                aria-hidden="true"
              >
                auto_stories
              </span>
              <h2 className={styles.stateHeading}>
                {guildQuery
                  ? "一致するサーバーが見つかりませんでした"
                  : "閲覧できる書庫がありません"}
              </h2>
              <p className={styles.stateText}>
                {guildQuery
                  ? "別のキーワードでお試しください。"
                  : "Bot が参加しているサーバーで日記が記録されると、ここに書庫が表示されます。"}
              </p>
            </div>
          ) : (
            <LobbyBookShowcase guilds={filteredGuilds} />
          )}
        </div>
      </div>
    );
  }

  // ==================== VIEW 2: FULL 3D DUKE HUMFREY LIBRARY HALL (/library/:guildId) ====================
  return (
    <div className={styles.hallShell}>
      {/* Compact Top HUD Bar harmonized with --app-* */}
      <header className={styles.hudTopBar}>
        <div className={styles.hudTopInner}>
          <div className={styles.hudIdentity}>
            <Link to="/library" className={styles.backLink}>
              <span className="material-icons-outlined" style={{ fontSize: 18 }}>
                arrow_back
              </span>
              <span className={styles.backLinkText}>図書館一覧</span>
            </Link>

            {data && (
              <div className={styles.hudGuildTitleGroup}>
                {data.guild.icon ? (
                  <img
                    src={data.guild.icon}
                    alt=""
                    className={styles.hudGuildIcon}
                  />
                ) : (
                  <div className={styles.hudGuildIconFallback}>
                    {data.guild.name.slice(0, 1)}
                  </div>
                )}
                <div className={styles.hudGuildText}>
                  <h1 className={styles.hudGuildName}>{data.guild.name}</h1>
                  <span className={styles.hudGuildStats}>
                    日記 {orderedDiaries.length.toLocaleString()} 冊 ·{" "}
                    {sections.length} チャンネル
                  </span>
                </div>
              </div>
            )}

            {data && orderedDiaries.length > 0 && (
              <button
                type="button"
                className={`${styles.dopagakiToggleBtn} ${dopagakiMode ? styles.dopagakiToggleBtnActive : ""}`}
                data-testid="library-dopagaki-btn"
                onClick={() => { dopagakiAudio.unlock(); setDopagakiMode((prev) => !prev); }}
                aria-pressed={dopagakiMode}
                title="YouTube Shorts風の縦型動画で日記を一気見する"
              >
                <span className={styles.dopagakiShortsBadge} aria-hidden="true">
                  <span className="material-icons" style={{ fontSize: 15 }}>
                    bolt
                  </span>
                </span>
                <span className={styles.dopagakiToggleLabel}>ドパガキモード</span>
              </button>
            )}
          </div>

          <div className={styles.hudControls}>
            <div ref={searchBoxRef} className={styles.hudSearchWrap}>
              <span
                className={`material-icons-outlined ${styles.hudSearchIcon}`}
                aria-hidden="true"
              >
                search
              </span>
              <input
                type="search"
                className={styles.hudSearchInput}
                placeholder="検索…"
                aria-label="日記を検索"
                data-testid="library-search-input"
                value={search}
                onFocus={() => setSearchDropdownOpen(true)}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setSearchDropdownOpen(true);
                }}
              />
              {search && (
                <button
                  type="button"
                  className={styles.clearInlineBtn}
                  onClick={() => {
                    setSearch("");
                    setSearchDropdownOpen(false);
                  }}
                  aria-label="検索をクリア"
                >
                  <span
                    className="material-icons-outlined"
                    style={{ fontSize: 17 }}
                  >
                    close
                  </span>
                </button>
              )}

              {searchDropdownOpen && trimmedSearch && (
                <div
                  className={styles.searchPopover}
                  data-testid="library-search-results"
                >
                  <div className={styles.searchPopoverHead}>
                    <span>
                      検索結果 {searchMatches.length.toLocaleString()} 件
                    </span>
                    <button
                      type="button"
                      className={styles.searchPopoverClose}
                      onClick={() => setSearchDropdownOpen(false)}
                    >
                      閉じる
                    </button>
                  </div>
                  {searchMatches.length === 0 ? (
                    <div className={styles.searchPopoverEmpty}>
                      「{trimmedSearch}」に一致する日記はありませんでした
                    </div>
                  ) : (
                    <div className={styles.searchPopoverList}>
                      {searchMatches.slice(0, 20).map((d) => {
                        const targetShelf = diaryToShelfIndex.get(d.id);
                        return (
                          <button
                            key={d.id}
                            type="button"
                            className={styles.searchResultItem}
                            data-testid="library-search-result-item"
                            onClick={() => openBook(d, null, "search")}
                          >
                            <span
                              className={styles.searchResultColor}
                              style={{
                                background: spinePaletteFor(d.channelName).base,
                              }}
                            />
                            <span className={styles.searchResultText}>
                              <span className={styles.searchResultTitle}>
                                {displayDiaryTitle(d)}
                              </span>
                              <span className={styles.searchResultMeta}>
                                #{d.channelName} · {d.dateLabel || d.date}
                                {targetShelf !== undefined
                                  ? ` · 棚 ${targetShelf + 1}`
                                  : ""}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>

            {data && data.months.length > 0 && (
              <select
                className={styles.hudSelect}
                aria-label="月で絞り込む"
                value={selectedMonth}
                onChange={(e) => {
                  setSelectedMonth(e.target.value);
                  setCurrentShelfIndex(0);
                }}
              >
                <option value="">すべての月</option>
                {data.months.map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.label} ({m.count})
                  </option>
                ))}
              </select>
            )}

            <button
              type="button"
              className={styles.hudBtn}
              onClick={() =>
                setSortOrder((prev) => (prev === "newest" ? "oldest" : "newest"))
              }
              title="並び順を切り替え"
            >
              <span className="material-icons-outlined" style={{ fontSize: 17 }}>
                swap_vert
              </span>
              <span className={styles.hudBtnLabel}>
                {sortOrder === "newest" ? "新しい順" : "古い順"}
              </span>
            </button>

            <button
              type="button"
              className={styles.hudBtn}
              data-testid="library-view-toggle-btn"
              onClick={() =>
                setViewMode((prev) => (prev === "shelf" ? "list" : "shelf"))
              }
              title={
                viewMode === "shelf"
                  ? "見やすい一覧表示に切り替え"
                  : "3D本棚表示に戻る"
              }
              aria-pressed={viewMode === "list"}
            >
              <span className="material-icons-outlined" style={{ fontSize: 17 }}>
                {viewMode === "shelf" ? "view_list" : "auto_stories"}
              </span>
              <span className={styles.hudViewToggleText}>
                {viewMode === "shelf" ? "一覧" : "本棚"}
              </span>
            </button>

            <button
              type="button"
              className={styles.hudPrimaryBtn}
              data-testid="library-directory-btn"
              onClick={() => setDirectoryOpen(true)}
              disabled={sections.length === 0}
            >
              <span className="material-icons-outlined" style={{ fontSize: 17 }}>
                library_books
              </span>
              <span>棚一覧</span>
              {shelves.length > 0 && (
                <span className={styles.hudBadge}>{shelves.length}</span>
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Main Full-3D Library Stage */}
      <main className={styles.stageContainer}>
        {error && (
          <div className={styles.stageOverlayMessage}>
            <div className={styles.stateCard}>
              <span
                className={`material-icons-outlined ${styles.stateIcon}`}
                aria-hidden="true"
              >
                error_outline
              </span>
              <h2 className={styles.stateHeading}>読み込みに失敗しました</h2>
              <p className={styles.stateText}>{error}</p>
              <Link to="/library" className={styles.primaryBtn}>
                図書館一覧へ戻る
              </Link>
            </div>
          </div>
        )}

        {!error && loading && (
          <div className={styles.stageOverlayMessage}>
            <div className={styles.loadingPill}>書庫を準備しています…</div>
          </div>
        )}

        {!error && !loading && shelves.length === 0 && (
          <div className={styles.stageOverlayMessage}>
            <div className={styles.stateCard}>
              <span
                className={`material-icons-outlined ${styles.stateIcon}`}
                aria-hidden="true"
              >
                auto_stories
              </span>
              <h2 className={styles.stateHeading}>
                表示できる日記がありません
              </h2>
              <p className={styles.stateText}>
                {selectedMonth
                  ? "選択した月には日記がまだありません。別の月を選んでみてください。"
                  : "このサーバーで日記が記録されると、本棚に並びます。"}
              </p>
              {selectedMonth && (
                <button
                  type="button"
                  className={styles.primaryBtn}
                  onClick={() => setSelectedMonth("")}
                >
                  すべての月を表示
                </button>
              )}
            </div>
          </div>
        )}

        {!error && !loading && shelves.length > 0 && (
          <>
            {viewMode === "shelf" ? (
              <LibraryScene3D
                shelves={shelves}
                activeShelfIndex={safeShelfIndex}
                perTier={perTier}
                theme={theme}
                highlightedDiaryIds={searchMatchIds}
                hoveredDiaryId={hoveredDiaryId}
                pullingDiaryId={pullingDiaryId}
                returningDiaryId={returningDiaryId}
                readerOpen={Boolean(activeDiary)}
                onHoverDiary={setHoveredDiaryId}
                onSelectDiary={(diary, rect) =>
                  openBook(diary, rect, trimmedSearch ? "search" : "shelf")
                }
                onSelectShelf={navigateToShelf}
                onSwipeShelf={handleSwipeShelf}
                onSlotRectLookupReady={(fn) => {
                  slotRectLookupRef.current = fn;
                }}
              />
            ) : (
              <div
                className={styles.catalogViewStage}
                data-testid="library-list-view"
              >
                <div className={styles.catalogViewInner}>
                  {activeShelf && (
                    <div className={styles.catalogShelfHeader}>
                      <div className={styles.catalogShelfTitleRow}>
                        <span
                          className={styles.catalogChannelDot}
                          style={{ background: activeShelf.palette.base }}
                          aria-hidden="true"
                        />
                        <h2 className={styles.catalogShelfHeading}>
                          #{activeShelf.channelName}
                        </h2>
                        {activeShelf.totalShelvesInChannel > 1 && (
                          <span className={styles.catalogShelfSub}>
                            棚 {activeShelf.shelfIndexInChannel + 1} /{" "}
                            {activeShelf.totalShelvesInChannel}
                          </span>
                        )}
                      </div>
                      <span className={styles.catalogShelfMeta}>
                        {activeShelf.diaries.length} 冊表示中（全{" "}
                        {orderedDiaries.length.toLocaleString()} 冊）
                      </span>
                    </div>
                  )}

                  <div className={styles.catalogGrid}>
                    {(activeShelf?.diaries || []).map((diary) => {
                      const pal = spinePaletteFor(diary.channelName);
                      const isMatch = searchMatchIds.has(diary.id);
                      return (
                        <button
                          key={diary.id}
                          type="button"
                          className={`${styles.catalogCard} ${
                            isMatch ? styles.catalogCardMatch : ""
                          }`}
                          data-testid="library-catalog-card"
                          onClick={(e) => {
                            const r = e.currentTarget.getBoundingClientRect();
                            openBook(
                              diary,
                              {
                                left: r.left,
                                top: r.top,
                                width: r.width,
                                height: r.height,
                              },
                              trimmedSearch ? "search" : "shelf",
                            );
                          }}
                        >
                          <span
                            className={styles.catalogCardBar}
                            style={{ background: pal.base }}
                            aria-hidden="true"
                          />
                          <div className={styles.catalogCardBody}>
                            <div className={styles.catalogCardMeta}>
                              <span>{diary.dateLabel || diary.date}</span>
                              <span>·</span>
                              <span>約 {readingMinutes(diary.charCount)} 分</span>
                              <span>·</span>
                              <span>{diary.charCount.toLocaleString()} 文字</span>
                              {trimmedSearch && isMatch && (
                                <span className={styles.matchPill}>検索一致</span>
                              )}
                            </div>
                            <strong className={styles.catalogCardTitle}>
                              {displayDiaryTitle(diary, 56)}
                            </strong>
                            {diary.excerpt && (
                              <p className={styles.catalogCardExcerpt}>
                                {diary.excerpt}
                              </p>
                            )}
                          </div>
                          <span
                            className={`material-icons-outlined ${styles.catalogCardChevron}`}
                            aria-hidden="true"
                          >
                            chevron_right
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            {/* Floating Compact Bottom Dock: Book Preview (in 3D shelf mode) + Shelf Prev/Next */}
            <div className={styles.bottomDock}>
              {viewMode === "shelf" && previewDiary && (
                <div
                  className={styles.bookPreviewCard}
                  data-testid="library-book-preview"
                >
                  <span
                    className={styles.previewSpineDot}
                    style={{
                      background: spinePaletteFor(previewDiary.channelName).base,
                    }}
                    aria-hidden="true"
                  />
                  <div className={styles.previewText}>
                    <div className={styles.previewMetaRow}>
                      <span>{previewDiary.dateLabel || previewDiary.date}</span>
                      <span>·</span>
                      <span>約 {readingMinutes(previewDiary.charCount)} 分</span>
                      {trimmedSearch && searchMatchIds.has(previewDiary.id) && (
                        <span className={styles.matchPill}>検索一致</span>
                      )}
                    </div>
                    <strong className={styles.previewTitle}>
                      {displayDiaryTitle(previewDiary)}
                    </strong>
                    <p className={styles.previewExcerpt}>
                      {previewDiary.excerpt}
                    </p>
                  </div>
                  <button
                    type="button"
                    className={styles.openBookBtn}
                    data-testid="library-open-book-btn"
                    onClick={() =>
                      openBook(
                        previewDiary,
                        slotRectLookupRef.current?.(previewDiary.id) || null,
                        trimmedSearch ? "search" : "shelf",
                      )
                    }
                  >
                    <span
                      className="material-icons-outlined"
                      style={{ fontSize: 17 }}
                    >
                      auto_stories
                    </span>
                    <span>本を開く</span>
                  </button>
                </div>
              )}

              {activeShelf && (
                <nav
                  className={styles.shelfNavBar}
                  aria-label="本棚の移動"
                  data-testid="library-shelf-nav"
                >
                  <button
                    type="button"
                    className={styles.shelfNavBtn}
                    data-testid="library-prev-shelf-btn"
                    disabled={safeShelfIndex <= 0}
                    onClick={() => navigateToShelf(safeShelfIndex - 1)}
                  >
                    <span
                      className="material-icons-outlined"
                      style={{ fontSize: 18 }}
                    >
                      chevron_left
                    </span>
                    <span>前の棚</span>
                  </button>

                  <button
                    type="button"
                    className={styles.shelfIndicatorBtn}
                    data-testid="library-shelf-indicator"
                    onClick={() => setDirectoryOpen(true)}
                  >
                    <span
                      className={styles.shelfIndicatorDot}
                      style={{ background: activeShelf.palette.base }}
                    />
                    <span className={styles.shelfIndicatorChannel}>
                      #{activeShelf.channelName}
                    </span>
                    {activeShelf.totalShelvesInChannel > 1 && (
                      <span className={styles.shelfIndicatorSub}>
                        棚 {activeShelf.shelfIndexInChannel + 1}/
                        {activeShelf.totalShelvesInChannel}
                      </span>
                    )}
                    <span className={styles.shelfIndicatorPos}>
                      {safeShelfIndex + 1} / {shelves.length}
                    </span>
                  </button>

                  <button
                    type="button"
                    className={styles.shelfNavBtn}
                    data-testid="library-next-shelf-btn"
                    disabled={safeShelfIndex >= shelves.length - 1}
                    onClick={() => navigateToShelf(safeShelfIndex + 1)}
                  >
                    <span>次の棚</span>
                    <span
                      className="material-icons-outlined"
                      style={{ fontSize: 18 }}
                    >
                      chevron_right
                    </span>
                  </button>
                </nav>
              )}
            </div>
          </>
        )}
      </main>

      {/* Shelf Directory Drawer (iOS Safari safe scrolling) */}
      <ShelfDirectoryDrawer
        open={directoryOpen}
        sections={sections}
        activeChannelName={activeShelf?.channelName || ""}
        activeShelfIndexInChannel={activeShelf?.shelfIndexInChannel ?? 0}
        totalDiaries={orderedDiaries.length}
        onSelectShelf={navigateToShelf}
        onClose={() => setDirectoryOpen(false)}
      />

      {/* Dopagaki Shorts Vertical Video Player */}
      {dopagakiMode && data && orderedDiaries.length > 0 && (
        <DopagakiShortsPlayer
          guildId={data.guild.id}
          guildName={data.guild.name}
          diaries={orderedDiaries}
          initialIndex={Math.max(
            0,
            previewDiary
              ? orderedDiaries.findIndex((d) => d.id === previewDiary.id)
              : 0,
          )}
          onClose={() => setDopagakiMode(false)}
          onOpenOriginalDiary={(diary) => {
            openBook(diary, null, "shelf");
          }}
        />
      )}

      {/* Open-Book Reader Modal */}
      {activeDiary && (
        <BookReaderModal
          activeDiary={activeDiary}
          activeIndex={activeIndex}
          diaries={readerDiaries}
          fontSize={fontSize}
          onChangeFontSize={setFontSize}
          showOpenAnim={showOpenAnim}
          openAnimKey={openAnimKey}
          pageTurn={pageTurn}
          isClosing={isClosingReader}
          originRect={bookOriginRect}
          mobileTocOpen={mobileTocOpen}
          onSetMobileTocOpen={setMobileTocOpen}
          onTurnToIndex={turnToIndex}
          onRequestClose={requestCloseBook}
        />
      )}
    </div>
  );
};

export default LibraryPage;
