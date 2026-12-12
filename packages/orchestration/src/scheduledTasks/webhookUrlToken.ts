// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/scheduledTasks/webhookUrlToken.ts
// at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

export const WITHHELD = "[withheld]";
const WEBHOOK_URL_TOKEN =
  /(\/(?:v1\/hooks\/[0-9a-f]{16}|api\/hooks)\/[^/\s"'\\]+\/)[A-Za-z0-9_-]+/g;

/**
 * Shows a webhook URL with its last segment withheld, as Settings is where the full URL lives.
 * Matches the URL as the server prints it, not an escaped or split one.
 */
export const withoutWebhookUrlToken = (text: string) =>
  text.replace(WEBHOOK_URL_TOKEN, `$1${WITHHELD}`);
