// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/shared/src/htmlRender/protocol.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

export const HOST_CONTEXT_CHANGED_METHOD = "ui/notifications/host-context-changed";
export const OPEN_LINK_METHOD = "ui/open-link";
export const SIZE_CHANGED_METHOD = "ui/notifications/size-changed";
// Custom bridge forwards app shortcuts because focused frames otherwise capture them.
export const SHORTCUTS_METHOD = "un/notifications/shortcuts";
export const KEY_DOWN_METHOD = "un/notifications/keydown";
export const OPEN_IMAGE_METHOD = "un/notifications/open-image";

export const THEME_FRAGMENT_KEY = "un-theme";

export const CONTAIN_SCROLL_FRAGMENT_KEY = "un-contain-scroll";

export const INERT_LINKS_FRAGMENT_KEY = "un-inert-links";

export const FILE_PREVIEW_SCROLL_METHOD = "un/notifications/file-preview-scroll";
export const FILE_PREVIEW_RESTORE_SCROLL_METHOD = "un/file-preview/restore-scroll";
export const FILE_PREVIEW_SCROLL_RESTORED_METHOD = "un/notifications/file-preview-scroll-restored";
export const SELECTION_METHOD = "un/notifications/selection";
