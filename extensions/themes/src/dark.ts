import { Theme } from "@unblock/contracts/theme";
import * as Schema from "effect/Schema";

export const dark = Schema.decodeUnknownSync(Theme)({
  id: "themes.dark",
  name: "Dark",
  appearance: "dark",
  colors: {
    bgDeep: "#080808",
    bgBase: "#161616",
    layer1: "#242424",
    layer2: "#2E2E2E",
    layer3: "#3A3A3A",
    text: "#FAFAFA",
    textMuted: "#AEAEAE",
    textFaint: "#808080",
    iconFaint: "#5C5C5C",
    borderMuted: "#FFFFFF14",
    border: "#FFFFFF1A",
    borderStrong: "#FFFFFF33",
    hover: "#FFFFFF0F",
    pressed: "#FFFFFF1A",
    accent: "#A2BCFF",
    accentSolid: "#3B5CF6",
    success: "#6BD586",
    warning: "#F2CF76",
    danger: "#F17471",
    info: "#7698FD",
  },
  fonts: { sans: "Inter", mono: "IBM Plex Mono" },
  radius: { xs: 2, sm: 4, md: 6, lg: 8, xl: 10, panel: 12 },
});
