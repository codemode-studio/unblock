import assert from "node:assert/strict";

const SETTING = "threads.snoozePresets";

/** Snoozes the open thread for a custom time, then changes the times its menu offers in Settings. */
export async function checkSnooze({ run, passed, wait, gone, tap, input, capture, threadId }) {
  const press = (name) => input({ type: "key", name }, { type: "key-up", name });
  const menu = async () => {
    await tap("thread-options");
    await tap("options-snooze");
  };
  const wakes = async () => {
    const { thread } = (await run("threads.get", { threadId })).projection;
    return Date.parse(thread.snoozedUntil) - Date.now();
  };
  const wake = async () => {
    await tap("thread-options");
    await tap("options-wake");
    await gone("options-wake");
  };

  await menu();
  await tap("snooze-custom");
  await tap("snooze-date");
  await wait({ key: "snooze-calendar" });
  await press("PageDown");
  await capture("custom-snooze-date");
  await press("Enter");
  await gone("snooze-calendar");
  await tap("custom-snooze-submit");
  await gone("custom-snooze");
  await wait({ key: "snoozed" });
  const days = (await wakes()) / 86_400_000;
  assert.ok(days > 27 && days < 32, "wakes in " + days + " days");
  await wake();

  await menu();
  await tap("snooze-custom");
  await tap("snooze-mode-after");
  await tap("snooze-amount-plus");
  await capture("custom-snooze-duration");
  await tap("custom-snooze-submit");
  await gone("custom-snooze");
  await wait({ key: "snoozed" });
  const hours = (await wakes()) / 3_600_000;
  assert.ok(hours > 2.9 && hours <= 3, "wakes in " + hours + " hours");
  await wake();
  passed("Custom snooze takes a day and time or a duration");

  await menu();
  await tap("snooze-custom");
  await tap("custom-snooze-options");
  await tap("snooze-option-1-amount-plus");
  await wait({ text: "In 2 hours" });
  await tap("snooze-options-add");
  await wait({ text: "In 1 hour" });
  await capture("snooze-options");
  await tap("workspace-page-close");
  await gone("page-settings");
  const { value } = await run("settings.get", { id: SETTING });
  assert.deepEqual(value[0], { kind: "after", minutes: 120 });
  assert.deepEqual(value.at(-1), { kind: "after", minutes: 60 });
  await menu();
  await wait({ key: "snooze-1h" });
  await run("settings.set", { id: SETTING, value: [{ kind: "after", minutes: 2880 }] });
  await wait({ key: "snooze-2d" });
  await gone("snooze-1h");
  await capture("snooze-menu");
  await press("Escape");
  await press("Escape");
  await gone("thread-options-menu");
  await run("settings.reset", { id: SETTING });
  passed("The snooze menu follows the options while it is open");
}
