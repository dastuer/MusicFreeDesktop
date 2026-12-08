import { atom, getDefaultStore, useAtomValue, useSetAtom } from "jotai";
import { useEffect } from "react";

/**
 * 主题系统：CSS 变量 + data-theme 属性
 * 对齐网易云桌面端：亮色为 #ec4141 品牌红，暗色为 #ea3d3d
 */

export type ThemeType = "light" | "dark";
export type ThemeSetting = ThemeType | "auto";

/** 用户的选择而不是解析结果：系统为浅色时"浅色"和"跟随系统"会解析出同一个主题，
 *  拿解析结果判高亮会导致点"跟随系统"毫无反馈 */
export const themeSettingAtom = atom<ThemeSetting>("light");

export const lightTheme = {
    primary: "#ec4141",
    pageBackground: "#ffffff",
    sidebarBackground: "#f6f6f9",
    hoverBackground: "rgba(0, 0, 0, 0.055)",
    activeBackground: "rgba(0, 0, 0, 0.085)",
    text: "#222226",
    textSecondary: "#606068",
    textTertiary: "#94949e",
    textPlaceholder: "#c2c2ca",
    divider: "rgba(0, 0, 0, 0.075)",
    playerBarBackground: "rgba(250, 250, 252, 0.92)",
    mask: "rgba(0, 0, 0, 0.38)",
};

export const darkTheme = {
    primary: "#f04b4b",
    pageBackground: "#161618",
    sidebarBackground: "#121214",
    hoverBackground: "rgba(255, 255, 255, 0.07)",
    activeBackground: "rgba(255, 255, 255, 0.115)",
    text: "#ededef",
    textSecondary: "#a1a1aa",
    textTertiary: "#6e6e78",
    textPlaceholder: "#4e4e56",
    divider: "rgba(255, 255, 255, 0.075)",
    playerBarBackground: "rgba(22, 22, 26, 0.92)",
    mask: "rgba(0, 0, 0, 0.58)",
};

const themeVars: Record<keyof typeof lightTheme, string> = {
    primary: "--primary-color",
    pageBackground: "--page-bg",
    sidebarBackground: "--sidebar-bg",
    hoverBackground: "--hover-bg",
    activeBackground: "--active-bg",
    text: "--text-color",
    textSecondary: "--text-secondary",
    textTertiary: "--text-tertiary",
    textPlaceholder: "--text-placeholder",
    divider: "--divider",
    playerBarBackground: "--playerbar-bg",
    mask: "--mask",
};

function applyTheme(type: ThemeType) {
    const theme = type === "dark" ? darkTheme : lightTheme;
    (Object.keys(themeVars) as (keyof typeof lightTheme)[]).forEach((key) => {
        document.documentElement.style.setProperty(themeVars[key], theme[key]);
    });
    document.documentElement.dataset.theme = type;
    // Windows 的标题栏按钮由系统绘制并叠在标题栏上，底色不跟主题走会在右上角留一块白
    window.mfp?.invoke("window:setCaptionOverlay", {
        color: theme.pageBackground,
        symbolColor: theme.text,
    });
}

function resolveTheme(setting: ThemeSetting): ThemeType {
    if (setting !== "auto") return setting;
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function useThemeSetup() {
    const setThemeSetting = useSetAtom(themeSettingAtom);

    useEffect(() => {
        const saved = ((localStorage.getItem("theme") as string) || "light") as ThemeSetting;
        setThemeSetting(saved);
        const initial = resolveTheme(saved);
        applyTheme(initial);

        const media = window.matchMedia("(prefers-color-scheme: dark)");
        const handler = () => {
            if (localStorage.getItem("theme") === "auto") {
                applyTheme(media.matches ? "dark" : "light");
            }
        };
        media.addEventListener("change", handler);
        return () => media.removeEventListener("change", handler);
    }, [setThemeSetting]);
}

export function setTheme(setting: ThemeSetting): ThemeType {
    localStorage.setItem("theme", setting);
    getDefaultStore().set(themeSettingAtom, setting);
    const resolved = resolveTheme(setting);
    applyTheme(resolved);
    return resolved;
}

export function useThemeSetting() {
    return useAtomValue(themeSettingAtom);
}
