import { Theme } from "@unblock/contracts/theme";
import * as Schema from "effect/Schema";

const theme = Schema.decodeUnknownSync(Theme);

/** How strongly a status tints the surface behind it, as a color's two alpha digits. */
export const TINT = "20";

export function variant(
  [canvas, sidebar, card, control, track]: [string, string, string, string, string],
  [ink, muted, quiet]: [string, string, string],
  [accent, link, code]: [string, string, string],
  [success, warning, danger]: [string, string, string],
  onAccent = "#FFFFFF",
) {
  return {
    colors: {
      "bg-base": canvas,
      "bg-weak": sidebar,
      "surface-1": card,
      "surface-2": control,
      "surface-3": track,
      "surface-4": quiet,
      "surface-hover": ink + "0F",
      "surface-press": ink + "1A",
      "surface-inverse": ink,
      "surface-inverse-hover": muted,
      "surface-floating": card,
      "text-strong": ink,
      "text-weak": muted,
      "text-weaker": quiet,
      "text-on-inverse": canvas,
      "text-on-accent": onAccent,
      "text-interactive": link,
      "icon-weaker": quiet,
      "border-strong": ink + "33",
      "border-base": ink + "1C",
      "border-weak": ink + "14",
      "border-focus": link,
      accent,
      "status-success": success,
      "status-warning": warning,
      "status-danger": danger,
      "status-info": link,
      "status-success-bg": success + TINT,
      "status-danger-bg": danger + TINT,
      "status-warning-bg": warning + TINT,
      "status-info-bg": link + TINT,
      "markdown-code": code,
    },
  };
}

export const unblock = theme({
  id: "themes.unblock",
  name: "Unblock",
  light: variant(
    ["#FBFDFF", "#F0F5FA", "#F4F8FD", "#E4ECF6", "#CBD8E6"],
    ["#142439", "#445C75", "#60748A"],
    ["#256AC4", "#1C62B7", "#774897"],
    ["#377221", "#974916", "#B52D4F"],
  ),
  dark: variant(
    ["#0B1018", "#0B1018", "#151B23", "#1A1F27", "#242932"],
    ["#DBE4F0", "#B1BAC5", "#888F9A"],
    ["#5B9CF2", "#5B9CF2", "#BB9AF7"],
    ["#9ECE6A", "#FF9E64", "#FF7A93"],
    "#000000",
  ),
});

const neutralLight = variant(
  ["#FFFFFF", "#FAFAFA", "#F8F8F8", "#F0F0F0", "#DCDCDC"],
  ["#171717", "#6F6F6F", "#787878"],
  ["#034CFF", "#034CFF", "#904B94"],
  ["#16813A", "#906215", "#C32D21"],
);

// Palette values adapted from OpenCode packages/ui/src/theme/themes at 491b0b8f. See LICENSE.opencode.
export const opencode = theme({
  id: "themes.opencode",
  name: "OpenCode",
  light: neutralLight,
  dark: variant(
    ["#161616", "#0A0A0A", "#1C1C1C", "#232323", "#393939"],
    ["#EDEDED", "#A0A0A0", "#888888"],
    ["#034CFF", "#93B8FF", "#DCDE8D"],
    ["#9FF29A", "#FFDC17", "#FC7664"],
  ),
});

const latte = variant(
  ["#EFF1F5", "#E6E9EF", "#F7F8FA", "#DCE0E8", "#BCC0CC"],
  ["#4C4F69", "#5C5F77", "#6C6F85"],
  ["#7287FD", "#1A62F1", "#8839EF"],
  ["#338321", "#99600F", "#D20F39"],
  "#11111B",
);
export const mocha = theme({
  id: "themes.catppuccin",
  name: "Catppuccin Mocha",
  light: latte,
  dark: variant(
    ["#1E1E2E", "#181825", "#29293C", "#313244", "#45475A"],
    ["#CDD6F4", "#BAC2DE", "#9399B2"],
    ["#B4BEFE", "#89B4FA", "#CBA6F7"],
    ["#A6E3A1", "#F9E2AF", "#F38BA8"],
    "#11111B",
  ),
});
export const frappe = theme({
  id: "themes.catppuccin-frappe",
  name: "Catppuccin Frappé",
  light: latte,
  dark: variant(
    ["#303446", "#292C3C", "#383C50", "#414559", "#51576D"],
    ["#C6D0F5", "#B5BFE2", "#A5ADCE"],
    ["#8CAAEE", "#8CAAEE", "#CA9EE6"],
    ["#A6D189", "#E5C890", "#E78284"],
    "#232634",
  ),
});
export const macchiato = theme({
  id: "themes.catppuccin-macchiato",
  name: "Catppuccin Macchiato",
  light: latte,
  dark: variant(
    ["#24273A", "#1E2030", "#2C3046", "#363A4F", "#494D64"],
    ["#CAD3F5", "#B8C0E0", "#939AB7"],
    ["#8AADF4", "#8AADF4", "#C6A0F6"],
    ["#A6DA95", "#EED49F", "#ED8796"],
    "#181926",
  ),
});

export const forest = theme({
  id: "themes.forest",
  name: "Forest",
  light: variant(
    ["#F8FCF9", "#EAF3ED", "#F0F7F2", "#DBEBE1", "#BFD6CA"],
    ["#142E26", "#456455", "#607A6E"],
    ["#267764", "#12614E", "#945339"],
    ["#237532", "#825715", "#B63737"],
  ),
  dark: {
    colors: {
      "bg-base": "#12221E",
      "bg-weak": "#0A1413",
      "surface-1": "#1E332F",
      "surface-2": "#2F4540",
      "surface-3": "#405952",
      "surface-4": "#879D91",
      "surface-hover": "#F4F5E80F",
      "surface-press": "#F4F5E81A",
      "surface-inverse": "#F4F5E8",
      "surface-inverse-hover": "#B4C6BF",
      "surface-floating": "#1E332F",
      "text-strong": "#F4F5E8",
      "text-weak": "#B4C6BF",
      "text-weaker": "#879D91",
      "text-on-inverse": "#12221E",
      "text-interactive": "#9ADCC5",
      "icon-weaker": "#879D91",
      "border-strong": "#F4F5E833",
      "border-base": "#DBFEEF21",
      "border-weak": "#2F4540",
      "border-focus": "#9ADCC5",
      accent: "#267764",
      "status-success": "#9ADAB2",
      "status-warning": "#EACE89",
      "status-danger": "#EB9993",
      "status-info": "#9ADCC5",
      "status-success-bg": "#214633",
      "status-danger-bg": "#492A2B",
      "status-warning-bg": "#EACE8922",
      "status-info-bg": "#9ADCC522",
      "markdown-code": "#F8B79C",
    },
  },
});

export const dawn = theme({
  id: "themes.dawn",
  name: "Dawn",
  dark: variant(
    ["#291F21", "#1E1619", "#36282A", "#453336", "#614749"],
    ["#FFF2E7", "#DEBFB4", "#BE988F"],
    ["#AD5147", "#FFB096", "#FFACD3"],
    ["#ADD79B", "#F5C886", "#FF938B"],
  ),
  light: {
    colors: {
      "bg-base": "#FFF8F3",
      "bg-weak": "#F0E4DB",
      "surface-1": "#F8E9E0",
      "surface-2": "#EDD7C7",
      "surface-3": "#DFBFA9",
      "surface-4": "#937563",
      "surface-hover": "#3929220F",
      "surface-press": "#3929221A",
      "surface-inverse": "#392922",
      "surface-inverse-hover": "#76594D",
      "surface-floating": "#F8E9E0",
      "text-strong": "#392922",
      "text-weak": "#76594D",
      "text-weaker": "#937563",
      "text-on-inverse": "#FFF8F3",
      "text-interactive": "#8D452F",
      "icon-weaker": "#937563",
      "border-strong": "#39292233",
      "border-base": "#50200022",
      "border-weak": "#EDD7C7",
      "border-focus": "#8D452F",
      accent: "#AB553B",
      "status-success": "#206A42",
      "status-warning": "#986218",
      "status-danger": "#A53B35",
      "status-info": "#8D452F",
      "status-success-bg": "#D9ECD7",
      "status-danger-bg": "#FFDAD1",
      "status-warning-bg": "#98621822",
      "status-info-bg": "#8D452F22",
      "markdown-code": "#893965",
    },
  },
});

export const midnight = theme({
  id: "themes.midnight",
  name: "Midnight",
  light: variant(
    ["#F7F9FF", "#EAF0FB", "#EEF3FF", "#DFE9FA", "#C3D0EB"],
    ["#101F3F", "#405782", "#5C7194"],
    ["#385DCE", "#234AAE", "#7940A3"],
    ["#1A7046", "#855818", "#B72D48"],
  ),
  dark: {
    colors: {
      "bg-base": "#0F1C30",
      "bg-weak": "#080F1D",
      "surface-1": "#1A2A43",
      "surface-2": "#233B5E",
      "surface-3": "#375074",
      "surface-4": "#788DA9",
      "surface-hover": "#E3EBFF0F",
      "surface-press": "#E3EBFF1A",
      "surface-inverse": "#E3EBFF",
      "surface-inverse-hover": "#A5B7CF",
      "surface-floating": "#1A2A43",
      "text-strong": "#E3EBFF",
      "text-weak": "#A5B7CF",
      "text-weaker": "#788DA9",
      "text-on-inverse": "#0F1C30",
      "text-interactive": "#9EC7FF",
      "icon-weaker": "#788DA9",
      "border-strong": "#E3EBFF33",
      "border-base": "#B7D4FF28",
      "border-weak": "#233B5E",
      "border-focus": "#9EC7FF",
      accent: "#5488EE",
      "status-success": "#77DFBA",
      "status-warning": "#FFCF86",
      "status-danger": "#F8919C",
      "status-info": "#9EC7FF",
      "status-success-bg": "#113B3A",
      "status-danger-bg": "#452637",
      "status-warning-bg": "#FFCF8622",
      "status-info-bg": "#9EC7FF22",
      "markdown-code": "#DEAAFF",
    },
  },
});

export const graphite = theme({
  id: "themes.graphite",
  name: "Graphite",
  light: variant(
    ["#F8F9FC", "#EDF0F4", "#F2F4F9", "#E3E6ED", "#C9CDD7"],
    ["#22252B", "#4F5462", "#696F7F"],
    ["#7153B9", "#6341AC", "#924084"],
    ["#167047", "#8F5619", "#B43351"],
  ),
  dark: {
    colors: {
      "bg-base": "#22252B",
      "bg-weak": "#15171C",
      "surface-1": "#2D3038",
      "surface-2": "#393D46",
      "surface-3": "#515663",
      "surface-4": "#9094A1",
      "surface-hover": "#F3F3F80F",
      "surface-press": "#F3F3F81A",
      "surface-inverse": "#F3F3F8",
      "surface-inverse-hover": "#BDBEC8",
      "surface-floating": "#2D3038",
      "text-strong": "#F3F3F8",
      "text-weak": "#BDBEC8",
      "text-weaker": "#9094A1",
      "text-on-inverse": "#22252B",
      "text-interactive": "#C7B4FF",
      "icon-weaker": "#9094A1",
      "border-strong": "#F3F3F833",
      "border-base": "#BFB5FF24",
      "border-weak": "#393D46",
      "border-focus": "#C7B4FF",
      accent: "#7153B9",
      "status-success": "#8CDAA3",
      "status-warning": "#EFC883",
      "status-danger": "#F995A2",
      "status-info": "#C7B4FF",
      "status-success-bg": "#224032",
      "status-danger-bg": "#512631",
      "status-warning-bg": "#EFC88322",
      "status-info-bg": "#C7B4FF22",
      "markdown-code": "#F1A3DE",
    },
  },
});
