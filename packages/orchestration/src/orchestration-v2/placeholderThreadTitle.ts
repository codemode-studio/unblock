// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/placeholderThreadTitle.ts
// at commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

// An agent may create a thread with neither a title nor a prompt; its name is then a placeholder
// that the first message should replace, unlike a title the caller chose.
export const placeholderThreadTitle = (parentTitle: string, index: number): string =>
  `${parentTitle} thread ${index + 1}`;

export const isPlaceholderThreadTitle = (title: string): boolean => / thread \d+$/u.test(title);
