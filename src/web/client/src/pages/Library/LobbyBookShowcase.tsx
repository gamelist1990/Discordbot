import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import {
  prefersReducedMotion,
  spinePaletteFor,
  type BookOriginRect,
  type LibraryGuildSummary,
} from "./types";
import styles from "./LibraryPage.module.css";

interface LobbyBookShowcaseProps {
  guilds: LibraryGuildSummary[];
}

type OpeningGuildState = {
  guild: LibraryGuildSummary;
  originRect: BookOriginRect;
  initialAngleDeg: number;
};

type DragPeelState = {
  guildId: string;
  startX: number;
  startY: number;
  cardWidth: number;
  lockedHorizontal: boolean;
  abortedVertical: boolean;
  progress: number; // 0 (closed) .. 1 (peeled wide open)
};

const ENTRANCE_FLIP_LEAVES = [0, 1, 2, 3] as const;

/**
 * Displays each Discord server's diary archive as a finely bound physical hardcover chronicle.
 * - Real double-sided hinged cover (embossed leather front + patterned interior endpaper 見返し, zero mirrored text!)
 * - Seamless spine hinge directly joined to the multi-layered cream page block (zero detached gap!)
 * - Typeset fine-press interior title page (扉) revealed live as you swipe/drag right-to-left.
 */
const LobbyBookShowcase: React.FC<LobbyBookShowcaseProps> = ({ guilds }) => {
  const navigate = useNavigate();
  const [opening, setOpening] = useState<OpeningGuildState | null>(null);
  const [peelProgressMap, setPeelProgressMap] = useState<
    Record<string, number>
  >({});

  const dragRef = useRef<DragPeelState | null>(null);
  const suppressClickRef = useRef(false);
  const navTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (navTimerRef.current !== null) {
        window.clearTimeout(navTimerRef.current);
      }
    };
  }, []);

  const triggerOpenGuild = useCallback(
    (guild: LibraryGuildSummary, el: HTMLElement, initialProgress = 0) => {
      if (opening) return;
      const targetUrl = `/library/${encodeURIComponent(guild.id)}`;

      if (prefersReducedMotion()) {
        navigate(targetUrl);
        return;
      }

      const r = el.getBoundingClientRect();
      const clampedProg = Math.max(0, Math.min(0.85, initialProgress));
      setPeelProgressMap({});
      setOpening({
        guild,
        originRect: {
          left: r.left,
          top: r.top,
          width: r.width,
          height: r.height,
        },
        initialAngleDeg: Math.round(-clampedProg * 135),
      });

      navTimerRef.current = window.setTimeout(() => {
        navigate(targetUrl);
      }, 960);
    },
    [opening, navigate],
  );

  const handlePointerDown = (
    guild: LibraryGuildSummary,
    e: React.PointerEvent<HTMLButtonElement>,
  ) => {
    if (opening || (e.pointerType === "mouse" && e.button !== 0)) return;
    const rect = e.currentTarget.getBoundingClientRect();
    dragRef.current = {
      guildId: guild.id,
      startX: e.clientX,
      startY: e.clientY,
      cardWidth: Math.max(200, rect.width),
      lockedHorizontal: false,
      abortedVertical: false,
      progress: 0,
    };
  };

  const handlePointerMove = (
    guild: LibraryGuildSummary,
    e: React.PointerEvent<HTMLButtonElement>,
  ) => {
    const drag = dragRef.current;
    if (!drag || drag.guildId !== guild.id || drag.abortedVertical || opening) {
      return;
    }
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;

    if (!drag.lockedHorizontal) {
      if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx) * 1.1) {
        drag.abortedVertical = true;
        return;
      }
      if (dx < -10 && Math.abs(dx) > Math.abs(dy) * 1.15) {
        drag.lockedHorizontal = true;
        suppressClickRef.current = true;
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
      } else {
        return;
      }
    }

    const dragSpan = Math.min(220, drag.cardWidth * 0.72);
    const prog = Math.max(0, Math.min(1, -dx / dragSpan));
    drag.progress = prog;
    setPeelProgressMap((prev) =>
      prev[guild.id] === prog ? prev : { ...prev, [guild.id]: prog },
    );
  };

  const finishDrag = (
    guild: LibraryGuildSummary,
    el: HTMLButtonElement,
    cancelled: boolean,
  ) => {
    const drag = dragRef.current;
    if (!drag || drag.guildId !== guild.id) return;
    const wasLocked = drag.lockedHorizontal;
    const finalProg = drag.progress;
    dragRef.current = null;

    if (!wasLocked) return;

    if (!cancelled && finalProg >= 0.34) {
      triggerOpenGuild(guild, el, finalProg);
    } else {
      setPeelProgressMap((prev) => {
        const next = { ...prev };
        delete next[guild.id];
        return next;
      });
    }

    window.setTimeout(() => {
      suppressClickRef.current = false;
    }, 60);
  };

  const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;

  return (
    <>
      <div className={styles.showcaseGrid} data-testid="library-guild-grid">
        {guilds.map((guild) => {
          const palette = spinePaletteFor(guild.id);
          const isOpeningThis = opening?.guild.id === guild.id;
          const peelProg = peelProgressMap[guild.id] ?? 0;
          const isPeeling = peelProg > 0.005;
          const peelAngle = -(peelProg * 142);

          return (
            <div key={guild.id} className={styles.showcasePedestal}>
              <button
                type="button"
                className={`${styles.tomeCardBtn} ${
                  isOpeningThis ? styles.tomeCardLifted : ""
                } ${isPeeling ? styles.tomeCardPeeling : ""}`}
                data-testid="library-guild-card"
                data-peeling={isPeeling ? "true" : "false"}
                disabled={Boolean(opening)}
                style={
                  {
                    "--tome-base": palette.base,
                    "--tome-light": palette.light,
                    "--tome-dark": palette.dark,
                    "--tome-text": palette.text,
                    "--tome-foil": palette.foil,
                  } as React.CSSProperties
                }
                onPointerDown={(e) => handlePointerDown(guild, e)}
                onPointerMove={(e) => handlePointerMove(guild, e)}
                onPointerUp={(e) => finishDrag(guild, e.currentTarget, false)}
                onPointerCancel={(e) => finishDrag(guild, e.currentTarget, true)}
                onClick={(e) => {
                  if (suppressClickRef.current) return;
                  triggerOpenGuild(guild, e.currentTarget, 0);
                }}
              >
                <div className={styles.tomeVolume3D}>
                  {/* Fixed Back Hardcover Board & Bound Spine Joint (never detaches when cover peels!) */}
                  <div className={styles.tomeBackBoard} aria-hidden="true">
                    <div className={styles.tomeBoundSpineAnchor}>
                      <span className={styles.tomeRibBand} />
                      <span className={styles.tomeRibBand} />
                      <span className={styles.tomeRibBand} />
                      <span className={styles.tomeRibBand} />
                    </div>
                  </div>

                  {/* Multi-layered paper block edges along right & bottom */}
                  <div className={styles.tomePageEdges} aria-hidden="true" />
                  <div className={styles.tomePageBottomEdge} aria-hidden="true" />

                  {/* Finely Typeset Interior Title Page (扉ページ) seamlessly joined to spine crease */}
                  <div className={styles.tomeInnerPagePeek} aria-hidden="true">
                    <div
                      className={styles.tomeInnerShadowSweep}
                      style={{
                        opacity: isPeeling
                          ? Math.max(0.08, 0.52 - peelProg * 0.45)
                          : 0.34,
                      }}
                    />
                    <div className={styles.tomeTitlePageFrame}>
                      <div className={styles.tomeTitlePageTop}>
                        <span className={styles.tomePeekKicker}>
                          サーバー日記書庫
                        </span>
                        {guild.latestDate && (
                          <span className={styles.tomePeekDate}>
                            {guild.latestDate}
                          </span>
                        )}
                      </div>

                      <div className={styles.tomeTitlePageCenter}>
                        {guild.icon ? (
                          <img
                            src={guild.icon}
                            alt=""
                            className={styles.tomeTitlePageCrest}
                          />
                        ) : (
                          <span className={styles.tomeTitlePageMonogram}>
                            {guild.name.slice(0, 1)}
                          </span>
                        )}
                        <span className={styles.tomePeekTitle}>
                          {guild.name}
                        </span>
                        <span className={styles.tomePeekRule} />
                        <span className={styles.tomePeekSub}>
                          蔵書 {guild.diaryCount.toLocaleString()} 冊 ·{" "}
                          {guild.channelCount} チャンネル
                        </span>
                      </div>

                      <div className={styles.tomeTitlePageFoot}>
                        <span className={styles.tomePeekCue}>
                          {peelProg >= 0.34
                            ? "離すと書庫が開きます"
                            : "左へめくって入室"}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Hanging woven silk ribbon bookmark */}
                  <div className={styles.tomeRibbon} aria-hidden="true" />

                  {/* Double-Sided Hinged Front Hardcover (pivots cleanly at the bound spine crease!) */}
                  <div
                    className={styles.tomeFrontCover}
                    style={
                      isPeeling
                        ? {
                            transform: `translateZ(3px) rotateY(${peelAngle.toFixed(1)}deg)`,
                            transition: "none",
                          }
                        : undefined
                    }
                  >
                    {/* Front Embossed Leather/Cloth Face */}
                    <div className={styles.tomeCoverFrontSide}>
                      <div className={styles.tomeCoverFace}>
                        <div className={styles.tomeInlaidFrame}>
                          <div className={styles.tomeTopHeader}>
                            {guild.icon ? (
                              <img
                                src={guild.icon}
                                alt=""
                                className={styles.tomeEmblemImg}
                                loading="lazy"
                              />
                            ) : (
                              <div className={styles.tomeEmblemFallback}>
                                {guild.name.slice(0, 1)}
                              </div>
                            )}
                            {guild.latestDate && (
                              <span className={styles.tomeDateStamp}>
                                {guild.latestDate}
                              </span>
                            )}
                          </div>

                          <div className={styles.tomeCenterTitle}>
                            <h2 className={styles.tomeGuildTitle}>
                              {guild.name}
                            </h2>
                            <div className={styles.tomeDividerLine} />
                            <div className={styles.tomeMetaChips}>
                              <span>
                                日記 {guild.diaryCount.toLocaleString()} 冊
                              </span>
                              <span>·</span>
                              <span>{guild.channelCount} チャンネル</span>
                            </div>
                          </div>

                          <div className={styles.tomeCoverFooter}>
                            <span className={styles.tomeOpenPrompt}>
                              めくって書庫を開く
                            </span>
                            <span className={styles.tomePeelHintIcon}>
                              <span
                                className="material-icons-outlined"
                                style={{ fontSize: 15 }}
                                aria-hidden="true"
                              >
                                chevron_left
                              </span>
                              <span
                                className="material-icons-outlined"
                                style={{ fontSize: 16 }}
                                aria-hidden="true"
                              >
                                menu_book
                              </span>
                            </span>
                          </div>
                        </div>

                        <span
                          className={styles.tomeCornerCurl}
                          aria-hidden="true"
                        />
                      </div>
                    </div>

                    {/* Back Inside Endpaper Face (見返し — visible cleanly past -90deg, ZERO mirrored front text!) */}
                    <div
                      className={styles.tomeCoverBackSide}
                      aria-hidden="true"
                    >
                      <div className={styles.tomeEndpaperPattern}>
                        <div className={styles.tomeEndpaperPlate}>
                          <span className={styles.tomeEndpaperLabel}>
                            蔵書票
                          </span>
                          <span className={styles.tomeEndpaperRule} />
                          <span className={styles.tomeEndpaperName}>
                            {guild.name}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </button>

              <div className={styles.showcaseLedge} aria-hidden="true" />
            </div>
          );
        })}
      </div>

      {/* ===== 3D HARDCOVER OPEN & MULTI-PAGE FLIP ENTRANCE OVERLAY ===== */}
      {opening &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className={styles.entranceFlipOverlay}
            data-testid="lobby-book-open-overlay"
            aria-hidden="true"
          >
            {(() => {
              const pal = spinePaletteFor(opening.guild.id);
              const targetW =
                vw <= 640 ? Math.min(vw * 0.78, 300) : Math.min(vw * 0.34, 380);
              const targetH =
                vw <= 640 ? Math.min(vh * 0.56, 420) : Math.min(vh * 0.66, 510);
              const ox =
                opening.originRect.left + opening.originRect.width / 2 - vw / 2;
              const oy =
                opening.originRect.top + opening.originRect.height / 2 - vh / 2;

              return (
                <div
                  className={styles.entranceBookCenter}
                  style={
                    {
                      "--ent-w": `${Math.round(targetW)}px`,
                      "--ent-h": `${Math.round(targetH)}px`,
                      "--ent-dx": `${Math.round(ox)}px`,
                      "--ent-dy": `${Math.round(oy)}px`,
                      "--ent-start-deg": `${opening.initialAngleDeg}deg`,
                      "--tome-base": pal.base,
                      "--tome-light": pal.light,
                      "--tome-dark": pal.dark,
                      "--tome-text": pal.text,
                      "--tome-foil": pal.foil,
                    } as React.CSSProperties
                  }
                >
                  <div className={styles.entranceRightBase}>
                    <div className={styles.entranceTitlePage}>
                      <span className={styles.entrancePageKicker}>
                        サーバー日記書庫
                      </span>
                      <strong className={styles.entrancePageGuild}>
                        {opening.guild.name}
                      </strong>
                      <div className={styles.entrancePageRule} />
                      <span className={styles.entrancePageStats}>
                        日記 {opening.guild.diaryCount.toLocaleString()} 冊 ·{" "}
                        {opening.guild.channelCount} チャンネル
                      </span>
                      <span className={styles.entrancePageHint}>
                        書庫を開いています…
                      </span>
                    </div>
                  </div>

                  {ENTRANCE_FLIP_LEAVES.map((leafIdx) => (
                    <div
                      key={leafIdx}
                      className={`${styles.entranceLeaf} ${
                        styles[`entranceLeaf${leafIdx}`]
                      }`}
                    >
                      <div className={styles.entranceLeafFront}>
                        <div className={styles.entranceLeafLines}>
                          <span className={styles.eLineTitle} />
                          <span className={styles.eLineFull} />
                          <span className={styles.eLineMid} />
                          <span className={styles.eLineFull} />
                          <span className={styles.eLineShort} />
                        </div>
                      </div>
                      <div className={styles.entranceLeafBack} />
                    </div>
                  ))}

                  <div className={styles.entranceCoverLeaf}>
                    <div className={styles.entranceCoverFront}>
                      <div className={styles.tomeInlaidFrame}>
                        <span className={styles.tomeDateStamp}>
                          {opening.guild.latestDate || "日記書庫"}
                        </span>
                        <div className={styles.tomeCenterTitle}>
                          <strong className={styles.tomeGuildTitle}>
                            {opening.guild.name}
                          </strong>
                          <div className={styles.tomeDividerLine} />
                          <div className={styles.tomeMetaChips}>
                            <span>
                              日記 {opening.guild.diaryCount.toLocaleString()} 冊
                            </span>
                          </div>
                        </div>
                        <span className={styles.tomeOpenPrompt}>
                          サーバー日記図書館
                        </span>
                      </div>
                    </div>
                    <div className={styles.entranceCoverBack}>
                      <div className={styles.entranceEndpaper} />
                    </div>
                  </div>
                </div>
              );
            })()}
          </div>,
          document.body,
        )}
    </>
  );
};

export default LobbyBookShowcase;
