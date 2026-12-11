import { atom, getDefaultStore, useAtomValue } from "jotai";
import EventEmitter from "eventemitter3";
import {
    buildLocalMediaUrl,
    buildRemoteMediaUrl,
    getPluginByMedia,
    getSortedPluginsWithAbility,
    ipcInvoke,
    pluginCall,
} from "./ipc";
import {
    MAX_MUSIC_HISTORY,
    getMusicHistory,
    setMusicHistory,
} from "./musicHistory";
import { matchLocalLyric } from "./localLyricMatch";
import { getQuality, setQuality } from "./appConfig";
import {
    registerMediaElement,
    setPlaybackActive,
    unregisterMediaElement,
} from "./audioEffect";
import {
    bindProgressPersistence,
    clearAllProgress,
    getInitialSession,
    getRestoredSession,
    getStoredPlayList,
    isAutoPlayOnLaunchEnabled,
    saveSessionPlayList,
} from "./playProgress";

export type MusicState = "playing" | "paused" | "stopped" | "loading";
export type MusicRepeatMode = "off" | "queue" | "single";

/**
 * 内联封面尺寸上限。超过就认为它是"整张图塞成 base64"，不该进 localStorage、
 * 也不该交给 MediaMetadata（Chromium 会直接报 "MediaImage src exceeds maximum URL length"，
 * 并把这条错误连着几 MB 的 base64 打到控制台）。
 */
const MAX_PERSISTED_ARTWORK = 64 * 1024;

export const enum TrackPlayerEvents {
    PlayEnd = "PlayEnd",
    CurrentMusicChanged = "CurrentMusicChanged",
    ProgressChanged = "ProgressChanged",
    StateChanged = "StateChanged",
    /** 音源解析 / 音频加载失败（payload 见 IPlayFailurePayload） */
    PlayFailed = "PlayFailed",
    /** 切换音质失败（播放不打断，保持原音质继续播；payload 见 IQualitySwapFailedPayload） */
    QualitySwapFailed = "QualitySwapFailed",
}

/** 播放失败事件的载荷 */
export interface IPlayFailurePayload {
    musicItem: IMusic.IMusicItem;
    /** 失败原因（已转成可读短句） */
    reason: string;
    /** 是否会自动跳到下一首 */
    willSkip: boolean;
    /** 降级重试到的音质档：有值说明本曲没放弃，正在换低档音质重试 */
    downgradedTo?: IMusic.IQualityKey;
}

/** 音质切换失败事件的载荷（切换失败时不打断播放，继续用原音源） */
export interface IQualitySwapFailedPayload {
    musicItem: IMusic.IMusicItem;
    /** 失败原因（已转成可读短句） */
    reason: string;
}

/** resolveMediaUrl 成功时的返回；预加载任务里也存这一份 */
interface IResolvedMediaSource {
    src: string;
    source?: IPlugin.IMediaSourceResult;
    /** 实际命中直链的音质档；本地文件 / 条目自带直链没有档位概念，为 null */
    quality: IMusic.IQualityKey | null;
}

/**
 * 一次「预载下一首」的任务：提前解析音源、并用影子 <audio> 预缓冲。
 * 到点交接时，解析与缓冲这两段最耗时的等待都已经在背景里完成了。
 */
interface IPreloadTask {
    musicItem: IMusic.IMusicItem;
    /** 规划时的队列版本：对不上说明队列动过，定下的下一首可能已不在队列 / 顺序变了 */
    queueVersion: number;
    /** 「下一首」是随机模式按本轮顺序定下的：skipToNext 要采纳这个决定而不是再算一次 */
    fromShuffle: boolean;
    /** 预载时的默认音质：期间用户改过音质的话，备好的音源就过期了 */
    qualityRequest: IMusic.IQualityKey;
    /** 音源解析 + 影子挂载的收尾（内部全捕获，永不 reject） */
    done: Promise<void>;
    /** 解析成功后挂上的影子 <audio>：paused 只缓冲不出声；解析失败 / 影子报错时为 null */
    audio: HTMLAudioElement | null;
    /** 解析结果：失败为 null */
    resolved: IResolvedMediaSource | null;
}

/**
 * 单次 getMediaSource 的最长等待。
 * 换歌时旧歌已经被停掉，等待期是静音的，所以不能让一个卡死的音源拖满 pluginCall 的 30s。
 */
const MEDIA_SOURCE_TIMEOUT = 10000;

/**
 * 无缝切音质：影子 <audio> 等缓冲就绪（canplay）的最长时限。
 * 等待期间旧音源一直在响，多等没有听感代价；超时说明新音源起不来，
 * 与其交接过去必卡，不如放弃切换、保持现状继续播。
 */
const QUALITY_SWAP_READY_TIMEOUT = 15000;

/**
 * 无缝切音质：交接前把影子摆到实时位置的 seek 的最长等待。
 * 位置落在已缓冲范围内时瞬时完成；超出范围要重新取流，等不到就放弃切换。
 */
const QUALITY_SWAP_SEEK_TIMEOUT = 8000;

/**
 * 距当前这首歌播完还剩多少秒（墙钟时间，倍速已折算）就开始预载下一首。
 * 要盖住「音源解析（慢插件可到 10s+）+ 首段缓冲」的耗时，又不想太早白发流量，20s 是折中。
 */
const PRELOAD_AHEAD_SECONDS = 20;

/** 连续 N 首都播不出来就停下，不再自动往后跳（否则坏音源会把整个歌单空转一圈） */
const MAX_AUTO_SKIP = 3;

/** 本曲内音质降级重试的上限：低→标准→高清→无损一共 4 档，从顶到底最多降 3 次 */
const MAX_QUALITY_RETRY = 3;

/**
 * 「上一首」回退栈的容量：与持久化播放历史同一条上限（History 页那份，见 musicHistory）。
 */
const MAX_HISTORY = MAX_MUSIC_HISTORY;

/**
 * 队列里认一首歌用的键。与 `musicSheet` 的 `mediaKey`、`MusicList` 的 `musicKey` 同一约定，
 * 也与 `getMusicIndexInPlayList` 的匹配口径一致。
 */
function playListKey(musicItem: IMusic.IMusicItem) {
    return `${musicItem.platform}-${musicItem.id}`;
}

/** 能进播放队列吗：得有 id（去重和增删都按它认），tmp 路径的临时文件不算 */
function isQueueable(musicItem?: IMusic.IMusicItem | null) {
    return !!musicItem?.id && !musicItem.localPath?.startsWith?.("tmp");
}

/**
 * 把一份列表整理成能进播放队列的样子：没有 id 的丢掉（队列里靠 platform+id 定位，
 * 没 id 的歌既找不到下标也删不掉），同一首只留第一份。
 *
 * 追加和整队替换共用这一条，所以播放列表面板里永远不会有重复行。
 */
function toQueueableList(musicItems: IMusic.IMusicItem[]) {
    const seen = new Set<string>();
    return musicItems.filter((it) => {
        if (!isQueueable(it) || seen.has(playListKey(it))) {
            return false;
        }
        seen.add(playListKey(it));
        return true;
    });
}

/**
 * 原地 Fisher-Yates 洗牌。
 * 不要用 `sort(() => Math.random() - 0.5)`：比较器时随机时固定，结果分布并不均匀，
 * 某些位置组合会明显偏多，这本身就是随机播放「总撞到那几首」的一个来源。
 */
function shuffleInPlace<T>(list: T[]): T[] {
    for (let i = list.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
}

/** MediaError 转成人话（见 HTMLMediaElement.error） */
function describeMediaError(err?: MediaError | null) {
    switch (err?.code) {
        case 1:
            return "音频加载被中断";
        case 2:
            return "音频流网络中断";
        case 3:
            return "音频解码失败";
        case 4:
            return "音源返回的音频无法播放（链接可能已失效）";
        default:
            return "音频加载失败";
    }
}

/** play() 抛出的异常转成人话 */
function describePlayError(e: any) {
    if (e?.name === "NotSupportedError") {
        return "音源返回的音频无法播放（链接可能已失效）";
    }
    if (e?.name === "NotAllowedError") {
        return "浏览器未允许自动播放";
    }
    if (e?.name === "AbortError") {
        return "播放被新的请求中断";
    }
    return e?.message ?? String(e ?? "未知原因");
}

/** 音质档位从低到高：对齐与降级都按这个顺序 */
const QUALITY_LADDER: IMusic.IQualityKey[] = ["low", "standard", "high", "super"];

/**
 * 条目声明了可用音质（`qualities`）时对齐请求档：
 * 请求档在支持列表里就原样用；不在就降到不高于请求档的最高支持档；
 * 支持档全部高于请求档时取最低的支持档（声明显然不含请求档，与其赌插件兜底
 * 不如直接用声明里最稳的最低档）。没声明则返回 null，调用方按原请求档解析。
 */
function pickSupportedQuality(
    requested: IMusic.IQualityKey,
    qualities?: IMusic.IQuality,
): IMusic.IQualityKey | null {
    if (!qualities || typeof qualities !== "object") {
        return null;
    }
    const supported = QUALITY_LADDER.filter((q) => qualities[q]);
    if (!supported.length) {
        return null;
    }
    const reqIdx = QUALITY_LADDER.indexOf(requested);
    const atOrBelow = supported.filter((q) => QUALITY_LADDER.indexOf(q) <= reqIdx);
    return atOrBelow.length ? atOrBelow[atOrBelow.length - 1] : supported[0];
}

/**
 * 解析音源用的音质尝试序列：从起始档逐级下降，最多 3 档——单次调用最长等 10s，
 * 四档全试要 40s，比换歌能忍受的静默期长太多。standard 及以上天然在 3 档以内；
 * low 不经过 standard，而很多音源只有标准档稳定可用，给它补一个 standard 兜底。
 */
function resolveQualityLadder(first: IMusic.IQualityKey): IMusic.IQualityKey[] {
    const idx = QUALITY_LADDER.indexOf(first);
    const ladder = QUALITY_LADDER.slice(0, idx + 1).reverse();
    if (!ladder.includes("standard")) {
        ladder.push("standard");
    }
    return ladder.slice(0, 3);
}

export { resolveQualityLadder };

/** ---------- jotai atoms ---------- */
/** 音量默认值：没存过、或存的不是数字时用 */
export const DEFAULT_VOLUME = 0.8;

/**
 * 读回存过的音量。setup() 与 volumeAtom 共用这一份，否则两边初值不一致，
 * 第一次按方向键就会把用户音量弹回默认值。
 */
function getStoredVolume(): number {
    const raw = localStorage.getItem("volume");
    if (raw === null) {
        return DEFAULT_VOLUME;
    }
    const stored = Number(raw);
    return Number.isFinite(stored) ? Math.min(Math.max(stored, 0), 1) : DEFAULT_VOLUME;
}

/** 倍速可调范围，与播放栏的倍速菜单一致 */
export const RATE_RANGE = { min: 0.5, max: 2 };

/** 读回存过的倍速：没存过 / 存了范围外的值都回 1.0 */
function getStoredRate(): number {
    const raw = localStorage.getItem("rate");
    if (raw === null) {
        return 1;
    }
    const stored = Number(raw);
    return Number.isFinite(stored) && stored >= RATE_RANGE.min && stored <= RATE_RANGE.max
        ? stored
        : 1;
}

export const playListAtom = atom<IMusic.IMusicItem[]>([]);
export const currentMusicAtom = atom<IMusic.IMusicItem | null>(null);
export const musicStateAtom = atom<MusicState>("stopped");
export const repeatModeAtom = atom<MusicRepeatMode>("off");
export const progressAtom = atom<{ position: number; duration: number }>({
    position: 0,
    duration: 0,
});
export const rateAtom = atom<number>(getStoredRate());
export const volumeAtom = atom<number>(getStoredVolume());
/**
 * 选中的音质：appConfig 里那份「默认音质」的响应式视图。
 * 播放栏切音质、设置页改默认音质都写它，两处显示才能保持一致。
 */
export const qualityAtom = atom<IMusic.IQualityKey>(getQuality());
/**
 * 当前音源实际命中的音质档（播放栏徽标用）：请求了无损但插件只给了标准时，徽标得说实话。
 * null 表示还不知道 / 不适用（本地文件、条目自带直链没有档位概念）；
 * 解析成功时更新，重新解析前清空（期间徽标回退显示默认音质）。
 */
export const playingQualityAtom = atom<IMusic.IQualityKey | null>(null);
/**
 * 正在无缝切换音质（新音质预缓冲中）：播放不间断，徽标只加个「切换中」的呼吸提示。
 */
export const qualitySwappingAtom = atom(false);
/**
 * 每次有歌进入播放队列自增（追加、整队替换都算）。
 * 播放条据此在歌单入口图标上弹一次「已添加到歌单列表」，不能只比对队列长度——
 * 把 200 首的队列换成 3 首的歌单，长度是减的，却同样是「歌进了播放列表」。
 */
export const playListAddedAtom = atom(0);

const store = getDefaultStore();

function setAtom<T>(atom_: any, value: T) {
    store.set(atom_, value);
}

/** ---------- 播放器 ---------- */

class TrackPlayer extends EventEmitter {
    private audio: HTMLAudioElement | null = null;
    /** 系统媒体面板的进度同步限频旗标（timeupdate 太密，1s 一次足够） */
    private mediaPositionThrottled = false;
    private _repeatMode: MusicRepeatMode = "off";
    private _playList: IMusic.IMusicItem[] = [];
    /**
     * 当前队列是哪份列表装进来的（各列表页给的稳定标识，见 `playWithReplacePlayList`）。
     * 只有「从某份列表整队替换」会改写它，重启时跟着队列一起还原。
     * 往队列里追加 / 移除歌曲**不改**这个标识：那是「在这份列表的基础上动动手脚」，
     * 不是换了列表——所以在同一份列表里继续点歌，不该重新整队替换、也不该再提示一次。
     */
    private _currentListId = "";
    /**
     * 播过的歌，按播放顺序，最后一项就是当前这首。
     * 「上一首」按它回退而不是按队列下标——随机播放下标没有「前一首」，
     * 列表里直接点歌之后也想回到刚才听到的那首。
     */
    private _history: IMusic.IMusicItem[] = [];
    /**
     * 「下一首播放」压进来的歌，`playListKey` 按登记先后排列。
     *
     * 队列本身只是它们排在当前这首后面，**能不能真播出来全看这个登记**：随机播放会随机挑下标、
     * 单曲循环压根不往下走，两条都会把它们挤掉。所以插队不能只靠位置，得单独记一笔。
     *
     * 只在内存里，不落盘：重启后队列顺序还原了，它们还排在当前这首后面，
     * 顺序播放照常播到；为随机/单曲循环把这点状态写进 localStorage 不值当。
     */
    private _pendingNext: string[] = [];
    private _currentMusic: IMusic.IMusicItem | null = null;
    /** 倍速：构造时读回上次的选择（与 rateAtom 同源），setup 时挂到 audio 上 */
    private _rate = getStoredRate();
    private pendingPlayId = "";
    /** 换歌时正在解析音源：期间播放器静音、状态为 loading */
    private isLoading = false;
    /** 因错误自动跳过的累计次数，真正播出声后归零 */
    private autoSkipCount = 0;
    /** 标记紧跟着的这次 play() 是错误自动跳引发的（此时不重置 autoSkipCount） */
    private autoSkipping = false;
    /**
     * 播放 / 音质切换共用的会话序号：每次 play() 和无缝音质切换都会自增，
     * 用于让过期（被后续请求取代）的解析结果与在途切换失效。
     */
    private playSeq = 0;
    /** 在途无缝音质切换的会话号：0 = 没有在途切换（见 startQualitySwap） */
    private swapSeq = 0;
    /** 预缓冲新音源的影子 <audio>：paused 只下载不出声，就绪后顶替 this.audio */
    private swapAudio: HTMLAudioElement | null = null;
    /** 摘掉影子元素上「等缓冲 / 等 seek」监听的收尾函数，取消切换时由 cancelQualitySwap 调用 */
    private swapWaitCleanup: (() => void) | null = null;
    /**
     * 队列版本号：播放队列每次增删 / 重排 / 整队替换都自增。
     * 预加载把它记进计划：到点交接前对一下，版本变了说明「接下来那首」的推算可能已过期。
     */
    private _queueVersion = 0;
    /**
     * 随机播放的「一轮」顺序（只存 playListKey，不存队列下标，队列内拖拽/增删不影响已定顺序）。
     *
     * 旧实现每切一首就独立 `Math.random()` 挑一个下标（有放回抽样）：单看每次都是均匀的，
     * 但一整个收听过程会成团——短短几首内反复撞上同几首、一轮下来又有不少歌一次没轮到，
     * 体感就是「随机老随机到那几首」。现在把队列洗成一轮固定顺序顺着走，走完再洗新一轮：
     * 一轮里每首歌恰好播一次，覆盖有保证，也不会出现局部聚簇。
     */
    private _shuffleOrder: string[] = [];
    /** 当前这首在 _shuffleOrder 里的 key；空串 = 当前不在这一轮里（队列外的歌 / 新一轮刚起头） */
    private _shuffleCursorKey = "";
    /** _shuffleOrder 是按哪个队列版本对过账的：队列动过就增量对齐，不整轮重洗 */
    private _shuffleSyncedVersion = -1;
    /**
     * 在途的预加载任务（可能没有）：临近播完时提前解析下一首的音源并预缓冲，
     * 到点直接交接，详见 maybePreloadNext / takePreloadFor。
     */
    private preload: IPreloadTask | null = null;
    /** 播放停滞自救用的定时器与次数（见 onAudioStall） */
    private stallTimer: ReturnType<typeof setTimeout> | null = null;
    private stallNudges = 0;
    /** 摆进度时挂上去的一次性监听，换歌前必须摘掉（见 applyStartPosition） */
    private pendingSeekListener: (() => void) | null = null;
    /** 启动时还原出来的起播位置：挂上音源时用一次就作废（见 play / restoreSession） */
    private pendingStartPosition = 0;
    /** 当前音源实际解析到的音质档（本地文件 / 条目自带直链为 null）：播放失败按它往下降级 */
    private resolvedQuality: IMusic.IQualityKey | null = null;
    /** 当前音源解析出的直链：降级重试时排除「换档了但插件给的还是同一条链」 */
    private resolvedSourceUrl: string | null = null;
    /** 标记紧跟着的这次 play() 是音质降级重试（此时不清零两个失败计数） */
    private qualityRetrying = false;
    /** 当前这首连续降级重试的次数：真正出声后归零（见 onAudioPlaying） */
    private qualityRetryCount = 0;

    setup() {
        if (this.audio) {
            return;
        }
        // 退出前的落盘点：主进程来要进度时，由 collectSessionProgress 现场给一份
        bindProgressPersistence(() => this.collectSessionProgress());
        const audio = new Audio();
        audio.preload = "auto";
        audio.volume = getStoredVolume();
        audio.playbackRate = this._rate;
        this.attachAudioListeners(audio);
        // 音效开着就接进 Web Audio 总线（关着不碰，保持原生直出）
        registerMediaElement(audio);
        this.audio = audio;

        // 音效总线跟着播放状态走：播时立刻唤醒，暂停/停止后延迟挂起以释放 CoreAudio 输出
        store.sub(musicStateAtom, () => {
            setPlaybackActive(store.get(musicStateAtom) === "playing");
        });
        setPlaybackActive(store.get(musicStateAtom) === "playing");

        // 恢复上次播放会话（播放列表 + 当前歌曲 + 进度），见 restoreSession
        this.restoreSession();

        // 「上一首」回退栈铺底：把持久化播放历史接回来，重启后上一首照样能退到上次收听
        void this.seedHistoryFromStore();

        // 「程序启动时自动播放」：开关开着且确实恢复了内容时，走与按播放键完全相同的路径
        // （togglePlay：有恢复的当前曲就解析并从记忆位置续播，没有就放队列第一首；
        // 两者都没有时它自己什么都不做）。解析失败照常走 PlayFailed 提示，不静默死循环。
        if (isAutoPlayOnLaunchEnabled()) {
            void this.togglePlay();
        }
    }

    /**
     * 给一个 <audio> 挂上播放器的全套生产监听。主元素（setup）与无缝换源的影子元素共用：
     * 所有 handler 都以「事件源 === this.audio」为门槛，影子在交接前、旧元素在退场后
     * 发出的事件都会被滤掉，不会污染进度 / 状态。
     */
    private attachAudioListeners(audio: HTMLAudioElement) {
        audio.addEventListener("ended", this.onEnded);
        audio.addEventListener("timeupdate", this.onProgress);
        audio.addEventListener("loadedmetadata", this.onProgress);
        audio.addEventListener("pause", this.onAudioPause);
        audio.addEventListener("play", this.onAudioPlay);
        audio.addEventListener("playing", this.onAudioPlaying);
        audio.addEventListener("error", this.onAudioError);
        // waiting / stalled：音源侧断流时浏览器会一直等下去，进度不再前进
        audio.addEventListener("waiting", this.onAudioStall);
        audio.addEventListener("stalled", this.onAudioStall);
    }

    /** 摘掉全套生产监听：无缝换源交接后让旧元素彻底退场（事件再也不会找上门） */
    private retireAudioElement(el: HTMLAudioElement) {
        el.removeEventListener("ended", this.onEnded);
        el.removeEventListener("timeupdate", this.onProgress);
        el.removeEventListener("loadedmetadata", this.onProgress);
        el.removeEventListener("pause", this.onAudioPause);
        el.removeEventListener("play", this.onAudioPlay);
        el.removeEventListener("playing", this.onAudioPlaying);
        el.removeEventListener("error", this.onAudioError);
        el.removeEventListener("waiting", this.onAudioStall);
        el.removeEventListener("stalled", this.onAudioStall);
        // 音效总线上的登记一并撤销：解绑源节点，先解除登记再清 src
        unregisterMediaElement(el);
        try {
            el.pause();
            el.removeAttribute("src");
            el.load();
        } catch {
            // ignore
        }
    }

    /**
     * 还原「上次播放会话」：上次退出时在听的那首歌 + 听到哪儿。
     *
     * 歌曲与进度只有一份来源 —— 主进程 `data/session.json`（`getRestoredSession()`），
     * 它是「退出前那一次」写下的：`sendSync` 同步取回，第一帧就能摆对；与 origin 无关，
     * 也不依赖 Chromium 的异步提交。播放队列另算，仍以 localStorage 的 `playList`
     * 为首帧来源（队列变化时才写，跟进度无关）。
     *
     * 只改状态与 atom，**不自动出声**（要不要接着听由用户按播放决定）。
     */
    private restoreSession() {
        try {
            const session = getInitialSession();
            const storedList = getStoredPlayList();
            const playList = storedList ?? session?.playList ?? null;
            if (playList?.length) {
                // 去重之前留下的旧队列（可能有重复行）在还原时一并整理掉
                this._playList = toQueueableList(playList);
                // 队列标识只认 localStorage 这份队列：退到会话文件那份时对不上号，宁可不认
                this._currentListId = storedList
                    ? localStorage.getItem("currentListId") ?? ""
                    : "";
                setAtom(playListAtom, this._playList);
                // 整理过（旧数据里有重复行或进不了队列的条目）就把这份写回 localStorage，
                // 否则下次启动读到的还是那盘带重复行的
                if (this._playList.length !== playList.length) {
                    localStorage.setItem("playList", JSON.stringify(this._playList));
                }
                // 顺手把队列同步回会话文件：那份只在「队列变化」时写，而它正是
                // 「localStorage 那份读不到（换了 origin / 被清）」时的唯一兜底
                saveSessionPlayList(this._playList);
            }

            const restored = getRestoredSession();
            if (restored) {
                this._currentMusic = restored.music;
                setAtom(currentMusicAtom, restored.music);
                if (restored.position > 0) {
                    // 进度条直接停在上次听到的位置：音源解析要时间，若先渲染 00:00 再跳回去，
                    // 会让人以为进度丢了。
                    setAtom(progressAtom, {
                        position: restored.position,
                        duration: restored.duration || restored.music.duration || 0,
                    });
                    // 记住它：用户按播放时（`togglePlay` → `play`）从这里起播
                    this.pendingStartPosition = restored.position;
                }
                console.log(
                    `[trackPlayer] 恢复上次播放：${restored.music.title ?? restored.music.id} @ ${formatSeconds(
                        restored.position,
                    )}`,
                );
            }

            const savedRepeat = localStorage.getItem("repeatMode");
            if (savedRepeat) {
                this._repeatMode = savedRepeat as MusicRepeatMode;
                setAtom(repeatModeAtom, this._repeatMode);
            }
        } catch (e) {
            // 恢复失败不影响使用，就当这次没有会话
            console.warn("[trackPlayer] 恢复上次播放失败", e);
        }
    }

    /**
     * 「上一首」回退栈铺底：从持久化播放历史（History 页那份，最多 300 首）取回跨会话的
     * 「刚才听过」。回退栈本身只记本次启动后的收听，重启后只剩空栈，「上一首」只能退到
     * 队列下标（随机模式下更是一只随机歌）；把历史倒序铺进栈底，重启后按上一首
     * 照样一路退回上一次收听。异步执行，不挡首帧。
     */
    private async seedHistoryFromStore() {
        try {
            const history = await getMusicHistory();
            if (!history.length) {
                return;
            }
            const curKey = this._currentMusic ? playListKey(this._currentMusic) : "";
            // 历史是「最近在前」，倒成「最早在前」铺到栈底。栈里已有的（极端情况下
            // 铺底完成前用户就已经点了歌）与当前这首不重复入底座：当前这首要独占栈顶
            const existing = new Set(this._history.map(playListKey));
            const older = history
                .slice()
                .reverse()
                .filter((it) => {
                    const key = playListKey(it);
                    return isQueueable(it) && key !== curKey && !existing.has(key);
                });
            this._history = [...older, ...this._history].slice(-MAX_HISTORY);
            // 回退栈靠「末尾 = 当前这首」往回退（见 takePreviousFromHistory）：
            // 还原出来的当前曲还没在本会话播过、不在栈里，补压到栈顶
            if (this._currentMusic) {
                const last = this._history[this._history.length - 1];
                if (!last || playListKey(last) !== curKey) {
                    this._history.push(this._currentMusic);
                }
            }
        } catch {
            // 铺底失败只是「上一首」退不远，不值得打扰
        }
    }

    /**
     * 退出前那一哆嗦：现场给出「当前歌曲 + 听到哪儿」。
     *
     * 位置优先取 `<audio>.currentTime`（拖动、倍速、暂停都算得准）；还没挂上音源时
     * （重启后还没按播放、或正在换歌）就用进度条上摆着的那个位置 —— 那正是上次
     * 还原出来、或用户刚拖过去的地方。
     */
    private collectSessionProgress() {
        const music = this._currentMusic;
        if (!music?.platform || !music?.id) {
            return null;
        }
        const audio = this.audio;
        const hasSource = !!audio?.src;
        const progress = store.get(progressAtom);
        const audioDuration =
            hasSource && Number.isFinite(audio?.duration ?? NaN) ? (audio!.duration as number) : 0;
        return {
            music,
            position: hasSource ? audio!.currentTime || 0 : progress.position || 0,
            duration: audioDuration || progress.duration || music.duration || 0,
        };
    }

    /** ---------- 内部事件 ---------- */
    private onProgress = (e: Event) => {
        // 事件源不是当前生产元素（影子预缓冲中、旧元素退场后）一律忽略
        if (!this.audio || e.target !== this.audio) {
            return;
        }
        // 进度还在走就说明没卡，撤掉停滞自救的定时器
        this.clearStallWatch();
        const progress = {
            position: this.audio.currentTime || 0,
            duration: this.audio.duration || 0,
        };
        setAtom(progressAtom, progress);
        this.emit(TrackPlayerEvents.ProgressChanged, progress);
        // 系统媒体面板的进度条（SMTC/控制中心）：秒级同步足够，别每个事件都设
        if (!this.mediaPositionThrottled) {
            this.mediaPositionThrottled = true;
            setTimeout(() => {
                this.mediaPositionThrottled = false;
                this.syncMediaPositionState();
            }, 1000);
        }
        // 这里不落盘：进度只在**退出前**记一次（见 collectSessionProgress）。
        // 播放中反复写文件既没有必要，也会在音源解析 / 网络抖动的窗口里写出坏位置。
        // 顺手看看是不是该预载下一首了（每秒也就几次，进来先被轻量条件挡掉）
        this.maybePreloadNext();
    };

    private clearStallWatch = () => {
        if (this.stallTimer) {
            clearTimeout(this.stallTimer);
            this.stallTimer = null;
        }
    };

    /**
     * 播放停滞自救。
     *
     * 音源/上游断流时，Chromium 会停在 waiting/stalled 一直等（甚至 paused 仍是 false），
     * 表现就是「播放到一半卡住」，而手动拖一下进度条就能恢复——因为那会重新发一次
     * Range 请求。这里把这个人工动作自动化：12 秒还没恢复就微调一点进度，
     * 强制浏览器重新取流。每首歌最多 3 次，避免对着彻底坏掉的音源空转。
     */
    private onAudioStall = (e: Event) => {
        if (!this.audio || e.target !== this.audio) {
            return;
        }
        if (this.stallTimer) {
            return;
        }
        this.stallTimer = setTimeout(() => {
            this.stallTimer = null;
            const audio = this.audio;
            if (!audio || audio.paused || audio.ended) {
                return;
            }
            if (this.stallNudges >= 3) {
                return;
            }
            this.stallNudges += 1;
            console.warn(
                `[trackPlayer] 播放停滞超过 12s，自动微调进度重新取流（第 ${this.stallNudges} 次）`,
            );
            try {
                // +0.05s 听感上约等于原地，但足以让浏览器作废当前缓冲区、重新请求
                audio.currentTime = (audio.currentTime || 0) + 0.05;
            } catch {
                // ignore
            }
        }, 12000);
    };

    private onAudioPause = (e: Event) => {
        if (!this.audio || e.target !== this.audio) {
            return;
        }
        this.clearStallWatch();
        // 换歌过程中的 pause 是加载流程的一部分，不能当成"用户按了暂停"
        if (this.isLoading) {
            return;
        }
        if (this._currentMusic) {
            setAtom(musicStateAtom, "paused");
        }
        this.syncMediaPlaybackState();
    };

    private onAudioPlay = (e: Event) => {
        if (!this.audio || e.target !== this.audio) {
            return;
        }
        setAtom(musicStateAtom, "playing");
        this.syncMediaPlaybackState();
    };

    private onAudioPlaying = (e: Event) => {
        if (!this.audio || e.target !== this.audio) {
            return;
        }
        // 真正出声了：撤掉停滞自救的定时器，并清零"连续失败自动跳过"与"降级重试"的计数
        this.clearStallWatch();
        this.isLoading = false;
        this.autoSkipCount = 0;
        this.qualityRetryCount = 0;
        setAtom(musicStateAtom, "playing");
    };

    private onAudioError = async (e: Event) => {
        // 事件源不是当前生产元素（影子预缓冲中、旧元素退场后）不归当前这首管
        if (!this.audio || e.target !== this.audio) {
            return;
        }
        const err = this.audio.error;
        console.warn(
            `[trackPlayer] media error code=${err?.code} message=${err?.message} srcLen=${this.audio?.src?.length ?? 0} srcPrefix=${this.audio?.src?.slice(0, 40) ?? "-"}`,
        );
        // 没有 src 说明这是上一首被换掉时留下的错误，不该算到当前这首头上
        if (!this._currentMusic || !this.audio?.src) {
            return;
        }
        await this.handlePlayFailure(this._currentMusic, describeMediaError(err));
    };

    /**
     * 断掉当前音源并静音。
     *
     * 换歌、以及播放失败时都必须走这一步：只改 jotai 状态是没用的，
     * `<audio>` 元素会继续把已经缓冲的上一首播完——这就是「切歌后还在播上一首」的根因。
     */
    private detachAudio() {
        this.clearStallWatch();
        this.clearPendingSeek();
        const audio = this.audio;
        if (!audio) {
            return;
        }
        audio.pause();
        audio.removeAttribute("src");
        try {
            // 只 removeAttribute 时，已缓冲的数据在部分情况下仍会继续出声，load() 让元素真正放弃旧资源
            audio.load();
        } catch {
            // ignore
        }
    }

    /** 摘掉「等元数据到位再摆进度」的监听，避免它落到下一首歌头上 */
    private clearPendingSeek() {
        if (this.pendingSeekListener) {
            this.audio?.removeEventListener("loadedmetadata", this.pendingSeekListener);
            this.pendingSeekListener = null;
        }
    }

    /**
     * 把播放位置摆到上次听到的地方（记忆播放进度 / 重启续播都走这里）。
     *
     * 关键点：要在 `<audio>` 还没拿到元数据（readyState = HAVE_NOTHING）时设置。
     * 规范要求此时把它记成「默认起播位置」，元数据到达后浏览器直接按这个偏移
     * 发起 Range 请求 —— 不会先老老实实从 0 下载到目标位置再跳过去（那样续播
     * 反而比从头播还慢）。若元数据已经就绪，则这次赋值立刻生效。
     */
    private applyStartPosition(audio: HTMLAudioElement, position: number) {
        if (!(position > 0) || !Number.isFinite(position)) {
            return;
        }
        this.clearPendingSeek();
        const seek = () => {
            try {
                audio.currentTime = position;
            } catch {
                // ignore
            }
        };
        seek();
        if (audio.readyState >= 1) {
            // HAVE_METADATA：上面那次已经落到位
            return;
        }
        // 兜底：个别音源/容器不认「默认起播位置」，元数据到位后再摆一次
        const listener = () => {
            this.pendingSeekListener = null;
            if (Math.abs((audio.currentTime || 0) - position) > 2) {
                seek();
            }
        };
        this.pendingSeekListener = listener;
        audio.addEventListener("loadedmetadata", listener, { once: true });
    }

    /** 进入"解析音源中"：立刻静音旧歌，状态置为 loading */
    private beginLoading() {
        this.isLoading = true;
        this.detachAudio();
        // 解析期间实际音质未知，徽标回退显示默认音质；解析成功后更新（见 play）
        setAtom(playingQualityAtom, null);
        if (this._currentMusic) {
            setAtom(musicStateAtom, "loading");
        }
    }

    /** 取消在途的加载（用户按暂停，或被一次新的换歌请求取代） */
    private cancelLoading() {
        this.pendingPlayId = "";
        this.isLoading = false;
        this.detachAudio();
        setAtom(musicStateAtom, this._currentMusic ? "paused" : "stopped");
    }

    /**
     * 作废在途的无缝音质切换：影子元素释放、等待监听摘除。
     * 被新的播放请求 / 新的音质选择取代时调用；没有在途切换时是无害的空操作。
     */
    private cancelQualitySwap() {
        if (!this.swapAudio && !this.swapSeq) {
            return;
        }
        this.swapSeq = 0;
        this.swapWaitCleanup?.();
        this.swapWaitCleanup = null;
        const shadow = this.swapAudio;
        this.swapAudio = null;
        if (shadow) {
            this.retireAudioElement(shadow);
        }
        setAtom(qualitySwappingAtom, false);
    }

    /**
     * 等影子元素就绪：okEvents 里任意一个先到就算成功，error 或超时算失败。
     * 超时 / 失败返回 false，调用方按「切换失败、保持旧音源继续播」收场。
     * 清理函数登记在 swapWaitCleanup 上：被取消时由 cancelQualitySwap 摘干净，
     * 悬置的 promise 不再有人等——后续代码靠 swapSeq 判定失效。
     */
    private waitForShadow(
        shadow: HTMLAudioElement,
        okEvents: string[],
        timeoutMs: number,
    ): Promise<boolean> {
        return new Promise<boolean>((resolve) => {
            let settled = false;
            const detach = () => {
                okEvents.forEach((ev) => shadow.removeEventListener(ev, onOk));
                shadow.removeEventListener("error", onError);
                clearTimeout(timer);
            };
            const finish = (ok: boolean) => {
                if (settled) {
                    return;
                }
                settled = true;
                if (this.swapWaitCleanup === detach) {
                    this.swapWaitCleanup = null;
                }
                detach();
                resolve(ok);
            };
            const onOk = () => finish(true);
            const onError = () => finish(false);
            const timer = setTimeout(() => finish(false), timeoutMs);
            this.swapWaitCleanup = detach;
            okEvents.forEach((ev) => shadow.addEventListener(ev, onOk));
            shadow.addEventListener("error", onError);
        });
    }

    /**
     * 播放中切换音质（无缝换源）：不打断当前播放。
     *
     * 旧音源继续响；后台按新档解析直链，并用一个影子 <audio> 从「当时的实时位置」
     * 开始预缓冲（paused，只下载不出声）。缓冲就绪（canplay）后把交接点对到此刻的
     * 实时位置，等 seek 落定，再在一个 tick 内完成交接：换引用、旧元素退场、影子
     * 接着播 —— 听感无间断，进度条照常走。
     *
     * 作废判据沿用 playSeq：任何新的 play()（换歌、跳歌、降级重试）都会使在途切换
     * 失效，play() 入口会顺手把影子清掉。解析不出新直链 / 影子加载失败 / 缓冲超时
     * 时保持现状（旧音源还在播），发 QualitySwapFailed 让 UI 说一声，绝不为了换
     * 音质打断播放。
     */
    private async startQualitySwap(musicItem: IMusic.IMusicItem) {
        this.cancelQualitySwap();
        const swapSeq = ++this.playSeq;
        this.swapSeq = swapSeq;
        setAtom(qualitySwappingAtom, true);
        /** 收场：只在仍是本轮会话时清旗子（否则说明已被取代，别去碰别人的状态） */
        const settle = () => {
            if (this.swapSeq === swapSeq) {
                this.swapSeq = 0;
                setAtom(qualitySwappingAtom, false);
            }
        };
        const fail = (reason: string) => {
            this.cancelQualitySwap();
            settle();
            console.warn(`[trackPlayer] 切换音质失败：${reason}，继续以当前音质播放`);
            this.emit(TrackPlayerEvents.QualitySwapFailed, {
                musicItem,
                reason,
            } as IQualitySwapFailedPayload);
        };
        try {
            const resolved = await this.resolveMediaUrl(musicItem);
            if (swapSeq !== this.playSeq) {
                // 已被换歌 / 新的切换取代（影子已由 play() / cancelQualitySwap 清掉）
                return;
            }
            if (!resolved) {
                fail("音源没有返回可播放的链接");
                return;
            }
            if ((resolved.source?.url ?? null) === this.resolvedSourceUrl) {
                // 转一圈还是同一条直链（重复点同一档、或插件对多档回同一条链）：
                // 听不出区别，不值得折腾一次交接
                settle();
                return;
            }
            const old = this.audio;
            if (!old) {
                settle();
                return;
            }
            // 影子从「此刻的实时位置」开始预缓冲：paused 不出声，preload=auto 只管下载。
            // 元数据未就绪时设 currentTime 即「默认起播位置」，与 applyStartPosition 同一招。
            const shadow = new Audio();
            shadow.preload = "auto";
            shadow.volume = old.volume;
            shadow.playbackRate = this._rate;
            this.attachAudioListeners(shadow);
            // 交接过来的新元素同样要进音效总线，否则换完音质音效就掉了
            registerMediaElement(shadow);
            shadow.src = resolved.src;
            const bufferedFrom = old.currentTime || 0;
            if (bufferedFrom > 0) {
                try {
                    shadow.currentTime = bufferedFrom;
                } catch {
                    // ignore
                }
            }
            this.swapAudio = shadow;
            // 等缓冲就绪（canplay）：等待期间旧歌一直在响，超时说明新音源起不来，放弃
            const ready = await this.waitForShadow(shadow, ["canplay"], QUALITY_SWAP_READY_TIMEOUT);
            if (swapSeq !== this.playSeq) {
                return;
            }
            if (!ready) {
                fail("新音源缓冲超时或加载失败");
                return;
            }
            // 交接点对到此刻的实时位置：等待期间旧歌在继续走、用户也可能拖过进度。
            // 位置在已缓冲范围内时 seek 瞬时完成；要重新取流时旧歌兜着，等不起就放弃。
            const handoverPosition = old.currentTime || 0;
            try {
                shadow.currentTime = handoverPosition;
            } catch {
                // ignore
            }
            const aligned = await this.waitForShadow(
                shadow,
                ["seeked", "canplay"],
                QUALITY_SWAP_SEEK_TIMEOUT,
            );
            if (swapSeq !== this.playSeq) {
                return;
            }
            if (!aligned) {
                fail("新音源跟不上播放进度");
                return;
            }
            // ===== 交接：一个 tick 内完成 =====
            // 位置以这一刻为准（毫秒级的漂移，仍在缓冲内，瞬时完成）
            const finalPosition = old.currentTime || 0;
            try {
                shadow.currentTime = finalPosition;
            } catch {
                // ignore
            }
            this.swapWaitCleanup?.();
            this.swapWaitCleanup = null;
            this.swapAudio = null;
            this.swapSeq = 0;
            this.clearPendingSeek();
            this.audio = shadow;
            this.resolvedQuality = resolved.quality;
            this.resolvedSourceUrl = resolved.source?.url ?? null;
            setAtom(playingQualityAtom, resolved.quality);
            setAtom(qualitySwappingAtom, false);
            // 用户在等待期间按过暂停就别替他出声：影子已就位（停在同一位置），
            // 下次播放直接是新音质。先记状态再退场——退场会 pause 掉旧元素。
            const wasPlaying = !old.paused;
            // 旧元素退场：监听已摘，随后 load() 引发的事件不会再进来
            this.retireAudioElement(old);
            if (wasPlaying) {
                shadow.play().catch((err) =>
                    console.warn("[trackPlayer] quality swap play failed", err?.name ?? err),
                );
            }
        } catch (e: any) {
            fail(e?.message ?? String(e ?? "未知原因"));
        }
    }

    /** ---------- 预载下一首（无缝切歌） ---------- */

    /**
     * 临近播完时把下一首要做的两件慢事提前做掉：解析音源（插件请求，慢插件 10s+）、
     * 首段缓冲。到点换歌时这两步都已完成，交接只剩换引用 + play()，听感上无缝。
     *
     * 触发点在 timeupdate：距播完不足 PRELOAD_AHEAD_SECONDS（墙钟，倍速已折算）就开始，
     * 且整首歌内只发一次。预载复用了无缝切音质的影子元素套路：paused 只缓冲不出声，
     * 生产监听照样挂着但事件被 `e.target !== this.audio` 挡住，交接前影子是"隐形"的。
     *
     * 与主进程的写穿缓存天然配合：影子的连接不断，MediaDownloader 就会把整首下完落盘，
     * 交接后续播到缓冲之外时多半直接命中完整缓存。
     */
    private maybePreloadNext() {
        if (this.preload || this.isLoading || this.swapSeq) {
            return;
        }
        const audio = this.audio;
        if (!audio?.src) {
            return;
        }
        const duration = audio.duration;
        if (!Number.isFinite(duration) || duration <= 0) {
            return;
        }
        const remaining = (duration - (audio.currentTime || 0)) / (this._rate || 1);
        if (remaining > PRELOAD_AHEAD_SECONDS) {
            return;
        }
        const plan = this.planNextTrack();
        if (plan) {
            this.startPreload(plan.musicItem, plan.fromShuffle);
        }
    }

    /**
     * 「当前这首播完之后该播哪首」的规划，与 onEnded → skipToNext 的实际走向同一套判据：
     * 待播登记优先；单曲循环没有下一首；队列空、off 模式到队尾就停。
     *
     * 随机模式的下一首本来由临播时从本轮顺序里取，这里提前把那一首定下来存进计划，
     * skipToNext 到点直接采纳（见 takePlannedShuffleNext）——否则到点再沿顺序算一次，
     * 挑中的多半不是备好的那首，无缝就落空了。窗口期内队列动过的话 queueVersion
     * 对不上，计划作废、按当前顺序重新取。
     */
    private planNextTrack(): { musicItem: IMusic.IMusicItem; fromShuffle: boolean } | null {
        if (this._repeatMode === "single") {
            return null;
        }
        const pendingIndex = this.pendingNextIndex();
        if (pendingIndex >= 0) {
            return { musicItem: this._playList[pendingIndex], fromShuffle: false };
        }
        const len = this._playList.length;
        if (!len) {
            return null;
        }
        const curIndex = this.getMusicIndexInPlayList(this._currentMusic);
        if (curIndex === len - 1 && this._repeatMode === "off" && len > 1) {
            return null;
        }
        let nextIndex: number;
        if (this._repeatMode === "queue") {
            nextIndex = this.nextShuffleIndex();
        } else {
            nextIndex = curIndex < 0 ? 0 : (curIndex + 1) % len;
        }
        const musicItem = this._playList[nextIndex];
        if (!musicItem || this.isCurrentMusic(musicItem)) {
            // 下一首就是当前这首（单曲队列循环到自己）：重新起播即可，不值得备第二份音源
            return null;
        }
        return { musicItem, fromShuffle: this._repeatMode === "queue" };
    }

    /**
     * 发起预载：解析音源 → 挂到影子 <audio> 上预缓冲（paused）。
     * 全程在后台，失败静默吞掉——到点交接时发现没备好，照旧走完整加载路径。
     */
    private startPreload(musicItem: IMusic.IMusicItem, fromShuffle: boolean) {
        const task: IPreloadTask = {
            musicItem,
            queueVersion: this._queueVersion,
            fromShuffle,
            qualityRequest: getQuality(),
            done: Promise.resolve(),
            audio: null,
            resolved: null,
        };
        this.preload = task;
        console.log(`[trackPlayer] 预载下一首：${musicItem.title ?? musicItem.id}`);
        task.done = (async () => {
            try {
                const resolved = await this.resolveMediaUrl(musicItem);
                if (this.preload !== task) {
                    // 已被取消 / 认领：结果作废，影子也不会挂上来
                    return;
                }
                if (!resolved) {
                    console.warn(
                        `[trackPlayer] 预载失败：${musicItem.title ?? musicItem.id} 没有解析出可播放的音源`,
                    );
                    return;
                }
                const shadow = new Audio();
                shadow.preload = "auto";
                shadow.volume = this.audio?.volume ?? getStoredVolume();
                shadow.playbackRate = this._rate;
                // 生产监听照挂：交接前事件被 target 过滤，交接后天然接手进度 / 状态
                this.attachAudioListeners(shadow);
                // 预载影子也先接进音效总线：到点直接交接，换歌瞬间音效不断
                registerMediaElement(shadow);
                // 预载阶段的加载失败在这里静默消化：置空结果，交接时回退到完整加载路径。
                // 自摘监听：retireAudioElement 里的 load() 会再引发 error，不能接成死循环。
                const onError = () => {
                    shadow.removeEventListener("error", onError);
                    if (this.preload !== task) {
                        return;
                    }
                    task.resolved = null;
                    task.audio = null;
                    this.retireAudioElement(shadow);
                };
                shadow.addEventListener("error", onError);
                shadow.src = resolved.src;
                task.resolved = resolved;
                task.audio = shadow;
            } catch (e) {
                console.warn("[trackPlayer] 预载下一首出错", e);
            }
        })();
    }

    /** 释放一个预载任务的影子元素（退场 + 结果置空） */
    private discardPreloadShadow(task: IPreloadTask) {
        const shadow = task.audio;
        task.audio = null;
        task.resolved = null;
        if (shadow) {
            this.retireAudioElement(shadow);
        }
    }

    /**
     * 作废预加载：影子退场，在途解析的结果作废（任务自身的身份检查会让它静默收场）。
     * 所有「接下来要播的歌变了」的场景——换歌、改音质、清队列——都该调它。
     */
    private cancelPreload() {
        const task = this.preload;
        if (!task) {
            return;
        }
        this.preload = null;
        this.discardPreloadShadow(task);
    }

    /**
     * play() 入口处认领预载：
     *  - 目标正是预载的那首（且默认音质没变过）：等解析收尾，接过影子做无缝交接；
     *  - 目标对不上 / 音质改过：作废预载，返回 null 走完整加载路径。
     *
     * @returns "failed" 表示预载阶段已把全部音质档试完仍一无所获——现场重解析只会
     *   原样再失败一轮，调用方直接按「无音源」收场，别再静音干等一整轮。
     */
    private async takePreloadFor(
        target: IMusic.IMusicItem,
        playId: string,
    ): Promise<"failed" | { resolved: IResolvedMediaSource; audio: HTMLAudioElement } | null> {
        const task = this.preload;
        if (
            !task ||
            playListKey(task.musicItem) !== playListKey(target) ||
            task.qualityRequest !== getQuality()
        ) {
            this.cancelPreload();
            return null;
        }
        // 认领：从预载状态里摘出来，影子的去留从此由本次 play() 负责
        this.preload = null;
        await task.done;
        if (this.pendingPlayId !== playId) {
            // 等解析收尾的空档里被新的播放请求 / 暂停取消取代
            this.discardPreloadShadow(task);
            return null;
        }
        if (!task.resolved || !task.audio) {
            return "failed";
        }
        return { resolved: task.resolved, audio: task.audio };
    }

    /**
     * skipToNext 采纳预载时定下的下一首（仅随机模式）：预载备好的歌就是这次要播的歌，
     * 到点再沿顺序算一次反而可能错过它。队列版本对不上（窗口期内动过队列）就作废。
     */
    private takePlannedShuffleNext(): IMusic.IMusicItem | null {
        const task = this.preload;
        if (
            task?.fromShuffle &&
            this._repeatMode === "queue" &&
            task.queueVersion === this._queueVersion
        ) {
            return task.musicItem;
        }
        return null;
    }

    /** 还能往下降的下一档音质；已在底档 / 本地文件 / 条目自带直链（无档位概念）返回 null */
    private lowerQualityForRetry(musicItem: IMusic.IMusicItem): IMusic.IQualityKey | null {
        if (musicItem.localPath) {
            // 本地文件没有音质概念，播不动是文件本身的问题，降级救不了
            return null;
        }
        const used = this.resolvedQuality;
        if (!used) {
            return null;
        }
        const idx = QUALITY_LADDER.indexOf(used);
        return idx > 0 ? QUALITY_LADDER[idx - 1] : null;
    }

    /**
     * 播放失败：先在本曲内按音质降级自救（还剩更低档就换档接着当前进度重试），
     * 救不了再自动往后跳一首。
     * @param options.allowQualityRetry 传 false 表示降级救不了（解析阶段全档位
     *   都没拿到链接），直接进入跳歌逻辑，避免把同一轮失败原样再跑一遍。
     */
    private async handlePlayFailure(
        musicItem: IMusic.IMusicItem,
        rawReason: string,
        options?: { allowQualityRetry?: boolean },
    ) {
        const reason = rawReason || "未知原因";
        // 在途的音质切换跟着作废：旧音源已经出问题，别再把按新音质备好的影子
        // 交接上来顶替一个已停掉的播放器（位置也会对不上）
        this.cancelQualitySwap();
        this.isLoading = false;
        // 摘掉旧音源前先记下播到哪儿：降级重试要接着这个位置继续，别从头再来
        const retryPosition = this.audio?.currentTime || 0;
        this.detachAudio();

        const lowerQuality =
            options?.allowQualityRetry === false ? null : this.lowerQualityForRetry(musicItem);
        if (lowerQuality && this.qualityRetryCount < MAX_QUALITY_RETRY) {
            this.qualityRetryCount += 1;
            console.warn(
                `[trackPlayer] 播放失败：${musicItem.title}（${reason}），降级为 ${lowerQuality} 重试（第 ${this.qualityRetryCount} 次）`,
            );
            this.pendingStartPosition = retryPosition;
            this.emit(TrackPlayerEvents.PlayFailed, {
                musicItem,
                reason,
                willSkip: false,
                downgradedTo: lowerQuality,
            } as IPlayFailurePayload);
            this.qualityRetrying = true;
            try {
                await this.play(musicItem, true, this.isInPlayList(musicItem), lowerQuality);
            } finally {
                this.qualityRetrying = false;
            }
            return;
        }

        const willSkip = this.autoSkipCount < MAX_AUTO_SKIP && this._playList.length > 1;
        console.warn(
            `[trackPlayer] 播放失败：${musicItem.title}（${reason}）${
                willSkip ? `，自动尝试下一首（第 ${this.autoSkipCount + 1} 次）` : "，停止播放"
            }`,
        );
        this.emit(TrackPlayerEvents.PlayFailed, {
            musicItem,
            reason,
            willSkip,
        } as IPlayFailurePayload);

        if (!willSkip) {
            // 播放就此停下：预载的"下一首"跟着作废，别让影子连着音源白白挂着
            this.cancelPreload();
            setAtom(musicStateAtom, this._currentMusic ? "paused" : "stopped");
            return;
        }
        this.autoSkipCount += 1;
        this.autoSkipping = true;
        try {
            await this.skipToNext();
        } finally {
            this.autoSkipping = false;
        }
    }

    private onEnded = async (e: Event) => {
        // 旧元素在无缝换源交接前后播到头的事件不作数：交接已完成时由影子元素接管续播
        if (!this.audio || e.target !== this.audio) {
            return;
        }
        if (!this._currentMusic) {
            return;
        }
        // 「下一首播放」压着的歌还欠着：那才是这首之后该播的，单曲循环和「播到末尾就停」
        // 两条都不许拦它（skipToNext 内部同样先看待播，这里只是绕开下面的模式分支）。
        if (this.pendingNextIndex() >= 0) {
            await this.skipToNext();
            return;
        }
        // 自然播完：这里不用管进度记录。它只在退出前写一次，那时读到的是
        //「当前歌曲 + 当前位置」——播完又没跳下一首时位置就在结尾，重启会当成「从头播」；
        // 跳了下一首则记录的是下一首。刻意不做「播完就清记录」这类动作。
        if (this._repeatMode === "single") {
            const audio = this.audio;
            if (!audio) {
                return;
            }
            if (!audio.src) {
                // 单曲循环但音源已失效（失败后 src 被清掉）：重新走一次解析
                await this.play(this._currentMusic, true);
                return;
            }
            audio.currentTime = 0;
            setPlaybackActive(true);
            audio.play().catch((e) => {
                console.warn("[trackPlayer] repeat-single failed", e?.name ?? e);
                if (audio.paused) {
                    setPlaybackActive(false);
                }
            });
            return;
        }
        // 队列空了、只剩这一首"孤儿"还在听（清空过播放列表）：播完就到头了，
        // 别再往下跳（skipToNext 无处可跳，只会把状态停在 paused 让人以为卡住了）。
        if (this._playList.length === 0) {
            this.cancelPreload();
            this.emit(TrackPlayerEvents.PlayEnd);
            setAtom(musicStateAtom, "stopped");
            return;
        }
        // 列表末尾
        const index = this.getMusicIndexInPlayList(this._currentMusic);
        if (
            index === this._playList.length - 1 &&
            this._repeatMode === "off" &&
            this._playList.length > 1
        ) {
            // 列表循环模式下回到第一首; off 模式播放完结束
            this.cancelPreload();
            this.emit(TrackPlayerEvents.PlayEnd);
            setAtom(musicStateAtom, "stopped");
            return;
        }
        await this.skipToNext();
    };

    /** ---------- 播放列表管理 ---------- */
    get playList() {
        return this._playList;
    }
    get currentMusic() {
        return this._currentMusic;
    }
    get repeatMode() {
        return this._repeatMode;
    }

    private persistPlayList() {
        // 播放列表整体写进 localStorage，每次增删都会重写一遍。
        // 若其中有条目带着音源塞进来的大体积 base64 封面（见过 13 MB 的 PNG），
        // 这行就会反复往 leveldb 里灌几十 MB，日志文件被撑大、GC 压力陡增。
        // 落盘前把这类内联封面丢掉：内存里的列表不受影响，界面照常显示。
        const slim = (item: IMusic.IMusicItem): IMusic.IMusicItem =>
            typeof item.artwork === "string" && item.artwork.length > MAX_PERSISTED_ARTWORK
                ? { ...item, artwork: "" }
                : item;
        localStorage.setItem(
            "playList",
            JSON.stringify(this._playList.slice(0, 500).map(slim)),
        );
        // 队列的来历跟着队列一起存：重启后在这份列表里点歌，不该再来一次整队替换和提示
        if (this._currentListId) {
            localStorage.setItem("currentListId", this._currentListId);
        } else {
            localStorage.removeItem("currentListId");
        }
        if (this._currentMusic) {
            localStorage.setItem("currentMusic", JSON.stringify(slim(this._currentMusic)));
        } else {
            localStorage.removeItem("currentMusic");
        }
        // 顺手给主进程的会话文件也留一份队列（localStorage 那份才是首帧来源，这份是兜底）
        saveSessionPlayList(this._playList);
    }

    getMusicIndexInPlayList(musicItem?: IMusic.IMusicItem | null) {
        if (!musicItem) {
            return -1;
        }
        return this._playList.findIndex(
            (it) => it.id === musicItem.id && it.platform === musicItem.platform,
        );
    }

    /**
     * 本地音乐补全封面后同步播放队列：同一 localPath 的条目原位换 artwork，
     * 正在播的当前曲一起换并重新持久化——界面立刻换图，重启后也是新封面。
     */
    updateLocalMusicArtwork(localPath: string, artwork: string) {
        if (!localPath || !artwork) {
            return;
        }
        let changed = false;
        const patched = this._playList.map((it) => {
            if (it.localPath === localPath && it.artwork !== artwork) {
                changed = true;
                return { ...it, artwork };
            }
            return it;
        });
        if (
            this._currentMusic?.localPath === localPath &&
            this._currentMusic.artwork !== artwork
        ) {
            changed = true;
            this._currentMusic = { ...this._currentMusic, artwork };
        }
        if (!changed) {
            return;
        }
        this._playList = patched;
        setAtom(currentMusicAtom, this._currentMusic);
        setAtom(playListAtom, this._playList);
        this.persistPlayList();
    }


    isInPlayList(musicItem?: IMusic.IMusicItem | null) {
        return this.getMusicIndexInPlayList(musicItem) >= 0;
    }

    isPlayListEmpty() {
        return this._playList.length === 0;
    }

    /** 有歌进了队列：只用来通知播放条弹提示，不参与任何播放逻辑 */
    private notifyPlayListAdded() {
        setAtom(playListAddedAtom, store.get(playListAddedAtom) + 1);
    }

    /**
     * 追加到播放队列。**已经在队列里的歌不会再塞一份**（按 platform+id 认），
     * 同一批里重复的也只留第一份——否则播放列表面板里会出现两行同名歌、两行都标着正在播放。
     *
     * @returns 真正进队列的条数（调用方据此给准确反馈，别说「已添加 3 首」结果只进了 1 首）
     */
    addAll(
        musicItems: IMusic.IMusicItem[],
        beforeIndex?: number,
        shouldShuffle?: boolean,
    ): number {
        const inQueue = new Set(this._playList.map(playListKey));
        const valid = toQueueableList(musicItems).filter(
            (it) => !inQueue.has(playListKey(it)),
        );
        const list = [...this._playList];
        const insertAt = beforeIndex === undefined ? list.length : beforeIndex;
        if (shouldShuffle) {
            shuffleInPlace(valid);
        }
        list.splice(insertAt, 0, ...valid);
        this._playList = list;
        this._queueVersion += 1;
        setAtom(playListAtom, this._playList);
        if (valid.length) {
            this.notifyPlayListAdded();
        }
        this.persistPlayList();
        return valid.length;
    }

    add(musicItem: IMusic.IMusicItem | IMusic.IMusicItem[], beforeIndex?: number) {
        const items = Array.isArray(musicItem) ? musicItem : [musicItem];
        return this.addAll(items, beforeIndex);
    }

    /**
     * 插到当前这首之后，并且**登记为待播**：不管当前是随机播放还是单曲循环，
     * 这一首（多首则按登记顺序）都必须在当前这首之后播出来，详见 `_pendingNext`。
     * 已经在队列里的歌是**挪过来**而不是再塞一份：
     * 「下一首播放」点了之后没反应，比多出一行重复更糟。
     */
    addNext(musicItem: IMusic.IMusicItem | IMusic.IMusicItem[]) {
        const items = Array.isArray(musicItem) ? musicItem : [musicItem];
        const keys = new Set(items.filter(isQueueable).map(playListKey));
        if (keys.size) {
            this._playList = this._playList.filter((it) => !keys.has(playListKey(it)));
        }
        const currentIndex = this.getMusicIndexInPlayList(this._currentMusic);
        const added = this.addAll(items, currentIndex + 1);
        this.declarePendingNext(items);
        return added;
    }

    /**
     * 登记待播。正在播的这首不登记：它已经在播了，没有「下一首」可插，
     * 登记了反而会在播完时把自己重新解析播一遍（尤其单曲循环下）。
     */
    private declarePendingNext(musicItems: IMusic.IMusicItem[]) {
        for (const musicItem of musicItems) {
            const key = playListKey(musicItem);
            if (
                !isQueueable(musicItem) ||
                this.isCurrentMusic(musicItem) ||
                this._pendingNext.includes(key)
            ) {
                continue;
            }
            this._pendingNext.push(key);
        }
    }

    /** 这首歌播出去了：待播登记兑现，往后交回播放模式 */
    private consumePendingNext(musicItem: IMusic.IMusicItem) {
        const key = playListKey(musicItem);
        const at = this._pendingNext.indexOf(key);
        if (at >= 0) {
            this._pendingNext.splice(at, 1);
        }
    }

    /**
     * 该播哪首待播的歌：按登记顺序找第一个仍在队列里的。
     * @returns 队列下标；没有待播的歌返回 -1
     */
    private pendingNextIndex() {
        for (const key of this._pendingNext) {
            const index = this._playList.findIndex((it) => playListKey(it) === key);
            if (index >= 0) {
                return index;
            }
        }
        return -1;
    }

    async remove(musicItem: IMusic.IMusicItem) {
        const index = this.getMusicIndexInPlayList(musicItem);
        if (index < 0) {
            return;
        }
        const removingCurrent = this.isCurrentMusic(musicItem);
        const list = [...this._playList];
        list.splice(index, 1);
        this._playList = list;
        this._queueVersion += 1;
        setAtom(playListAtom, this._playList);
        this.persistPlayList();
        // 待播登记一起作废：歌都不在队列里了，没有「下一首播它」可言
        this.consumePendingNext(musicItem);
        // 历史原样留着：删的是队列里的成员，不是「刚才听过它」这件事。
        // 一起删掉的话，上一首会退到队列下标上，从被删那首的位置跳去别处。
        if (removingCurrent) {
            if (list.length === 0) {
                // 移除的就是正在播这首：没有"下一首"可跳，只能整个停下
                await this.clearPlayListAndStop();
            } else {
                await this.play(list[Math.min(index, list.length - 1)], true);
            }
        }
    }

    isCurrentMusic(musicItem?: IMusic.IMusicItem | null) {
        if (!musicItem || !this._currentMusic) {
            return false;
        }
        return (
            musicItem.id === this._currentMusic.id &&
            musicItem.platform === this._currentMusic.platform
        );
    }

    /**
     * 队列内拖拽排序：把 from 位置的歌挪到 to 位置。
     * 只改顺序：当前歌曲跟着条目走、待播登记按 platform+id 认歌与位置无关、历史不动。
     */
    reorderInQueue(from: number, to: number) {
        if (
            from === to ||
            from < 0 ||
            to < 0 ||
            from >= this._playList.length ||
            to >= this._playList.length
        ) {
            return;
        }
        const list = [...this._playList];
        const [moved] = list.splice(from, 1);
        list.splice(to, 0, moved);
        this._playList = list;
        this._queueVersion += 1;
        setAtom(playListAtom, this._playList);
        this.persistPlayList();
    }

    /**
     * 歌单内音源替换后同步播放队列：同一首歌（platform+id）原位换成新条目。
     *
     * - 正在播放 / 解析中的那首不动：音频还挂在旧源上，换引用只会让界面与声音对不上；
     *   等它播完或用户重新整队播放时自然用上歌单里的新条目。
     * - 暂停 / 停止中的当前曲连同 `_currentMusic` 一起换，并摘掉已解析的旧音源，
     *   下次按播放会重新解析新条目（而不是接着播旧的那条失效链接）。
     * - 「下一首播放」的待播登记跟着换 key：登记的是这首歌，源换了登记也得跟上。
     */
    replaceMusicInQueue(
        replacements: { from: IMusic.IMusicItem; to: IMusic.IMusicItem }[],
    ) {
        if (!replacements.length || !this._playList.length) {
            return;
        }
        const map = new Map(
            replacements
                .filter((r) => playListKey(r.from) !== playListKey(r.to))
                .map((r) => [playListKey(r.from), r.to] as const),
        );
        if (!map.size) {
            return;
        }
        const currentKey = this._currentMusic ? playListKey(this._currentMusic) : "";
        const state = store.get(musicStateAtom);
        const currentBusy = currentKey !== "" && (state === "playing" || state === "loading");
        let changed = false;
        const list = this._playList.map((it) => {
            const to = map.get(playListKey(it));
            if (!to || (playListKey(it) === currentKey && currentBusy)) {
                return it;
            }
            changed = true;
            return to;
        });
        if (!changed) {
            return;
        }
        this._playList = list;
        this._queueVersion += 1;
        if (this._currentMusic && map.has(currentKey) && !currentBusy) {
            const to = map.get(currentKey)!;
            this._currentMusic = to;
            setAtom(currentMusicAtom, to);
            // 摘掉已解析的旧音源：否则 togglePlay 看到 src 还在会直接 resume 旧链接
            this.detachAudio();
            // 历史末尾就是当前这首，引用一起换，按「上一首」时的判断才对得上
            const last = this._history[this._history.length - 1];
            if (last && playListKey(last) === currentKey) {
                this._history[this._history.length - 1] = to;
            }
        }
        if (this._pendingNext.length) {
            this._pendingNext = Array.from(
                new Set(
                    this._pendingNext.map((k) =>
                        map.has(k) ? playListKey(map.get(k)!) : k,
                    ),
                ),
            );
        }
        setAtom(playListAtom, this._playList);
        this.persistPlayList();
    }

    /**
     * 清空播放队列，**正在播的这首继续播**。
     *
     * 队列空了以后 `_currentMusic` 是个不在队列里的"孤儿"，几处下游都靠
     * `getMusicIndexInPlayList` 返回 -1 来兜底：`addNext` 插到队首、`getNextIndex`
     * 从第一首开始、`play` 新歌时会自动重新入列。
     * 在途的音源解析不能作废（`pendingPlayId`）——那正是当前这首歌；
     * 进度记忆同样留着，它还要继续播，退出时该记住听到哪儿。
     */
    clearPlayList() {
        this._playList = [];
        this._queueVersion += 1;
        this.resetShuffleOrder();
        setAtom(playListAtom, []);
        // 待播登记跟着队列一起作废（否则当前这首播完还会去找那首已经不在的歌）
        this._pendingNext = [];
        this.persistPlayList();
        // 历史留着：清掉的是队列，不是「听过」。当前这首还在播，它前面那几首
        // 照样是「刚才播过的」，按上一首要能回去（回去时不塞回空队列，见 skipToPrevious）。
    }

    /** 清空队列并且彻底停下：连当前这首歌也不要了（移除最后一首、删除正在播放的本地文件） */
    async clearPlayListAndStop() {
        this._currentMusic = null;
        // 任何在途的加载都要作废，否则停下后它还会把解析结果挂上来
        this.pendingPlayId = "";
        this.isLoading = false;
        // 在途的音质切换一样作废：歌都不要了，影子交接上来只会凭空出声
        this.cancelQualitySwap();
        // 预载的下一首也是：队列都清了，没有"接下来"可言
        this.cancelPreload();
        this.autoSkipCount = 0;
        setAtom(currentMusicAtom, null);
        setAtom(musicStateAtom, "stopped");
        setAtom(progressAtom, { position: 0, duration: 0 });
        setAtom(playingQualityAtom, null);
        this.detachAudio();
        this.clearPlayList();
        // 停下 + 队列清空 = 这一段收听整个作废，历史再留着就只有一个不在任何队列里的幽灵
        this._history = [];
        // 歌都不要了：进度记忆和会话文件一起作废，别留一段没落盘的进度
        clearAllProgress();
    }

    /** ---------- 播放控制 ---------- */

    /**
     * 解析可播放的 mfs 音源。音质按 resolveQualityLadder 从请求档逐级下降尝试，
     * 直到某档给出可用直链。
     *
     * @param qualityOverride 强制从这一档开始降（音质降级重试用），不做可用音质对齐
     * @param excludeUrl 上一轮刚播失败过的直链：插件对各档返回同一条链时直接跳过该档
     */
    private async resolveMediaUrl(
        musicItem: IMusic.IMusicItem,
        qualityOverride?: IMusic.IQualityKey,
        excludeUrl?: string,
    ): Promise<IResolvedMediaSource | null> {
        if (musicItem.localPath) {
            return { src: buildLocalMediaUrl(musicItem.localPath), quality: null };
        }
        const plugin = await getPluginByMedia(musicItem);
        if (plugin?.supportedMethods.includes("getMediaSource")) {
            // 条目自带可用音质声明（qualities）时先对齐请求档：默认音质不在支持列表里
            // 就降到最接近的支持档，避免发出一个注定拿不到音源的请求。
            // 降级重试传进来的 override 不做对齐——它本来就是要往更低档试。
            const requested =
                qualityOverride ??
                pickSupportedQuality(getQuality(), musicItem.qualities) ??
                getQuality();
            for (const quality of resolveQualityLadder(requested)) {
                try {
                    // 等待期间旧歌已经被停掉（静音中），所以这里给单次调用加个更紧的超时，
                    // 免得一个卡死的音源让播放器一直静音干等
                    const source = (await Promise.race([
                        pluginCall(
                            plugin.hash,
                            "getMediaSource",
                            musicItem,
                            quality,
                        ) as Promise<IPlugin.IMediaSourceResult | null>,
                        new Promise<never>((_, reject) =>
                            setTimeout(
                                () => reject(new Error("音源响应超时")),
                                MEDIA_SOURCE_TIMEOUT,
                            ),
                        ),
                    ])) as IPlugin.IMediaSourceResult | null;
                    if (source?.url) {
                        if (source.url === excludeUrl) {
                            // 这条直链刚播失败过（换档但插件给的还是同一条链），换下一档
                            console.warn(
                                `[trackPlayer] ${quality} 返回的直链与刚失败的相同，跳过`,
                            );
                            continue;
                        }
                        return {
                            src: buildRemoteMediaUrl({
                                url: source.url,
                                headers: source.headers,
                                userAgent: source.userAgent,
                                // 缓存键用歌曲身份而非直链：直链可能带时效参数，下次就换了
                                cacheKey: {
                                    platform: musicItem.platform,
                                    id: musicItem.id,
                                    quality,
                                },
                            }),
                            source,
                            quality,
                        };
                    }
                    console.warn(`[trackPlayer] getMediaSource empty for ${quality}`);
                } catch (e: any) {
                    console.warn(
                        `[trackPlayer] getMediaSource failed (${quality}):`,
                        e?.message ?? e,
                    );
                }
            }
        }
        if (musicItem.url) {
            // 条目自带的直链刚播失败过就别再原样试一遍
            if (musicItem.url === excludeUrl) {
                return null;
            }
            return {
                src: buildRemoteMediaUrl({
                    url: musicItem.url,
                    cacheKey: {
                        platform: musicItem.platform,
                        id: musicItem.id,
                        quality: "",
                    },
                }),
                // source 只是为了让调用方记下这条直链用于失败排除，不是插件返回的音源
                source: { url: musicItem.url },
                quality: null,
            };
        }
        return null;
    }

    private async updateMediaSession(musicItem: IMusic.IMusicItem) {
        // macOS 控制中心 / 触控栏；Windows 上 Electron 33 会把它桥接成 SMTC（系统媒体浮窗 + 媒体键）。
        // 桥接的前提是「设了 metadata」+ action handler 齐全，下面一并补齐 playbackState。
        if ("mediaSession" in navigator) {
            let artwork: string | undefined = musicItem.artwork;
            // 本地音乐的封面在列表里是 mfs://cover 短链，系统媒体面板取不到，
            // 这里只针对「正在播放的这一首」单独取一次 base64，不影响列表体积
            if (musicItem.localPath && artwork?.startsWith("mfs://cover/")) {
                try {
                    const cover = await ipcInvoke<string | null>(
                        "localMusic:readCover",
                        musicItem.localPath,
                    );
                    if (cover) {
                        artwork = cover;
                    }
                } catch {
                    // 取不到就用短链兜底
                }
            }
            // 超长的 data: URL 交给 MediaMetadata 只会被 Chromium 拒绝
            // （还在控制台打一条几 MB 的错误），不如直接不带封面
            if (artwork && artwork.length > MAX_PERSISTED_ARTWORK) {
                artwork = undefined;
            }
            navigator.mediaSession.metadata = new MediaMetadata({
                title: musicItem.title,
                artist: musicItem.artist,
                album: musicItem.album,
                artwork: artwork ? [{ src: artwork, sizes: "512x512" }] : [],
            });
            navigator.mediaSession.setActionHandler("play", () => this.resume());
            navigator.mediaSession.setActionHandler("pause", () => this.pause());
            navigator.mediaSession.setActionHandler("previoustrack", () =>
                this.skipToPrevious(),
            );
            navigator.mediaSession.setActionHandler("nexttrack", () => this.skipToNext());
            // 系统面板拖进度条（Windows SMTC 的 seek）：没注册 seekto 时进度条整条消失
            navigator.mediaSession.setActionHandler("seekto" as MediaSessionAction, (d: MediaSessionActionDetails) => {
                if (typeof d.seekTime === "number") {
                    this.seekTo(d.seekTime);
                }
            });
            navigator.mediaSession.setActionHandler("seekbackward" as MediaSessionAction, (d: MediaSessionActionDetails) => {
                const cur = this.audio?.currentTime ?? 0;
                this.seekTo(Math.max(0, cur - (d.seekOffset ?? 10)));
            });
            navigator.mediaSession.setActionHandler("seekforward" as MediaSessionAction, (d: MediaSessionActionDetails) => {
                const cur = this.audio?.currentTime ?? 0;
                const dur = this.audio?.duration ?? 0;
                this.seekTo(Math.min(dur || cur + 10, cur + (d.seekOffset ?? 10)));
            });
            // 系统面板里的进度条（SMTC/控制中心）与 seek：没有 seekto 时进度条会整个消失
            if ("setPositionState" in navigator.mediaSession) {
                this.syncMediaPositionState();
            }
            this.syncMediaPlaybackState();
        }
    }

    /** 播放状态同步给系统（SMTC 按钮的 播放/暂停 形态与可用性由它决定） */
    private syncMediaPlaybackState() {
        if (!("mediaSession" in navigator)) {
            return;
        }
        const state = store.get(musicStateAtom);
        try {
            navigator.mediaSession.playbackState =
                state === "playing" ? "playing" : state === "paused" ? "paused" : "none";
        } catch {
            // 个别 Chromium 版本 setter 会抛，忽略
        }
    }

    /** 进度同步给系统：SMTC 的进度条/剩余时间靠它（低频调用即可，秒级足够） */
    private syncMediaPositionState() {
        const audio = this.audio;
        if (!audio?.src || !isFinite(audio.duration) || audio.duration <= 0) {
            return;
        }
        try {
            navigator.mediaSession.setPositionState({
                duration: audio.duration,
                position: audio.currentTime || 0,
                playbackRate: audio.playbackRate || 1,
            });
        } catch {
            // 时间轴还没就绪（duration=0/NaN）等场景忽略
        }
    }

    /**
     * @param addToPlayList 不在队列里的歌要不要顺手插进队列（默认插）。
     *   上一首回到一首已被移出队列的歌时传 false：歌照常放出来，但别复活在队列末尾。
     * @param qualityOverride 本次解析强制使用的音质档（音质降级重试用）。
     *   不传时按「默认音质（对齐条目声明的可用音质）」解析。
     */
    async play(
        musicItem?: IMusic.IMusicItem | null,
        forcePlay?: boolean,
        addToPlayList = true,
        qualityOverride?: IMusic.IQualityKey,
    ) {
        if (!musicItem && !this._currentMusic) {
            return;
        }
        // 任何新的播放请求都取代在途的无缝音质切换：影子先撤，别让它事后把旧歌顶回来
        this.cancelQualitySwap();
        const target = musicItem ?? this._currentMusic!;
        // playId 带自增序号：同一毫秒内的连续调用也能区分
        const playId = `${target.platform}-${target.id}-${Date.now()}-${++this.playSeq}`;
        this.pendingPlayId = playId;

        const isNew = !this.isCurrentMusic(target);
        // 「下一首播放」是插播：播完还要回到原来的顺序，不能把随机游标挪到插播这首上，
        // 否则随机顺序里它前面的歌会被平白跳过（落在已播段还会倒退重播）
        const fromPendingNext = this._pendingNext.includes(playListKey(target));
        const willLoad = isNew || !!forcePlay;
        /**
         * 起播位置 = 启动时还原出来的那个位置（其余情况都是 0）。
         * 那条记录只在退出前写过一次，所以「重启后按播放接着听」走的正是这里；
         * 用掉即作废（见下面 applyStartPosition），之后暂停再播不会重复跳回去。
         */
        const resumePosition = this.isCurrentMusic(target) ? this.pendingStartPosition : 0;

        if (!this.autoSkipping && !this.qualityRetrying) {
            // 用户主动发起的播放：把"连续失败"与"降级重试"的计数清零
            this.autoSkipCount = 0;
            this.qualityRetryCount = 0;
        }

        if (isNew) {
            this.stallNudges = 0;
            // 换新歌了，上一首残留的起播位置作废：降级重试失败后跳歌时，
            // 别把旧歌的位置带到新歌头上（restoreSession 的续播位置属于同一首，不受影响）
            this.pendingStartPosition = 0;
            if (addToPlayList && !this.isInPlayList(target)) {
                this.add(target);
            }
            this._currentMusic = target;
            // 随机模式：把这一轮的游标挪到落点。手点队列中间的某首、按上一首从历史回去，
            // 之后都从落点往后走，而不是接着旧游标（那样会平白跳过落点前的歌）。
            // 插播的「下一首播放」除外：它不占随机顺序里的名次。
            if (!fromPendingNext) {
                this.markShufflePlayed(target);
            }
            // 播到了就是兑现了：直接点队列里那首、待播自动播到、甚至从历史里回去，
            // 都算「下一首播放」已经生效过，之后交回播放模式（单曲循环下循环的就是它）
            this.consumePendingNext(target);
            this.pushHistory(target);
            setAtom(currentMusicAtom, target);
            this.emit(TrackPlayerEvents.CurrentMusicChanged, target);
            setMusicHistory(target);
            this.persistPlayList();
            // 进度条先摆到续播位置，别先显示 00:00 再跳回去
            setAtom(progressAtom, { position: resumePosition, duration: target.duration ?? 0 });
        }

        if (willLoad) {
            // 关键：解析音源可能耗时很久，这一步就把上一首停掉。
            // 否则「点下一首 → 旧歌继续响到新歌就绪」，或者解析失败后旧歌永远响下去。
            this.beginLoading();
        }

        // 预载复用：目标正是预载的那首（默认音质也没改过）就不重新解析，
        // 直接接过预缓冲好的影子元素无缝交接；对不上就顺手把预载作废。
        // 音质降级重试（qualityOverride）不许复用——备好的是默认音质的音源。
        const preloaded =
            willLoad && !qualityOverride ? await this.takePreloadFor(target, playId) : null;
        if (this.pendingPlayId !== playId) {
            // 等预载收尾的空档里被新的播放请求 / 暂停取消取代
            return;
        }

        try {
            if (preloaded === "failed") {
                // 预载阶段已把全部音质档试完仍一无所获，现场重解析只会原样再失败一轮
                await this.handlePlayFailure(target, "音源没有返回可播放的链接", {
                    allowQualityRetry: false,
                });
                return;
            }
            const resolved =
                preloaded?.resolved ??
                (await this.resolveMediaUrl(
                    target,
                    qualityOverride,
                    // 降级重试时排除刚失败的那条直链：不少音源各档返回同一条链，
                    // 换档不换链就别再试它（正常播放不排除，给瞬时网络问题留重来的机会）
                    qualityOverride ? (this.resolvedSourceUrl ?? undefined) : undefined,
                ));
            if (this.pendingPlayId !== playId) {
                // 已经被后面的播放请求取代（连点下一首、快速点列表），丢弃这次结果
                return;
            }
            if (!resolved) {
                // 全档位都没解析出链接：resolveMediaUrl 内部已逐档降到底，
                // 再重试只会原样再失败一轮，直接按失败处理
                await this.handlePlayFailure(target, "音源没有返回可播放的链接", {
                    allowQualityRetry: false,
                });
                return;
            }
            // 记下实际用的音质档与直链：之后播放失败时按档降级重试、并排除同一条坏链
            this.resolvedQuality = resolved.quality;
            this.resolvedSourceUrl = resolved.source?.url ?? null;
            // 播放栏徽标同步为实际命中的档位（可能比请求的低，也可能没有档位概念）
            setAtom(playingQualityAtom, resolved.quality);
            const audio = preloaded ? preloaded.audio : this.audio;
            if (!audio) {
                return;
            }
            if (preloaded) {
                // ===== 无缝交接 =====
                // 影子在预载阶段就已挂上音源、完成首段缓冲，这里只换引用不重新加载：
                // 旧元素退场、影子接着出声，中间不再有解析与缓冲的静默期。
                const old = this.audio;
                this.clearPendingSeek();
                this.audio = audio;
                audio.playbackRate = this._rate;
                audio.volume = old?.volume ?? getStoredVolume();
                if (old && old !== audio) {
                    this.retireAudioElement(old);
                }
            } else {
                audio.src = resolved.src;
                audio.playbackRate = this._rate;
            }
            // 紧接着 src 赋值就摆进度：此时还处于 HAVE_NOTHING，浏览器会把它当成
            // 「默认起播位置」，元数据一到就按这个偏移取流（见 applyStartPosition）
            this.applyStartPosition(audio, resumePosition);
            // 起播位置已经摆进 audio：再用一次就是「暂停后重新解析」时又跳回那个位置
            this.pendingStartPosition = 0;
            await this.updateMediaSession(target);
            if (this.pendingPlayId !== playId) {
                return;
            }
            this.isLoading = false;
            setPlaybackActive(true);
            await audio.play();
            if (this.pendingPlayId === playId) {
                setAtom(musicStateAtom, "playing");
            }
        } catch (e: any) {
            if (this.pendingPlayId !== playId) {
                // 失败来自一次已被取代的请求，不该弹提示、也不该自动跳歌
                return;
            }
            if (this.audio?.paused !== false) {
                setPlaybackActive(false);
            }
            // 能走到这说明解析已拿到过链接、是播放环节出的问题：允许按档降级自救
            await this.handlePlayFailure(target, describePlayError(e));
        }
    }

    private resume() {
        const audio = this.audio;
        if (!audio) {
            return;
        }
        if (!audio.src) {
            // 失败后 / 恢复的会话没有音源：不能直接 play()，要走完整的解析流程
            if (this._currentMusic) {
                this.play(this._currentMusic, true);
            }
            return;
        }
        setPlaybackActive(true);
        audio.play().catch((e) => {
            console.warn("[trackPlayer] resume failed", e?.name ?? e);
            if (audio.paused) {
                setPlaybackActive(false);
            }
        });
    }

    async pause() {
        if (this.isLoading) {
            // 加载途中按暂停 = 取消这次加载，否则解析完成后它还会自己响起来
            this.cancelLoading();
            return;
        }
        this.audio?.pause();
        setAtom(musicStateAtom, "paused");
    }

    async togglePlay() {
        if (this.isLoading) {
            // 正在换歌/加载：再点一次即取消这次加载
            this.cancelLoading();
            return;
        }
        if (!this._currentMusic) {
            if (this._playList.length) {
                await this.play(this._playList[0]);
            }
            return;
        }
        // 恢复的播放状态可能还没有设置音源，需要完整走一遍解析流程
        if (this.audio && !this.audio.src) {
            await this.play(this._currentMusic, true);
            return;
        }
        if (this.audio?.paused) {
            this.resume();
        } else {
            this.pause();
        }
    }

    /** 整队换掉 / 清空队列：固有的随机顺序作废，下次按新队列重新洗一轮 */
    private resetShuffleOrder() {
        this._shuffleOrder = [];
        this._shuffleCursorKey = "";
        this._shuffleSyncedVersion = -1;
    }

    /**
     * 把随机顺序增量对齐到当前队列，不整轮重洗：
     * - 已删掉的歌从顺序里摘掉；
     * - 新进队列的歌随机插到「还没播到」的一段里——已播过的顺序保持不动，
     *   否则往队列里加一首歌就把这一轮的随机进度整个打乱了；
     * - 顺序还是空的（第一次随机、刚换过队列）就以当前这首为起点洗一轮；
     * - 当前这首不在队列里（清空过播放列表、播的是历史里已移出的歌）就整份队列重洗，
     *   游标置空，下一首从新一轮第一首开始。
     *
     * 浮标只认 playListKey：队列内拖拽排序不会改变已经定好的随机顺序。
     */
    private syncShuffleOrder() {
        if (this._shuffleSyncedVersion === this._queueVersion) {
            return;
        }
        const queueKeys = this._playList.map(playListKey);
        const inQueue = new Set(queueKeys);
        const curKey =
            this._currentMusic && inQueue.has(playListKey(this._currentMusic))
                ? playListKey(this._currentMusic)
                : "";

        if (!this._shuffleOrder.length) {
            // 新一轮从当前这首起头：它已经算「播过」，其余歌随机排到后面
            this._shuffleOrder = curKey
                ? [curKey, ...shuffleInPlace(queueKeys.filter((key) => key !== curKey))]
                : shuffleInPlace(queueKeys);
            this._shuffleCursorKey = curKey;
            this._shuffleSyncedVersion = this._queueVersion;
            return;
        }

        const kept = this._shuffleOrder.filter((key) => inQueue.has(key));
        const keptSet = new Set(kept);
        // 游标那首被移出队列 / 换了 key：游标失位，下一次从头接上
        if (this._shuffleCursorKey && !keptSet.has(this._shuffleCursorKey)) {
            this._shuffleCursorKey = "";
        }
        const additions = queueKeys.filter((key) => !keptSet.has(key));
        if (additions.length) {
            // 插在游标之后（还没播到的那一段）；游标为空就整轮撒开
            const at = this._shuffleCursorKey
                ? kept.indexOf(this._shuffleCursorKey)
                : -1;
            const head = at >= 0 ? kept.slice(0, at + 1) : [];
            const tail = at >= 0 ? kept.slice(at + 1) : kept;
            for (const key of shuffleInPlace(additions)) {
                tail.splice(Math.floor(Math.random() * (tail.length + 1)), 0, key);
            }
            this._shuffleOrder = [...head, ...tail];
        } else {
            this._shuffleOrder = kept;
        }
        this._shuffleSyncedVersion = this._queueVersion;
    }

    /**
     * 洗新一轮。第一首避开刚播完的这首：两轮交界处连着播同一首歌，
     * 比「随机」本身更扎眼。新一轮的顺序仍然包含它（这一轮里它还会播一次），
     * 只是不会紧挨着上一轮的结尾。
     */
    private startNewShuffleCycle(avoidKey: string) {
        const order = shuffleInPlace(this._playList.map(playListKey));
        if (order.length > 1 && order[0] === avoidKey) {
            const swapAt = 1 + Math.floor(Math.random() * (order.length - 1));
            [order[0], order[swapAt]] = [order[swapAt], order[0]];
        }
        this._shuffleOrder = order;
        this._shuffleCursorKey = "";
        this._shuffleSyncedVersion = this._queueVersion;
    }

    /**
     * 随机模式的下一个队列下标：顺着本轮顺序往后走，走到本轮末尾就洗新一轮。
     * 一轮里每首歌恰好播一次，所以不会出现旧算法那种连着撞同一首、
     * 或者一轮下来有些歌一次都没轮到的聚簇。
     */
    private nextShuffleIndex(): number {
        const len = this._playList.length;
        if (!len) {
            return -1;
        }
        if (len === 1) {
            return 0;
        }
        this.syncShuffleOrder();
        let nextKey: string | undefined;
        const cursor = this._shuffleCursorKey
            ? this._shuffleOrder.indexOf(this._shuffleCursorKey)
            : -1;
        if (cursor < 0) {
            // 当前不在这轮顺序里（队列外 / 新一轮刚起头）：从第一个待播开始
            nextKey = this._shuffleOrder[0];
        } else if (cursor + 1 < this._shuffleOrder.length) {
            nextKey = this._shuffleOrder[cursor + 1];
        } else {
            this.startNewShuffleCycle(
                this._currentMusic ? playListKey(this._currentMusic) : "",
            );
            nextKey = this._shuffleOrder[0];
        }
        if (!nextKey) {
            return -1;
        }
        return this._playList.findIndex((it) => playListKey(it) === nextKey);
    }

    /**
     * 随机模式的「上一首」兜底（正常情况走历史栈）：沿着本轮顺序往回退。
     * 退到本轮开头就停下，不回绕——「上一首」跳到队尾一首不相干的歌更奇怪。
     */
    private previousShuffleIndex(): number {
        this.syncShuffleOrder();
        const cursor = this._shuffleCursorKey
            ? this._shuffleOrder.indexOf(this._shuffleCursorKey)
            : -1;
        if (cursor <= 0) {
            return -1;
        }
        const key = this._shuffleOrder[cursor - 1];
        return this._playList.findIndex((it) => playListKey(it) === key);
    }

    /**
     * 记下这一轮走到哪了：队列里的歌一开播就把游标挪到它在顺序里的位置。
     * 用户手点队列中间的某首、按「上一首」从历史回去，都以落点为新起点，
     * 之后按「下一首」顺着它往后走；队列外的歌没有名次，游标置空。
     */
    private markShufflePlayed(musicItem: IMusic.IMusicItem) {
        if (this._repeatMode !== "queue") {
            return;
        }
        if (!this.isInPlayList(musicItem)) {
            // 队列外的歌（从历史回到一首已移出的歌）：不占这一轮的名次，
            // 这一轮作废，下一首从队列重新洗起
            this.resetShuffleOrder();
            return;
        }
        this.syncShuffleOrder();
        const key = playListKey(musicItem);
        if (this._shuffleOrder.includes(key)) {
            this._shuffleCursorKey = key;
        } else {
            // 顺序里没有它（理论上对账后不会发生）：重置，下一首按新一轮来
            this.resetShuffleOrder();
        }
    }

    private async getNextIndex(direction: 1 | -1): Promise<number> {
        const len = this._playList.length;
        if (!len) {
            return -1;
        }
        if (this._repeatMode === "queue") {
            if (len === 1) {
                return 0;
            }
            return direction === 1
                ? this.nextShuffleIndex()
                : this.previousShuffleIndex();
        }
        const curIndex = this.getMusicIndexInPlayList(this._currentMusic);
        if (curIndex < 0) {
            return 0;
        }
        return (curIndex + direction + len) % len;
    }

    async skipToNext() {
        // 有「下一首播放」压着就先播它，播放模式这一轮不作数（随机不挑下标、单曲循环也照走）。
        // 登记在它一开播时就兑现了（见 play 里的 consumePendingNext），之后交回播放模式。
        const pendingIndex = this.pendingNextIndex();
        if (pendingIndex >= 0) {
            await this.play(this._playList[pendingIndex], true);
            return;
        }
        // 随机模式下预载时已经把随机数定下了（planNextTrack）：直接播计划中的那首，
        // 让预载的解析与缓冲作数；按老路临播再随机一次，多半挑不中备好的歌。
        const planned = this.takePlannedShuffleNext();
        if (planned) {
            await this.play(planned, true);
            return;
        }
        const nextIndex = await this.getNextIndex(1);
        if (nextIndex >= 0) {
            await this.play(this._playList[nextIndex], true);
        }
    }

    /**
     * 记一笔播放历史。同一首连续出现只算一条：从历史里回到它、
     * 或者失败后重播同一首时，否则会留下一格空历史，按一次上一首没反应。
     */
    private pushHistory(musicItem: IMusic.IMusicItem) {
        const last = this._history[this._history.length - 1];
        if (last && last.id === musicItem.id && last.platform === musicItem.platform) {
            return;
        }
        this._history.push(musicItem);
        if (this._history.length > MAX_HISTORY) {
            this._history = this._history.slice(-MAX_HISTORY);
        }
    }

    /**
     * 取出「刚才播的那首」，并把当前这首从历史里退场。
     *
     * 退场是为了让连按上一首一路往回走（C → B → A），而不是在两首之间来回弹：
     * 不退场的话回到 B 之后，历史末尾又变成 B 前面那个 C。
     * 历史末尾不是当前歌曲时（铺底还没完成等）不退，交给队列下标兜底。
     */
    private takePreviousFromHistory() {
        // 还没开始播（刚启动、没有还原中的会话）：上一首 = 历史里最近听的那首，直接接上
        if (!this._currentMusic) {
            return this._history[this._history.length - 1] ?? null;
        }
        const prev = this._history[this._history.length - 2];
        if (!prev) {
            return null;
        }
        if (this.isCurrentMusic(this._history[this._history.length - 1])) {
            this._history.pop();
        }
        return prev;
    }

    async skipToPrevious() {
        const prev = this.takePreviousFromHistory();
        if (prev) {
            // prev 可能已经不在队列里（被删过、或这之后换过队列）：照样播它，但不塞回队列。
            // 还在队列里就播队列里那份：铺底来自持久化历史，封面等元数据可能被精简过
            const index = this.getMusicIndexInPlayList(prev);
            await this.play(index >= 0 ? this._playList[index] : prev, true, index >= 0);
            return;
        }
        // 没有历史（刚启动、或已经退到这段收听的第一首）：退回队列里的前一首
        if (!this.isInPlayList(this._currentMusic)) {
            // 当前这首本来就不在队列里（刚由历史回到一首被移出队列的歌）：
            // 队列下标对它没有意义，按位置兜底会凭空跳到队列第一首，不如就地停住。
            return;
        }
        const nextIndex = await this.getNextIndex(-1);
        if (nextIndex >= 0) {
            await this.play(this._playList[nextIndex], true);
        }
    }

    /**
     * 「播放全部」从哪一首开始：随机播放模式（`repeatMode === "queue"`）下随机挑一首，
     * 否则就是列表第一首。
     *
     * 只决定**第一首**，队列顺序原样保留；后续切歌在随机模式下本来就走 `getNextIndex`
     * 的随机分支，这里再把整份队列打乱一遍反而重复。
     */
    pickPlayAllStart(list: IMusic.IMusicItem[]) {
        if (this._repeatMode !== "queue" || list.length < 2) {
            return list[0];
        }
        return list[Math.floor(Math.random() * list.length)];
    }

    /**
     * 整队替换并从这首开始播。
     *
     * @param listId 这份列表的稳定标识（由各列表页给出，见 `MusicList` 的 `listId`）。
     *   队列已经是这份列表时——同一标识、且要播的这首就在队列里——直接切歌：
     *   不重写队列（省掉整张列表跟着重渲染），也不弹「已添加到歌单列表」。
     *   中途往队列里追加 / 移除过歌曲也算「已经是这份列表」，标识只认来源不认内容。
     * @param forceReplace 「播放全部」这类明确指令传 true：即使队列已经是这份列表
     *   也重新铺一遍，把中途手动加进来的歌清掉。列表里点歌不传，走上面的复用判断。
     */
    async playWithReplacePlayList(
        musicItem: IMusic.IMusicItem,
        newPlayList: IMusic.IMusicItem[],
        listId = "",
        forceReplace = false,
    ) {
        const alreadyThisList =
            !forceReplace &&
            !!listId &&
            this._currentListId === listId &&
            this.isInPlayList(musicItem);
        if (!alreadyThisList) {
            this._playList = toQueueableList(newPlayList);
            this._currentListId = listId;
            this._queueVersion += 1;
            // 随机顺序属于上一份队列，作废重洗：新队列从接下来播放的这首起头
            this.resetShuffleOrder();
            // 整队换掉之后「排在当前这首后面」这个约定已经不成立了：待播登记作废
            // （没换队列时不动——上面 alreadyThisList 为真就是在同一份列表里继续点歌）
            this._pendingNext = [];
            setAtom(playListAtom, this._playList);
            // 历史不动：换了队列不等于「刚才没播过上一份的最后一首」。
            // 新队列里的这一首会由 play() 记进历史。
            this.notifyPlayListAdded();
            // 这里必须自己落盘一次：队列已经变了，但接着的 play() 在「点的就是当前这首」
            // 时走 isNew=false 分支、不会 persist，那份旧队列就会在重启后还魂。
            this.persistPlayList();
        }
        await this.play(musicItem, true);
    }

    toggleRepeatMode() {
        const order: MusicRepeatMode[] = ["off", "queue", "single"];
        const next = order[(order.indexOf(this._repeatMode) + 1) % order.length];
        this._repeatMode = next;
        // 切回随机时从当前这首重新洗一轮：中间在顺序 / 单曲模式里播过的歌
        // 没有随机名次，接着旧游标走可能会把刚听过的歌又翻出来。
        if (next === "queue") {
            this.resetShuffleOrder();
        }
        setAtom(repeatModeAtom, next);
        localStorage.setItem("repeatMode", next);
    }

    async seekTo(position: number) {
        if (this.audio && Number.isFinite(this.audio.duration)) {
            this.audio.currentTime = position;
            setAtom(progressAtom, {
                position,
                duration: this.audio.duration || 0,
            });
            return;
        }
        // 重启后还没开始播、音源也没加载：先把进度记下来，起播时会接着这里
        // （否则用户看到进度条停在 1:23 却拖不动，拖了也没人理）。
        // 同样是「只记一次」：退出前 collectSessionProgress 会原样带上这个位置。
        if (this._currentMusic) {
            this.pendingStartPosition = position;
            setAtom(progressAtom, { position, duration: this._currentMusic.duration || 0 });
        }
    }

    async setRate(rate: number) {
        const next = Math.min(Math.max(rate, RATE_RANGE.min), RATE_RANGE.max);
        this._rate = next;
        if (this.audio) {
            this.audio.playbackRate = next;
        }
        // 在途音质切换的影子也要跟上：交接过去不能把倍速打回原形
        if (this.swapAudio) {
            this.swapAudio.playbackRate = next;
        }
        localStorage.setItem("rate", String(next));
        setAtom(rateAtom, next);
    }

    setVolume(volume: number) {
        const next = Math.min(Math.max(volume, 0), 1);
        if (this.audio) {
            this.audio.volume = next;
        }
        // 影子同步音量：交接瞬间音量不能跳
        if (this.swapAudio) {
            this.swapAudio.volume = next;
        }
        localStorage.setItem("volume", String(next));
        setAtom(volumeAtom, next);
    }

    getVolume() {
        return this.audio?.volume ?? getStoredVolume();
    }

    /**
     * 切换音质：写回配置（与设置页的「默认音质」是同一份），并让当前这首尽快用上。
     *
     * 正在播：走 startQualitySwap 无缝换源——旧音源不停，新音质预缓冲就绪后再交接，
     * 全程不断声；暂停中：作废已解析的音源、位置先记着，下次按播放就用新音质从
     * 这里接着播（不替用户出声）；本地文件没有音质概念；音源解析中（src 还没挂上）
     * 也只改配置，不折腾在途请求。
     */
    async applyQuality(quality: IMusic.IQualityKey) {
        setQuality(quality);
        setAtom(qualityAtom, quality);
        const music = this._currentMusic;
        const audio = this.audio;
        if (!music || music.localPath || !audio?.src) {
            return;
        }
        // 重选音质时上一次的切换可能还没就绪：先撤掉影子，按新选的来
        this.cancelQualitySwap();
        if (audio.paused) {
            this.pendingStartPosition = audio.currentTime || 0;
            // 作废现有音源后，togglePlay / resume 看到 src 为空会走完整解析（新音质 + 记住的位置）
            this.detachAudio();
            return;
        }
        await this.startQualitySwap(music);
    }

    getProgress() {
        if (this.audio) {
            return {
                position: this.audio.currentTime,
                duration: this.audio.duration || 0,
            };
        }
        return { position: 0, duration: 0 };
    }
}

function formatSeconds(position: number) {
    const total = Math.max(0, Math.floor(position));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export const TrackPlayerSingleton = new TrackPlayer();

/** ---------- hooks ---------- */
export function usePlayList() {
    return useAtomValue(playListAtom);
}
export function useCurrentMusic() {
    return useAtomValue(currentMusicAtom);
}
export function useMusicState() {
    return useAtomValue(musicStateAtom);
}
export function useRepeatMode() {
    return useAtomValue(repeatModeAtom);
}
export function useVolume() {
    return useAtomValue(volumeAtom);
}
export function useRate() {
    return useAtomValue(rateAtom);
}
export function useQuality() {
    return useAtomValue(qualityAtom);
}
/** 当前音源实际命中的音质档（播放栏徽标用），null = 未知 / 无档位概念 */
export function usePlayingQuality() {
    return useAtomValue(playingQualityAtom);
}
/** 正在无缝切换音质（新音质预缓冲中）：徽标上给个「切换中」提示用 */
export function useQualitySwapping() {
    return useAtomValue(qualitySwappingAtom);
}
/** 只改「默认音质」配置，不动正在播的歌（设置页用；播放栏的即时切换走 applyQuality） */
export function setDefaultQuality(quality: IMusic.IQualityKey) {
    setQuality(quality);
    setAtom(qualityAtom, quality);
}
export function useProgress() {
    return useAtomValue(progressAtom);
}
export function useCurrentLyric() {
    return useAtomValue(currentLyricAtom);
}

export const currentLyricAtom = atom<ILyric.IParsedLrc>([]);

/**
 * 歌词翻译显示开关（播放栏「文」按钮）：默认关闭。
 * 只管译文**显示**——解析时始终带着 translation 数据，打开即见，不用重拉歌词。
 */
export const lyricTranslationOnAtom = atom(localStorage.getItem("lyricTranslation") === "1");

export function toggleLyricTranslation() {
    const next = !store.get(lyricTranslationOnAtom);
    store.set(lyricTranslationOnAtom, next);
    localStorage.setItem("lyricTranslation", next ? "1" : "0");
}

export function useLyricTranslationOn() {
    return useAtomValue(lyricTranslationOnAtom);
}

/** 加载当前歌曲歌词 */
export async function loadCurrentLyric(musicItem: IMusic.IMusicItem) {
    let lyricSource: ILyric.ILyricSource | null = musicItem.lyric ?? null;
    if (!lyricSource && musicItem.localPath) {
        // 本地歌曲：文件自带（内嵌/同名 .lrc）→ 上次匹配缓存 → 联网按标题+歌手找同款。
        // 之前这里对 localPath 直接跳过，本地歌永远没歌词。见 core/localLyricMatch.ts
        lyricSource = await matchLocalLyric(musicItem);
    } else if (!lyricSource) {
        const plugin = await getPluginByMedia(musicItem);
        if (plugin?.supportedMethods.includes("getLyric")) {
            try {
                lyricSource = await pluginCall(plugin.hash, "getLyric", musicItem);
            } catch {
                // ignore
            }
        }
    }
    let rawLrc = lyricSource?.rawLrc ?? "";
    if (!rawLrc && lyricSource?.lrc) {
        try {
            rawLrc = await (await fetch(lyricSource.lrc)).text();
        } catch {
            // ignore
        }
    }
    store.set(currentLyricAtom, rawLrc ? parseLrc(rawLrc, lyricSource?.translation) : []);
}

/** LRC 时间标签：[mm:ss] / [mm:ss.xx] / [mm:ss,xx]，一行可以挂多个 */
const LRC_TIME_REG = /\[(\d+):(\d+)(?:[.:](\d+))?\]/g;

/** 抽一行 LRC 里全部时间标签对应的秒数 */
function extractLrcTimes(line: string): number[] {
    const times: number[] = [];
    let match: RegExpExecArray | null;
    LRC_TIME_REG.lastIndex = 0;
    while ((match = LRC_TIME_REG.exec(line)) !== null) {
        const minutes = parseInt(match[1], 10);
        const seconds = parseInt(match[2], 10);
        const fraction = match[3] ? parseInt(match[3], 10) / Math.pow(10, match[3].length) : 0;
        times.push(minutes * 60 + seconds + fraction);
    }
    return times;
}

/** 一行 LRC 去掉时间标签后的正文 */
function lrcText(line: string) {
    return line.replace(LRC_TIME_REG, "").trim();
}

function parseLrc(rawLrc: string, translation?: string): ILyric.IParsedLrc {
    const result: ILyric.IParsedLrc = [];
    rawLrc.split("\n").forEach((line) => {
        const text = lrcText(line);
        for (const time of extractLrcTimes(line)) {
            result.push({ time, lrc: text, index: result.length });
        }
    });
    result.sort((a, b) => a.time - b.time);
    // 译文与原文共用同一套时间轴，按时间戳对齐回原文行。
    // 两侧都经过同样的 分数→浮点 计算，toFixed(2) 后必然同键；精度超过百分秒的
    // 差异（极罕见）宁可丢译文也不错行。
    if (translation) {
        const transMap = new Map<string, string>();
        translation.split("\n").forEach((line) => {
            const text = lrcText(line);
            if (!text) {
                return;
            }
            for (const time of extractLrcTimes(line)) {
                transMap.set(time.toFixed(2), text);
            }
        });
        if (transMap.size) {
            for (const item of result) {
                item.translation = transMap.get(item.time.toFixed(2));
            }
        }
    }
    return result;
}
