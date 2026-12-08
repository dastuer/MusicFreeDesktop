import React, { useEffect, useMemo, useRef, useState } from "react";
import Icon from "../base/Icon";
import Cover from "../base/Cover";
import {
    TrackPlayerSingleton,
    loadCurrentLyric,
    useCurrentMusic,
    useCurrentLyric,
    useLyricTranslationOn,
    useMusicState,
    useProgress,
} from "@/core/trackPlayer";
import { navigateToArtist } from "@/utils/artistNav";
import { showLocalMatchPanel } from "@/components/base/LocalMatchPanel";

/**
 * 播放详情页·歌词页：左大封面 + 右侧滚动歌词。
 * 收起按钮在左上角，本地音乐额外有右上角的「匹配歌词与封面」入口。
 * 与评论页并列放在 MusicDetailOverlay 的 .music-detail-views 里，
 * 由容器的 view 状态驱动上下滑动切换。
 */

function formatTime(s: number) {
    const sec = Math.floor(s % 60);
    const min = Math.floor(s / 60);
    return `${min}:${sec.toString().padStart(2, "0")}`;
}

export default function MusicDetailLyricPage(props: {
    visible: boolean;
    active: boolean;
    onClose: () => void;
}) {
    const { visible, active, onClose } = props;
    const currentMusic = useCurrentMusic();
    const musicState = useMusicState();
    const playing = musicState === "playing";
    const progress = useProgress();
    const lyric = useCurrentLyric();
    const translationOn = useLyricTranslationOn();
    const lyricRef = useRef<HTMLDivElement>(null);
    const [userScrolled, setUserScrolled] = useState(false);
    const [scrollIndex, setScrollIndex] = useState(-1);
    const [backdropFailed, setBackdropFailed] = useState(false);
    const [lastBackdropSrc, setLastBackdropSrc] = useState(currentMusic?.artwork ?? "");
    if (lastBackdropSrc !== (currentMusic?.artwork ?? "")) {
        setLastBackdropSrc(currentMusic?.artwork ?? "");
        setBackdropFailed(false);
    }

    useEffect(() => {
        if (visible && currentMusic) {
            loadCurrentLyric(currentMusic);
        }
    }, [visible, currentMusic?.id]);

    // 歌词自动滚动到当前行
    const activeIndex = useMemo(() => {
        let index = -1;
        lyric.forEach((item, i) => {
            if (item.time <= progress.position + 0.2) {
                index = i;
            }
        });
        return index;
    }, [lyric, progress.position]);

    // 本页面是否已经完成过一次定位：首次直接到位，之后才平滑滚动
    const positionedRef = useRef(false);

    useEffect(() => {
        const container = lyricRef.current;
        // 收起（整页已滑出）或不在歌词页时都不定位，避免对不可见容器做测量
        if (!visible || !active) {
            positionedRef.current = false;
            return;
        }
        if (!container) {
            return;
        }
        const line = container.querySelector<HTMLElement>(
            `.lyric-line[data-index="${activeIndex}"]`,
        );
        if (!line) {
            return;
        }
        if (userScrolled) {
            positionedRef.current = false;
            return;
        }
        const containerRect = container.getBoundingClientRect();
        const lineRect = line.getBoundingClientRect();
        container.scrollTo({
            top:
                container.scrollTop +
                (lineRect.top - containerRect.top) +
                lineRect.height / 2 -
                containerRect.height / 2 +
                // 激活行比居中位置再上移一行（行高固定 40px，多滚一行正好上移一格）
                lineRect.height,
            behavior: positionedRef.current ? "smooth" : "auto",
        });
        positionedRef.current = true;
    }, [activeIndex, userScrolled, visible, active, lyric.length]);

    // 滚动浏览时激活行跟随滚动位置（距容器中心最近的一行）；
    // 浏览期间播放位置那行以 .playing 主题色同时点亮，两处激活并存互不挤占
    const displayIndex = userScrolled ? scrollIndex : activeIndex;
    const scrollLine = userScrolled && scrollIndex >= 0 ? lyric[scrollIndex] : undefined;

    const updateScrollIndex = () => {
        const container = lyricRef.current;
        if (!container) {
            return;
        }
        const containerRect = container.getBoundingClientRect();
        const centerY = containerRect.top + containerRect.height / 2;
        let best = -1;
        let bestDist = Infinity;
        container.querySelectorAll<HTMLElement>(".lyric-line").forEach((line) => {
            const rect = line.getBoundingClientRect();
            const dist = Math.abs(rect.top + rect.height / 2 - centerY);
            if (dist < bestDist) {
                bestDist = dist;
                best = Number(line.dataset.index);
            }
        });
        setScrollIndex(best);
    };

    if (!currentMusic) {
        return null;
    }

    return (
        <div className={`music-detail-view lyric${active ? " current" : ""}`}>
            {/* 封面动态弥散氛围背景：高模糊封面图 + 随明暗主题切换的柔光遮罩 */}
            <div className="music-detail-backdrop" aria-hidden>
                {currentMusic.artwork && !backdropFailed && (
                    <img
                        className="music-detail-backdrop-img"
                        src={currentMusic.artwork}
                        alt=""
                        draggable={false}
                        onError={() => setBackdropFailed(true)}
                    />
                )}
                <div className="music-detail-backdrop-wash" />
            </div>
            <button
                className="titlebar-nav-btn music-detail-collapse"
                style={{ width: 36, height: 36 }}
                onClick={onClose}
                title="收起"
            >
                <Icon
                    name="chevronDown"
                    size={22}
                    style={{ color: "var(--text-secondary)" }}
                />
            </button>
            {currentMusic.localPath && (
                <button
                    className="titlebar-nav-btn music-detail-local-match"
                    title="匹配歌词与封面"
                    onClick={() =>
                        showLocalMatchPanel({
                            mode: "single",
                            items: [currentMusic],
                            onDone: (outcome) => {
                                // 封面已由匹配管线同步到当前曲；这里只负责歌词就重载一次。
                                // 若匹配期间切了歌，按「现在正在播的」重载，别把旧歌的词安到新歌头上
                                const cur = TrackPlayerSingleton.currentMusic;
                                if (outcome.status === "matched" && cur?.localPath) {
                                    loadCurrentLyric(cur);
                                }
                            },
                        })
                    }
                >
                    <Icon
                        name="refresh"
                        size={17}
                        style={{ color: "var(--text-secondary)" }}
                    />
                </button>
            )}
            <div className="music-detail-body">
                <div className="music-detail-turntable">
                    {/* 精致金属唱针：播放时落到黑胶纹路区，暂停时优雅抬起归位 */}
                    <div
                        className={`music-detail-tonearm${playing ? " playing" : ""}`}
                        aria-hidden
                    >
                        <svg viewBox="0 0 112 180" fill="none">
                            <defs>
                                <linearGradient id="mfd-arm-metal" x1="0" y1="0" x2="1" y2="1">
                                    <stop offset="0%" stopColor="#f4f4f8" />
                                    <stop offset="48%" stopColor="#b5b6c0" />
                                    <stop offset="100%" stopColor="#dfe0e8" />
                                </linearGradient>
                                <linearGradient id="mfd-arm-hub" x1="0" y1="0" x2="0" y2="1">
                                    <stop offset="0%" stopColor="#f8f8fc" />
                                    <stop offset="100%" stopColor="#9d9fa9" />
                                </linearGradient>
                                <linearGradient id="mfd-arm-head" x1="0" y1="0" x2="1" y2="1">
                                    <stop offset="0%" stopColor="#46464f" />
                                    <stop offset="100%" stopColor="#1e1e24" />
                                </linearGradient>
                            </defs>
                            {/* 唱臂主杆：从枢轴沿自然折角延伸至唱头 */}
                            <path
                                d="M22 22 L42 86 Q45 96 53 102 L77 121"
                                stroke="url(#mfd-arm-metal)"
                                strokeWidth="6.5"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                            />
                            {/* 细高光描边增强金属立体感 */}
                            <path
                                d="M21 22 L41 85 Q44 94 52 100 L76 119"
                                stroke="rgba(255,255,255,0.55)"
                                strokeWidth="1.4"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                            />
                            {/* 唱头壳体与针尖 */}
                            <g transform="translate(80, 124) rotate(38)">
                                <rect
                                    x="-8"
                                    y="-5"
                                    width="22"
                                    height="12"
                                    rx="3"
                                    fill="url(#mfd-arm-head)"
                                    stroke="rgba(255,255,255,0.22)"
                                    strokeWidth="0.9"
                                />
                                <rect
                                    x="-3"
                                    y="-2.2"
                                    width="12"
                                    height="2.2"
                                    rx="1.1"
                                    fill="rgba(255,255,255,0.42)"
                                />
                                <path
                                    d="M14 1 L18 1.8"
                                    stroke="#e2e3ea"
                                    strokeWidth="1.8"
                                    strokeLinecap="round"
                                />
                            </g>
                            {/* 枢轴底座：外环 + 金属倒角 + 中心轴帽 */}
                            <circle
                                cx="22"
                                cy="22"
                                r="16"
                                fill="rgba(28, 28, 34, 0.72)"
                                stroke="rgba(255, 255, 255, 0.28)"
                                strokeWidth="1.2"
                            />
                            <circle cx="22" cy="22" r="11" fill="url(#mfd-arm-hub)" />
                            <circle cx="22" cy="22" r="4.8" fill="#2c2c34" />
                            <circle cx="20.6" cy="20.6" r="1.4" fill="rgba(255, 255, 255, 0.55)" />
                        </svg>
                    </div>
                    <div className={`music-detail-cover-wrap${playing ? " playing" : ""}`}>
                        <Cover
                            src={currentMusic.artwork}
                            size="100%"
                            borderRadius="50%"
                            className="music-detail-cover"
                            style={{ width: "100%", height: "100%" }}
                        />
                    </div>
                </div>
                <div className="music-detail-info">
                    <div className="music-detail-title">{currentMusic.title}</div>
                    <div
                        className="music-detail-artist"
                        title="查看歌手"
                        style={{ cursor: "pointer" }}
                        onClick={() => {
                            void navigateToArtist(currentMusic);
                            onClose();
                        }}
                    >
                        {currentMusic.artist}
                        {currentMusic.album ? ` - ${currentMusic.album}` : ""}
                    </div>
                    <div className="music-detail-lyric-wrap">
                        <div
                            className="music-detail-lyric"
                            ref={lyricRef}
                            onWheel={() => {
                                setUserScrolled(true);
                                updateScrollIndex();
                                clearTimeout((lyricRef.current as any)?._scrollTimer);
                                (lyricRef.current as any)._scrollTimer = setTimeout(
                                    () => setUserScrolled(false),
                                    3000,
                                );
                            }}
                            onScroll={() => {
                                // 自动跟随产生的滚动不算手动浏览
                                if (userScrolled) {
                                    updateScrollIndex();
                                }
                            }}
                        >
                            {lyric.length ? (
                                lyric.map((item, index) => (
                                    <div
                                        key={index}
                                        data-index={index}
                                        className={`lyric-line${
                                            index === displayIndex ? " active" : ""
                                        }${
                                            userScrolled && index === activeIndex ? " playing" : ""
                                        }`}
                                    >
                                        <div className="lyric-original">{item.lrc || "·"}</div>
                                        {translationOn && item.translation && (
                                            <div className="lyric-translation">
                                                {item.translation}
                                            </div>
                                        )}
                                    </div>
                                ))
                            ) : (
                                <div className="empty-hint">纯音乐，请欣赏</div>
                            )}
                        </div>
                        {/* 滑动歌词时钉在歌词区右侧：水平准星细线 + 起始时间胶囊，点击跳到该句 */}
                        {scrollLine && (
                            <>
                                <div className="lyric-seek-guide" aria-hidden />
                                <button
                                    className="lyric-time-pill"
                                    title="跳到这句"
                                    onClick={() => {
                                        TrackPlayerSingleton.seekTo(scrollLine.time);
                                        // 暂停状态下点胶囊：跳到该句后继续播放
                                        if (!playing) {
                                            TrackPlayerSingleton.togglePlay();
                                        }
                                        setUserScrolled(false);
                                        clearTimeout((lyricRef.current as any)?._scrollTimer);
                                    }}
                                >
                                    <Icon name="play" size={10} />
                                    {formatTime(scrollLine.time)}
                                </button>
                            </>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
