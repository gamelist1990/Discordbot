import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { ChannelShelfSection } from "./types";
import styles from "./LibraryPage.module.css";

interface ShelfDirectoryDrawerProps {
  open: boolean;
  sections: ChannelShelfSection[];
  activeChannelName: string;
  activeShelfIndexInChannel: number;
  totalDiaries: number;
  onSelectShelf: (globalShelfIndex: number) => void;
  onClose: () => void;
}

const ShelfDirectoryDrawer: React.FC<ShelfDirectoryDrawerProps> = ({
  open,
  sections,
  activeChannelName,
  activeShelfIndexInChannel,
  totalDiaries,
  onSelectShelf,
  onClose,
}) => {
  const [filterText, setFilterText] = useState("");

  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  const filteredSections = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return sections;
    return sections.filter((s) => s.channelName.toLowerCase().includes(q));
  }, [sections, filterText]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      className={styles.drawerOverlay}
      role="dialog"
      aria-modal="true"
      aria-label="棚一覧"
      data-testid="library-directory-drawer"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className={styles.drawerPanel}>
        <div className={styles.drawerHead} data-testid="drawer-head">
          <div className={styles.drawerHeadText}>
            <h2 className={styles.drawerTitle}>棚一覧</h2>
            <p className={styles.drawerSub}>
              {sections.length} チャンネル · 全 {totalDiaries.toLocaleString()}{" "}
              冊
            </p>
          </div>
          <button
            type="button"
            className={styles.iconBtn}
            onClick={onClose}
            aria-label="棚一覧を閉じる"
          >
            <span className="material-icons-outlined">close</span>
          </button>
        </div>

        <div className={styles.drawerSearchWrap}>
          <span
            className={`material-icons-outlined ${styles.drawerSearchIcon}`}
            aria-hidden="true"
          >
            search
          </span>
          <input
            type="search"
            className={styles.drawerSearchInput}
            placeholder="チャンネル名で絞り込む…"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />
          {filterText && (
            <button
              type="button"
              className={styles.clearInlineBtn}
              onClick={() => setFilterText("")}
              aria-label="絞り込みをクリア"
            >
              <span className="material-icons-outlined" style={{ fontSize: 18 }}>
                close
              </span>
            </button>
          )}
        </div>

        <div className={styles.drawerList} data-testid="drawer-list">
          {filteredSections.length === 0 ? (
            <div className={styles.drawerEmpty}>
              一致する棚が見つかりませんでした
            </div>
          ) : (
            filteredSections.map((sec) => {
              const isCurrentSection = sec.channelName === activeChannelName;
              return (
                <div
                  key={sec.channelName}
                  className={`${styles.drawerSectionCard} ${
                    isCurrentSection ? styles.drawerSectionCardActive : ""
                  }`}
                >
                  <button
                    type="button"
                    className={styles.drawerSectionBtn}
                    data-testid="library-directory-item"
                    onClick={() => {
                      onSelectShelf(sec.firstShelfGlobalIndex);
                      onClose();
                    }}
                  >
                    <span
                      className={styles.drawerColorDot}
                      style={{ background: sec.palette.base }}
                      aria-hidden="true"
                    />
                    <span className={styles.drawerSectionText}>
                      <span className={styles.drawerChannelName}>
                        #{sec.channelName}
                      </span>
                      <span className={styles.drawerChannelMeta}>
                        {sec.diaryCount} 冊
                        {sec.shelfCount > 1 ? ` · ${sec.shelfCount} 棚` : ""}
                        {sec.latestDate ? ` · 最新 ${sec.latestDate}` : ""}
                      </span>
                    </span>
                    <span
                      className="material-icons-outlined"
                      style={{ fontSize: 18, opacity: 0.58 }}
                      aria-hidden="true"
                    >
                      chevron_right
                    </span>
                  </button>

                  {sec.shelfCount > 1 && (
                    <div className={styles.drawerSubShelves}>
                      {Array.from({ length: sec.shelfCount }, (_, sIdx) => {
                        const isActiveSub =
                          isCurrentSection && activeShelfIndexInChannel === sIdx;
                        return (
                          <button
                            key={sIdx}
                            type="button"
                            className={`${styles.drawerShelfChip} ${
                              isActiveSub ? styles.drawerShelfChipActive : ""
                            }`}
                            onClick={() => {
                              onSelectShelf(sec.firstShelfGlobalIndex + sIdx);
                              onClose();
                            }}
                          >
                            棚 {sIdx + 1}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </aside>
    </div>,
    document.body,
  );
};

export default ShelfDirectoryDrawer;
