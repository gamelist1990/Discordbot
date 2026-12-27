import React, { useCallback, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import MarkdownView, {
  extractMarkdownHeadings,
} from "../../components/Common/MarkdownView";
import {
  bookVisualFor,
  displayDiaryTitle,
  readingMinutes,
  smartSpineTitle,
  type BookOriginRect,
  type LibraryDiary,
} from "./types";
import styles from "./LibraryPage.module.css";

export type PageTurnState = {
  dir: "next" | "prev";
  fromDiary: LibraryDiary;
  toDiary: LibraryDiary;
  key: number;
};

interface BookReaderModalProps {
  activeDiary: LibraryDiary;
  activeIndex: number;
  diaries: LibraryDiary[];
  fontSize: "sm" | "md" | "lg";
  onChangeFontSize: (sz: "sm" | "md" | "lg") => void;
  showOpenAnim: boolean;
  openAnimKey: number;
  pageTurn: PageTurnState | null;
  isClosing: boolean;
  originRect: BookOriginRect | null;
  mobileTocOpen: boolean;
  onSetMobileTocOpen: (open: boolean) => void;
  onTurnToIndex: (nextIdx: number, dir: "next" | "prev") => void;
  onRequestClose: () => void;
}

const BookReaderModal: React.FC<BookReaderModalProps> = ({
  activeDiary,
  activeIndex,
  diaries,
  fontSize,
  onChangeFontSize,
  showOpenAnim,
  openAnimKey,
  pageTurn,
  isClosing,
  originRect,
  mobileTocOpen,
  onSetMobileTocOpen,
  onTurnToIndex,
  onRequestClose,
}) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const swipeStartRef = useRef<{ x: number; y: number; time: number } | null>(
    null,
  );

  // Synchronize displayed page with turn direction so there is ZERO text pop or double-layering
  const displayedDiary =
    pageTurn?.dir === "prev" ? pageTurn.fromDiary : activeDiary;

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [displayedDiary.id]);

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  const headings = useMemo(
    () => extractMarkdownHeadings(activeDiary.content),
    [activeDiary.content],
  );

  const scrollToHeading = useCallback(
    (headingId: string, headingText: string) => {
      onSetMobileTocOpen(false);
      const container = scrollRef.current;
      if (!container) return;

      const byId = container.querySelector<HTMLElement>(
        `#${CSS.escape(headingId)}`,
      );
      if (byId) {
        byId.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
      const nodes = container.querySelectorAll("h1, h2, h3, h4");
      for (const el of Array.from(nodes)) {
        if (el.textContent?.trim() === headingText.trim()) {
          el.scrollIntoView({ behavior: "smooth", block: "start" });
          return;
        }
      }
    },
    [onSetMobileTocOpen],
  );

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1 || isClosing || pageTurn) return;
    const t = e.touches[0];
    swipeStartRef.current = { x: t.clientX, y: t.clientY, time: performance.now() };
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!swipeStartRef.current || isClosing || pageTurn) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - swipeStartRef.current.x;
    const dy = t.clientY - swipeStartRef.current.y;
    const dt = performance.now() - swipeStartRef.current.time;
    swipeStartRef.current = null;

    if (Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.45 && dt < 700) {
      if (dx < 0 && activeIndex < diaries.length - 1) {
        onTurnToIndex(activeIndex + 1, "next");
      } else if (dx > 0 && activeIndex > 0) {
        onTurnToIndex(activeIndex - 1, "prev");
      }
    }
  };

  if (typeof document === "undefined") return null;

  const visual = bookVisualFor(activeDiary);
  const coverShortTitle = smartSpineTitle(activeDiary, 26);
  const fontClass =
    fontSize === "sm"
      ? styles.readerTextSm
      : fontSize === "lg"
        ? styles.readerTextLg
        : styles.readerTextMd;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const returnTx = originRect
    ? originRect.left + originRect.width / 2 - vw / 2
    : 0;
  const returnTy = originRect
    ? originRect.top + originRect.height / 2 - vh / 2
    : 48;

  const turnFrontDiary =
    pageTurn?.dir === "next" ? pageTurn.fromDiary : pageTurn?.toDiary;
  const turnBackDiary =
    pageTurn?.dir === "next" ? pageTurn.toDiary : pageTurn?.fromDiary;

  const canPrev = activeIndex > 0 && !pageTurn && !isClosing;
  const canNext = activeIndex < diaries.length - 1 && !pageTurn && !isClosing;

  return createPortal(
    <div
      className={`${styles.readerOverlay} ${
        isClosing ? styles.readerOverlayClosing : ""
      }`}
      role="dialog"
      aria-modal="true"
      aria-label={displayDiaryTitle(activeDiary)}
      data-testid="library-reader-overlay"
      data-closing={isClosing ? "true" : "false"}
      onClick={(e) => {
        if (e.target === e.currentTarget && !isClosing) {
          onRequestClose();
        }
      }}
    >
      <div
        className={`${styles.bookStage} ${
          showOpenAnim && !isClosing ? styles.bookStageOpening : ""
        } ${isClosing ? styles.bookStageClosing : ""}`}
        data-testid="library-book-stage"
        style={
          {
            "--book-cover-base": visual.palette.base,
            "--book-cover-light": visual.palette.light,
            "--book-cover-dark": visual.palette.dark,
            "--book-cover-text": visual.palette.text,
            "--book-cover-foil": visual.palette.foil,
            "--return-tx": `${Math.round(returnTx)}px`,
            "--return-ty": `${Math.round(returnTy)}px`,
          } as React.CSSProperties
        }
      >
        <div className={styles.bookFrame}>
          <div className={styles.paperEdgeLeft} aria-hidden="true" />
          <div className={styles.paperEdgeRight} aria-hidden="true" />

          <div
            className={styles.bookSpread}
            onTouchStart={handleTouchStart}
            onTouchEnd={handleTouchEnd}
          >
            <div className={styles.spreadGutter} aria-hidden="true" />

            {/* ===== OPENING COVER & WEIGHTED FLYLEAVES (580ms) ===== */}
            {showOpenAnim && !isClosing && (
              <div
                key={`open-${openAnimKey}`}
                className={styles.coverAnimLayer}
                aria-hidden="true"
              >
                <div className={`${styles.openFlyleaf} ${styles.openFlyleaf2}`} />
                <div className={`${styles.openFlyleaf} ${styles.openFlyleaf1}`} />
                <div className={styles.openCoverLeaf}>
                  <div className={styles.coverLeafFront}>
                    <div className={styles.coverBorderFrame}>
                      <span className={styles.coverChannelLabel}>
                        #{activeDiary.channelName}
                      </span>
                      <strong className={styles.coverBookTitle}>
                        {coverShortTitle}
                      </strong>
                      <span className={styles.coverDateLabel}>
                        {activeDiary.dateLabel || activeDiary.date}
                      </span>
                    </div>
                  </div>
                  <div className={styles.coverLeafBack}>
                    <div className={styles.coverEndpaper} />
                  </div>
                </div>
              </div>
            )}

            {/* ===== WEIGHTED DOUBLE-SIDED 3D PAGE TURN (700ms) ===== */}
            {pageTurn && !isClosing && turnFrontDiary && (
              <div
                key={`turn-${pageTurn.key}`}
                className={styles.pageTurnLayer}
                data-testid="library-page-turn"
                data-direction={pageTurn.dir}
                aria-hidden="true"
              >
                <div
                  className={`${styles.pageTurnCastShadow} ${
                    pageTurn.dir === "next"
                      ? styles.castShadowNext
                      : styles.castShadowPrev
                  }`}
                />

                <div
                  className={`${styles.pageTurnLeaf} ${
                    pageTurn.dir === "next"
                      ? styles.pageTurnNext
                      : styles.pageTurnPrev
                  }`}
                >
                  <div className={styles.turnFaceFront}>
                    <div className={styles.turnPaperLightingFront} />
                    <div className={styles.turnFaceContent}>
                      <div className={styles.turnFaceMeta}>
                        <span>
                          {turnFrontDiary.dateLabel || turnFrontDiary.date}
                        </span>
                        <span>·</span>
                        <span>#{turnFrontDiary.channelName}</span>
                      </div>
                      <div className={styles.turnFaceTitle}>
                        {displayDiaryTitle(turnFrontDiary)}
                      </div>
                      <p className={styles.turnFaceExcerpt}>
                        {turnFrontDiary.excerpt}
                      </p>
                      <div className={styles.turnGhostLines}>
                        <span className={styles.ghostLineFull} />
                        <span className={styles.ghostLineMid} />
                        <span className={styles.ghostLineFull} />
                        <span className={styles.ghostLineShort} />
                      </div>
                    </div>
                  </div>

                  <div className={styles.turnFaceBack}>
                    <div className={styles.turnPaperLightingBack} />
                    <div className={styles.turnFaceBackInner}>
                      <span className={styles.turnBackDate}>
                        {turnBackDiary?.dateLabel || turnBackDiary?.date || ""}
                      </span>
                      <div className={styles.turnGhostLines}>
                        <span className={styles.ghostLineMid} />
                        <span className={styles.ghostLineFull} />
                        <span className={styles.ghostLineShort} />
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* ===== SMOOTH CLOSING: Page Folds -> Hardcover Closes -> Hands Off to Shelf Return ===== */}
            {isClosing && (
              <div
                className={styles.closeAnimLayer}
                data-testid="library-close-cover"
                aria-hidden="true"
              >
                <div className={styles.closeFlyleaf} />
                <div className={styles.closeCoverLeaf}>
                  <div className={styles.coverLeafFront}>
                    <div className={styles.coverBorderFrame}>
                      <span className={styles.coverChannelLabel}>
                        #{activeDiary.channelName}
                      </span>
                      <strong className={styles.coverBookTitle}>
                        {coverShortTitle}
                      </strong>
                      <span className={styles.coverDateLabel}>
                        {activeDiary.dateLabel || activeDiary.date}
                      </span>
                    </div>
                  </div>
                  <div className={styles.coverLeafBack}>
                    <div className={styles.coverEndpaper} />
                  </div>
                </div>
              </div>
            )}

            {/* ===== LEFT PAGE (Desktop Spread): Info, Font Size, TOC, Diary List ===== */}
            <aside className={styles.leftPage}>
              <div className={styles.leftHeader}>
                <div className={styles.bookPositionTag}>
                  {activeIndex + 1} / {diaries.length} 冊目
                </div>
                <div className={styles.leftChannelRow}>
                  <span
                    className={styles.channelColorDot}
                    style={{ background: visual.palette.base }}
                  />
                  <span className={styles.leftChannelName}>
                    #{activeDiary.channelName}
                  </span>
                </div>
                <h2 className={styles.leftBookTitle}>
                  {displayDiaryTitle(activeDiary)}
                </h2>
                <div className={styles.leftMetaLine}>
                  <span>{activeDiary.dateLabel || activeDiary.date}</span>
                  <span>·</span>
                  <span>約 {readingMinutes(activeDiary.charCount)} 分</span>
                  <span>·</span>
                  <span>{activeDiary.charCount.toLocaleString()} 文字</span>
                </div>
              </div>

              <div className={styles.leftFontRow}>
                <span className={styles.leftSectionHeading}>文字サイズ</span>
                <div
                  className={styles.fontSizeGroup}
                  role="group"
                  aria-label="文字サイズ"
                >
                  {(["sm", "md", "lg"] as const).map((sz) => (
                    <button
                      key={sz}
                      type="button"
                      className={`${styles.fontSizeBtn} ${
                        fontSize === sz ? styles.fontSizeBtnActive : ""
                      }`}
                      onClick={() => onChangeFontSize(sz)}
                    >
                      {sz === "sm" ? "小" : sz === "md" ? "中" : "大"}
                    </button>
                  ))}
                </div>
              </div>

              <div className={styles.leftScrollArea}>
                {headings.length > 0 && (
                  <div className={styles.leftSection}>
                    <div className={styles.leftSectionHeading}>目次</div>
                    <div className={styles.tocList}>
                      {headings.map((h, i) => (
                        <button
                          key={`${h.id}-${i}`}
                          type="button"
                          className={styles.tocItemBtn}
                          style={{ paddingLeft: `${8 + (h.level - 1) * 10}px` }}
                          onClick={() => scrollToHeading(h.id, h.text)}
                        >
                          {h.text}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className={styles.leftSection}>
                  <div className={styles.leftSectionHeading}>
                    収録されている日記
                  </div>
                  <div className={styles.diaryIndexList}>
                    {diaries.map((d, idx) => (
                      <button
                        key={d.id}
                        type="button"
                        className={`${styles.diaryIndexBtn} ${
                          d.id === activeDiary.id
                            ? styles.diaryIndexBtnActive
                            : ""
                        }`}
                        disabled={Boolean(pageTurn) || isClosing}
                        onClick={() => {
                          if (idx === activeIndex) return;
                          onTurnToIndex(idx, idx > activeIndex ? "next" : "prev");
                        }}
                      >
                        <span className={styles.diaryIndexDate}>
                          {d.dateLabel || d.date} · #{d.channelName}
                        </span>
                        <span className={styles.diaryIndexTitle}>
                          {displayDiaryTitle(d)}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </aside>

            {/* ===== RIGHT PAGE (Reading Pane) ===== */}
            <section className={styles.rightPage}>
              <header className={styles.readerTopBar} data-testid="reader-top-bar">
                <div className={styles.readerTopLeft}>
                  <button
                    type="button"
                    className={styles.mobileTocBtn}
                    onClick={() => onSetMobileTocOpen(true)}
                    aria-label="目次と一覧を開く"
                  >
                    <span
                      className="material-icons-outlined"
                      style={{ fontSize: 19 }}
                    >
                      menu_book
                    </span>
                    <span className={styles.mobileTocBtnLabel}>目次</span>
                  </button>

                  <div className={styles.readerTopMeta}>
                    <span className={styles.readerTopChannel}>
                      #{displayedDiary.channelName}
                    </span>
                    <span className={styles.readerTopSep}>·</span>
                    <span className={styles.readerTopDate}>
                      {displayedDiary.dateLabel || displayedDiary.date}
                    </span>
                    <span
                      className={`${styles.readerTopSep} ${styles.hideOnMobile}`}
                    >
                      ·
                    </span>
                    <span className={styles.hideOnMobile}>
                      約 {readingMinutes(displayedDiary.charCount)} 分
                    </span>
                  </div>
                </div>

                <button
                  type="button"
                  className={styles.closeBookBtn}
                  data-testid="reader-close-btn"
                  disabled={isClosing}
                  onClick={onRequestClose}
                >
                  <span
                    className="material-icons-outlined"
                    style={{ fontSize: 18 }}
                  >
                    close
                  </span>
                  <span>本を閉じる</span>
                </button>
              </header>

              <div ref={scrollRef} className={styles.readerScroll}>
                <article className={`${styles.readerArticle} ${fontClass}`}>
                  <div className={styles.articleHeader}>
                    <div className={styles.articleDateLine}>
                      {displayedDiary.dateLabel || displayedDiary.date}
                      {displayedDiary.editedByStaff && (
                        <span className={styles.editedBadge}>編集済み</span>
                      )}
                    </div>
                    <h1 className={styles.articleTitle}>
                      {displayDiaryTitle(displayedDiary)}
                    </h1>
                  </div>
                  <MarkdownView
                    content={displayedDiary.content}
                    variant="article"
                  />
                </article>
              </div>

              <footer
                className={styles.readerBottomBar}
                data-testid="reader-bottom-bar"
              >
                <button
                  type="button"
                  className={styles.pageNavBtn}
                  data-testid="reader-prev-btn"
                  disabled={!canPrev}
                  onClick={() => onTurnToIndex(activeIndex - 1, "prev")}
                >
                  <span
                    className="material-icons-outlined"
                    style={{ fontSize: 18 }}
                  >
                    chevron_left
                  </span>
                  <span>前の日記</span>
                </button>

                <span className={styles.pageCounter}>
                  {activeIndex + 1} / {diaries.length}
                </span>

                <button
                  type="button"
                  className={styles.pageNavBtn}
                  data-testid="reader-next-btn"
                  disabled={!canNext}
                  onClick={() => onTurnToIndex(activeIndex + 1, "next")}
                >
                  <span>次の日記</span>
                  <span
                    className="material-icons-outlined"
                    style={{ fontSize: 18 }}
                  >
                    chevron_right
                  </span>
                </button>
              </footer>
            </section>

            {/* ===== MOBILE TOC & INDEX DRAWER ===== */}
            {mobileTocOpen && (
              <div
                className={styles.mobileTocBackdrop}
                onClick={(e) => {
                  if (e.target === e.currentTarget) onSetMobileTocOpen(false);
                }}
              >
                <aside className={styles.mobileTocSheet}>
                  <div className={styles.mobileTocHead}>
                    <div>
                      <div className={styles.bookPositionTag}>
                        {activeIndex + 1} / {diaries.length} 冊目
                      </div>
                      <div className={styles.leftChannelRow}>
                        <span
                          className={styles.channelColorDot}
                          style={{ background: visual.palette.base }}
                        />
                        <span className={styles.leftChannelName}>
                          #{activeDiary.channelName}
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className={styles.iconBtn}
                      onClick={() => onSetMobileTocOpen(false)}
                      aria-label="目次を閉じる"
                    >
                      <span className="material-icons-outlined">close</span>
                    </button>
                  </div>

                  <div className={styles.leftFontRow}>
                    <span className={styles.leftSectionHeading}>文字サイズ</span>
                    <div
                      className={styles.fontSizeGroup}
                      role="group"
                      aria-label="文字サイズ"
                    >
                      {(["sm", "md", "lg"] as const).map((sz) => (
                        <button
                          key={sz}
                          type="button"
                          className={`${styles.fontSizeBtn} ${
                            fontSize === sz ? styles.fontSizeBtnActive : ""
                          }`}
                          onClick={() => onChangeFontSize(sz)}
                        >
                          {sz === "sm" ? "小" : sz === "md" ? "中" : "大"}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className={styles.mobileTocBody}>
                    {headings.length > 0 && (
                      <div className={styles.leftSection}>
                        <div className={styles.leftSectionHeading}>目次</div>
                        <div className={styles.tocList}>
                          {headings.map((h, i) => (
                            <button
                              key={`m-${h.id}-${i}`}
                              type="button"
                              className={styles.tocItemBtn}
                              style={{
                                paddingLeft: `${8 + (h.level - 1) * 10}px`,
                              }}
                              onClick={() => scrollToHeading(h.id, h.text)}
                            >
                              {h.text}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    <div className={styles.leftSection}>
                      <div className={styles.leftSectionHeading}>
                        収録されている日記
                      </div>
                      <div className={styles.diaryIndexList}>
                        {diaries.map((d, idx) => (
                          <button
                            key={`m-${d.id}`}
                            type="button"
                            className={`${styles.diaryIndexBtn} ${
                              d.id === activeDiary.id
                                ? styles.diaryIndexBtnActive
                                : ""
                            }`}
                            onClick={() => {
                              onSetMobileTocOpen(false);
                              if (idx === activeIndex) return;
                              onTurnToIndex(
                                idx,
                                idx > activeIndex ? "next" : "prev",
                              );
                            }}
                          >
                            <span className={styles.diaryIndexDate}>
                              {d.dateLabel || d.date} · #{d.channelName}
                            </span>
                            <span className={styles.diaryIndexTitle}>
                              {displayDiaryTitle(d)}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </aside>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
};

export default BookReaderModal;
