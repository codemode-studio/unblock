import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { headlessDisplay, withApp } from "./inspector.mjs";
import theme from "./fixtures/themes.resolve.json" with { type: "json" };

const find = (elements, key) => elements.find((element) => element.key === key);
const headerProject = (elements) =>
  find(elements, "header-project")?.text ?? find(elements, "header-project-tile")?.label;
const bottom = (element) => element.rect[1] + element.rect[3];
const terminalWidth = (elements) =>
  Math.round(elements.find((e) => e.key?.startsWith("terminal-screen-")).rect[2]);
function shows(elements, parent, text) {
  const container = find(elements, parent);
  return (
    !!container && elements.some((e) => e.path.startsWith(container.path + "/") && e.text === text)
  );
}

function toolbarSpacing(elements, ...keys) {
  let right;
  for (const key of keys) {
    const [x, , width, height] = find(elements, key).rect;
    assert.equal(height, 28, key);
    if (right !== undefined) assert(Math.abs(x - right - 4) < 0.02, "Gap before " + key);
    right = x + width;
  }
}

function destructiveButton(elements, key, height) {
  const button = find(elements, key);
  const glyph = elements.find((e) => e.path.startsWith(button.path + "/") && e.color);
  assert.equal(button.fill, "#00000000", key);
  assert.equal(glyph?.color, theme.colors["status-danger"].toLowerCase() + "ff", key);
  assert.equal(button.rect[3], height, key);
  assert.equal(button.shadows?.length ?? 0, 0, key);
}

function workingBot(elements) {
  const chief = elements.filter((e) => e.path.includes("/bot-chief/"));
  const ring = chief.find((e) => e.radius > 12 && e.fill === "#00000000");
  assert(ring, "Working bot has no ring");
  const parent = ring.path.slice(0, ring.path.lastIndexOf("/"));
  const letter = chief.find((e) => e.text === "C" && e.path.startsWith(parent));
  assert(letter, "Working bot has no initial");
  const avatar = chief.find((e) => e.path === letter.path.slice(0, letter.path.lastIndexOf("/")));
  assert(avatar);
  for (const axis of [0, 1]) {
    const center = letter.rect[axis] + letter.rect[axis + 2] / 2;
    assert.equal(Math.round(ring.rect[axis]) + ring.rect[axis + 2] / 2, Math.round(center));
  }
  return [avatar.rect, ring.rect];
}

const base = resolve(import.meta.dirname, "../../.scratch/app");
mkdirSync(base, { recursive: true });
const out = mkdtempSync(base + "/verify-");
console.log("Evidence in", out);
await using display = await headlessDisplay();
await withApp(
  ["--fixture"],
  out,
  async (call) => {
    async function input(...events) {
      await call("input", { events });
      // Rune's Linux CPU renderer advances on presented frames even in virtual clock mode.
      for (let frames = 0; ; frames++) {
        await call("clock", { advance: 0.5 });
        const { tree } = await call("tree");
        const moving = tree.elements.find((e) => e.exiting || (e.focusable && e.moving));
        if (!moving) return;
        assert(frames < 60, "Did not settle: " + moving.path);
      }
    }
    const tap = (key) => input({ type: "tap", key });
    const press = (name) => input({ type: "key", name }, { type: "key-up", name });

    async function capture(name) {
      const { tree } = await call("tree");
      const file = out + "/" + name;
      writeFileSync(file + ".json", JSON.stringify(tree));
      const image = await call("snap", { path: file + ".png" });
      assert(image.bytes > 0);
      return tree.elements.filter((element) => !element.exiting);
    }

    await call("wait", { key: "thread-003" });
    await call("clock", { mode: "virtual", advance: 0.5 });
    await tap("bot-chief");
    const selected = await capture("bot-selected");
    await tap("bots");
    await call("clock", { advance: 0.5 });
    const stack = await capture("bot-stack");
    await tap("bots");
    await call("clock", { advance: 0.5 });
    assert.deepEqual(workingBot(stack), workingBot(selected));
    await tap("thread-003");
    await tap("thread-options");
    await press("Down");
    await press("Down");
    await press("Right");
    const submenu = await capture("snooze");
    toolbarSpacing(submenu, "search", "new-thread");
    toolbarSpacing(submenu, "thread-details", "right-panel");
    toolbarSpacing(submenu, "attach", "access");
    assert(find(submenu, "snooze-1h")?.focused);
    await press("Escape");
    const parent = await capture("returned");
    assert(!find(parent, "snooze-1h"));
    assert(find(parent, "options-snooze")?.focused);
    await input({ type: "move", key: "options-find" });
    await call("clock", { mode: "wall" });
    await call("input", { events: [{ type: "move", key: "options-snooze" }] });
    await call("wait", { key: "snooze-tomorrow" });
    await call("clock", { mode: "virtual", advance: 0.5 });
    await tap("snooze-tomorrow");
    await tap("thread-options");
    const snoozed = await capture("snoozed");
    assert(find(snoozed, "options-wake"));
    assert(find(snoozed, "thread-003").rect[1] > find(snoozed, "snoozed").rect[1]);
    assert(!find(snoozed, "thread-008"));
    await tap("options-wake");
    assert(find(await capture("awake"), "thread-003"));
    await tap("thread-options");
    await tap("options-delete");
    destructiveButton(await capture("delete-thread"), "delete-confirmed", 28);
    await tap("delete-cancel");

    const type = (text) => input({ type: "type", text, every: 0 });
    const screen = async () => (await call("tree")).tree.elements.filter((e) => !e.exiting);

    await tap("thread-options");
    await tap("options-rename");
    assert(find(await screen(), "rename-thread-003")?.focused);
    await type("Review the upgrade");
    await press("Enter");
    const renamed = await capture("renamed");
    assert(shows(renamed, "header-thread-003", "Review the upgrade"));
    assert(shows(renamed, "thread-003", "Review the upgrade"));

    await tap("thread-details");
    await tap("details-folder");
    const files = await capture("files");
    toolbarSpacing(files, "files-ignored", "files-collapse");
    const file = "website/scripts/fetch-releases.ts";
    assert(shows(files, "entry-website/scripts/changelog.ts", "M"));
    assert(!find(files, "entry-dist"));
    await tap("files-ignored");
    assert(find(await screen(), "entry-dist"));
    await tap("files-collapse");
    assert(!find(await screen(), "entry-" + file));
    await type("ftrel");
    const matches = await capture("files-search");
    assert(find(matches, "entry-" + file));
    assert(!find(matches, "entry-README.md"));
    await press("Enter");
    const source = await capture("code");
    assert(shows(source, "code-view", file));
    await tap("code-find");
    await type("exponential");
    const result = await capture("code-search");
    toolbarSpacing(result, "find-previous", "find-next", "find-dismiss");
    assert(shows(result, "find-bar", "1 / 1"));
    assert(find(result, "line-number-21"));
    await tap("find-dismiss");
    await tap("code-reveal");
    const revealed = await capture("reveal");
    assert.equal(
      find(revealed, "entry-" + file).fill,
      theme.colors["surface-1"].toLowerCase() + "ff",
    );
    await tap("entry-README.md");
    const markdown = await capture("markdown");
    toolbarSpacing(markdown, "panel-expand", "right-panel");
    toolbarSpacing(markdown, "code-preview", "code-find", "code-copy");
    assert(shows(markdown, "markdown-preview", "Monodrive"));
    await tap("code-preview");
    assert(shows(await screen(), "code-view", "# Monodrive"));
    await tap("panel-close-code-README.md");
    await tap("code-reveal");
    await tap("entry-public");
    await tap("entry-public/favicon.png");
    await call("wait", { idle: true });
    const image = await capture("image");
    assert(find(image, "binary-preview"));
    assert(!shows(image, "binary-preview", "No preview for this file"));
    await tap("panel-close-code-public/favicon.png");
    await tap("panel-close-code-" + file);
    await tap("panel-close-files");
    assert(!find(await screen(), "panel"));
    console.log(
      "PASS ignored files, Git state, fuzzy search, code find, reveal, Markdown and image preview",
    );

    await tap("thread-details");
    await tap("details-script");
    await tap("script-dev");
    const session = await capture("terminal");
    toolbarSpacing(session, "terminal-find", "terminal-new", "terminal-end");
    assert(shows(session, "terminal-view", "$ pnpm dev"));
    const width = terminalWidth(session);
    await tap("panel-expand");
    assert(terminalWidth(await screen()) > width);
    await tap("panel-expand");
    assert.equal(terminalWidth(await screen()), width);
    await type("echo first");
    await tap("terminal-new");
    await type("echo second\npwd");
    await press("Enter");
    assert(find(await capture("multiline"), "terminal-run"));
    await tap("terminal-run");
    const second = await capture("terminal-second");
    assert(shows(second, "terminal-view", "second"));
    assert(!shows(second, "terminal-view", "first"));
    await press("Up");
    assert(shows(await screen(), "terminal-prompt", "echo second\npwd"));
    await tap("panel-close-terminal-2");
    assert(shows(await screen(), "terminal-prompt", "echo first"));
    await tap("terminal-menu");
    await tap("attach-terminal-2");
    assert(shows(await screen(), "terminal-view", "second"));
    await press("Escape");
    await type("exit");
    await press("Enter");
    assert(find(await screen(), "terminal-restart"));
    await tap("terminal-restart");
    const restarted = await screen();
    assert(!shows(restarted, "terminal-view", "second"));
    assert(
      !shows(restarted, "terminal-prompt", "echo second\npwd"),
      "Restart must clear recalled commands",
    );
    const linkOutput = "Preview http://localhost:5173/ is ready";
    await type("echo " + linkOutput);
    await press("Enter");
    assert(
      shows(await capture("terminal-url"), "terminal-view", linkOutput),
      "A link must preserve the rest of its line",
    );
    await tap("terminal-end");
    assert(!find(await screen(), "panel-tab-terminal-2"));
    const link = (await screen()).find((e) => e.label?.startsWith("Open http://localhost:5173"));
    await tap(link.key);
    const landing = await capture("browser");
    toolbarSpacing(landing, "browser-back", "browser-forward", "browser-reload");
    assert(find(landing, "page-new"));
    assert.equal(
      bottom(find(landing, "browser-view")),
      bottom(find(landing, "panel")),
      "The browser viewport fills the panel even on a short page",
    );
    await tap("page-new");
    const releases = await capture("browser-releases");
    assert(shows(releases, "browser-address", "localhost:5173/releases"));
    await tap("browser-back");
    assert(find(await screen(), "page-new"));
    await tap("browser-forward");
    assert(!find(await screen(), "page-new"));
    await tap("browser-address");
    await type("localhost:3000/produtos/legging-flare-move");
    await press("Enter");
    await tap("page-size-P");
    await tap("page-bag");
    assert(shows(await capture("browser-product"), "page-bag", "Na sacola · P"));
    await tap("browser-reload");
    assert(shows(await screen(), "page-bag", "Adicionar à sacola"));
    await tap("panel-tab-terminal-1");
    assert(shows(await screen(), "terminal-prompt", "echo first"));
    await tap("panel-close-terminal-1");
    const browser = (await screen()).find((e) => e.key?.startsWith("panel-close-browser-"));
    await tap(browser.key);
    assert(!find(await screen(), "panel"));
    console.log(
      "PASS script, terminal resize, sessions, history, paste confirmation, preview links, history and reload",
    );

    const toggle = find((await call("tree")).tree.elements, "right-panel").rect;
    await tap("right-panel");
    const picker = await capture("surface-picker");
    assert.deepEqual(find(picker, "right-panel").rect, toggle);
    assert(find(picker, "surface-diff"));
    await tap("surface-diff");
    const diff = await capture("diff");
    assert(shows(diff, "diff-view", "fetch-releases.ts"));
    assert(find(diff, "open-file-0"));
    assert(!find(diff, "diff-refresh"));
    await tap("diff-file-0");
    assert(!find((await call("tree")).tree.elements, "diff-line-0-new-19"));
    await tap("diff-file-0");
    await tap("diff-scope");
    await tap("scope-working-tree");
    const working = await capture("uncommitted");
    assert(shows(working, "diff-view", "changelog.ts"));
    assert(!shows(working, "diff-view", "og-images.ts"));
    await tap("diff-scope");
    const scopes = await capture("scopes");
    const commit = scopes.find((e) => e.label === "Update the Open Graph generator");
    await tap(commit.key);
    const committed = await capture("commit");
    assert(shows(committed, "diff-view", "og-images.ts"));
    assert(!shows(committed, "diff-view", "fetch-releases.ts"));
    await tap("diff-scope");
    await tap("scope-last-turn");
    const turn = await capture("last-turn");
    assert(shows(turn, "diff-view", "fetch-releases.ts"));
    assert(!shows(turn, "diff-view", "changelog.ts"));
    await tap("diff-line-0-new-19");
    const note = "Can we cap the retry delay?";
    await input({ type: "type", text: note, every: 0 });
    await tap("right-panel");
    await tap("right-panel");
    const writing = await capture("inline-comment");
    assert(shows(writing, "diff-view", note), "The unfinished comment survives closing the panel");
    await tap("comment-add");
    const attached = await capture("attached");
    assert(shows(attached, "review-comments", note));
    await tap("thread-001");
    assert(!find((await call("tree")).tree.elements, "review-comments"));
    await tap("thread-003");
    assert(shows((await call("tree")).tree.elements, "review-comments", note));
    await tap("send");
    const reviewed = await capture("reviewed");
    assert(!find(reviewed, "review-comments"));
    assert(
      reviewed.some(
        (e) =>
          e.path.includes("/transcript-thread-003/") &&
          e.text?.includes("fetch-releases.ts:19") &&
          e.text.includes(note),
      ),
    );
    await tap("panel-new");
    await tap("surface-pull-request");
    const pullRequest = await capture("pull-request");
    toolbarSpacing(pullRequest, "request-status", "pr-actions");
    assert(!find(pullRequest, "merge").focusable, "A failed required check blocks merging");
    await tap("pr-actions");
    const prMenu = await capture("pr-actions");
    assert(!find(prMenu, "pr-revert"));
    await tap("pr-unlink");
    assert(!find(await screen(), "request-view"));
    await tap("thread-details");
    assert(!find(await screen(), "pull-request"));
    await press("Escape");
    await tap("pr-relink");
    async function attachReview(kind, action, reference) {
      await tap(kind + "-actions");
      await tap(kind + "-" + action);
      const withContext = await screen();
      assert(shows(withContext, "review-comment-0", reference));
      assert(!find(withContext, "review-comment-1"), "Changing the prompt keeps one attachment");
      assert(find(withContext, "composer-thread-003").focused);
      if (action !== "ask")
        assert(
          withContext.some(
            (e) =>
              e.path.includes("/review-comment-0/") && e.text?.toLowerCase().startsWith(action),
          ),
        );
      return withContext;
    }
    const question = await attachReview("pr", "ask", "#218");
    assert(shows(question, "review-comment-0", "Upgrade release scripts to Effect 4"));
    await attachReview("pr", "explain", "#218");
    await attachReview("pr", "fix", "#218");
    await tap("remove-comment-0");
    await tap("pr-actions");
    await tap("pr-github");
    const github = await capture("github");
    assert(shows(github, "github-preview", "Upgrade release scripts to Effect 4 #218"));
    await tap(github.find((e) => e.key?.startsWith("panel-close-browser-")).key);
    await tap("pr-tab-code");
    await tap("review-diff");
    assert(shows(await screen(), "diff-view", "og-images.ts"));
    await tap("panel-tab-pull-request");
    await tap("pr-tab-summary");
    await tap("check-0");
    await tap("check-attach-0");
    const failing = await capture("check-log");
    const chip = find(failing, "review-comment-0");
    const texts = failing.filter((e) => e.path.startsWith(chip.path + "/") && e.text);
    assert(
      texts.length >= 2 &&
        texts.every(
          (e) => e.rect[1] >= chip.rect[1] && e.rect[1] + e.rect[3] <= chip.rect[1] + chip.rect[3],
        ),
      "A multiline check log must fit on one line in the composer",
    );
    await tap("thread-001");
    assert(!find((await call("tree")).tree.elements, "review-comments"));
    await tap("thread-003");
    await tap("send");
    const sentLog = await capture("check-sent");
    assert(
      sentLog.some(
        (e) =>
          e.path.includes("/transcript-thread-003/") &&
          e.text?.includes("Release tests") &&
          e.text.includes("Expected 3 attempts, received 4"),
      ),
    );
    await tap("check-0");
    await tap("reply-0");
    await input({ type: "type", text: "The first request counts.", every: 0 });
    await input({ type: "wheel", key: "request-view", dy: -180, precise: true });
    await tap("send-reply");
    await tap("resolve-0");
    const resolved = await capture("reply-resolved");
    assert(shows(resolved, "request-view", "The first request counts."));
    assert.equal(find(resolved, "resolve-0").label, "Reopen");
    assert(!find(resolved, "merge").focusable);
    await tap("review-code-0");
    assert(shows(await screen(), "code-view", "  Effect.retry({"));
    await tap("panel-close-code-" + file);
    await tap("panel-new");
    await tap("surface-link");
    const linked = await capture("linked");
    assert(find(linked, "linked-issue-MON-42"));
    await tap("linked-issue-208");
    await tap("issue-actions");
    const issueMenu = await capture("issue-actions");
    toolbarSpacing(issueMenu, "issue-build-208", "issue-actions");
    assert.deepEqual(find(issueMenu, "issue-actions").rect, find(prMenu, "pr-actions").rect);
    assert.deepEqual(find(issueMenu, "issue-menu").rect, find(prMenu, "pr-menu").rect);
    assert(find(issueMenu, "issue-github"));
    assert(!find(issueMenu, "issue-attach"));
    await tap("issue-ask");
    const issue = await capture("issue");
    assert(shows(issue, "review-comments", "#208"));
    assert(find(issue, "composer-thread-003").focused);
    await attachReview("issue", "explain", "#208");
    await attachReview("issue", "plan", "#208");
    await tap("remove-comment-0");
    assert(!find((await call("tree")).tree.elements, "review-comments"));
    await tap("issue-actions");
    await tap("issue-unlink");
    assert(
      shows(await screen(), "issue-https://github.com/donnes/monodrive/issues/208", "· Unlinked"),
    );
    await tap("issue-actions");
    await tap("issue-relink");
    assert(
      !shows(await screen(), "issue-https://github.com/donnes/monodrive/issues/208", "· Unlinked"),
    );
    await tap("issue-actions");
    await tap("issue-refresh");
    await tap("issue-back");
    assert(find(await screen(), "linked-issue-208"));
    await tap("linked-issue-MON-42");
    await tap("issue-actions");
    assert(find(await capture("linear-actions"), "issue-linear"));
    await tap("issue-linear");
    const linear = await capture("linear");
    assert(shows(linear, "issue-preview", "MON-42"));
    await tap(linear.find((e) => e.key?.startsWith("panel-close-browser-")).key);
    await tap("issue-back");
    await tap("linked-pr-212");
    const related = await capture("related");
    assert(shows(related, "request-view", "#212"));
    assert(!find(related, "merge").focusable);
    assert(
      !find(related, "review-diff"),
      "A related pull request must not show this thread's diff",
    );
    await tap("pr-actions");
    await tap("pr-refresh");
    const refreshed = await screen();
    assert(shows(refreshed, "request-checks-summary", "All checks passed"));
    assert(!find(refreshed, "merge").focusable, "Successful checks still require review");
    console.log(
      "PASS check logs, approval gating, replies, resolve, issue and PR menus, tracker previews and links",
    );

    await tap("right-panel");
    assert.deepEqual(find((await call("tree")).tree.elements, "right-panel").rect, toggle);
    console.log("PASS panel toggle, file disclosure, scope, inline comment and thread isolation");

    await tap("thread-001");
    const approval = await capture("approval");
    assert(find(approval, "decide-accept"));
    assert(find(approval, "needs-you-thread-001"));
    assert(!find(approval, "send"));
    await tap("decide-accept");
    const answered = await capture("answered");
    assert(!find(answered, "needs-you-thread-001"));
    assert(find(answered, "send"));
    assert(shows(answered, "transcript-thread-001", "Ran"));

    await tap("right-panel");
    await tap("surface-diff");
    await tap("open-line-1-old-32");
    const before = await capture("before");
    assert(shows(before, "code-view", "Before"));
    assert(
      shows(before, "code-view", "  return <Outlet />"),
      "Before an insertion, context opens on the original revision",
    );
    assert(!shows(before, "code-view", "  useLastWorkspace()"));
    await tap("panel-tab-diff");
    await tap("open-line-1-new-32");
    const after = await capture("after");
    assert(shows(after, "code-view", "  useLastWorkspace()"));
    assert(!shows(after, "code-view", "Before"));
    await tap("right-panel");
    await tap("thread-details");
    await tap("pull-request");
    const readyToMerge = await capture("merge-ready");
    assert(find(readyToMerge, "merge").focusable);
    await tap("merge");
    const confirmMerge = await capture("merge-confirm");
    assert.deepEqual(
      find(confirmMerge, "merge-actions").rect,
      find(readyToMerge, "merge-actions").rect,
    );
    const [cancelLeft, , cancelWidth, cancelHeight] = find(confirmMerge, "merge-cancel").rect;
    const [confirmLeft, , , confirmHeight] = find(confirmMerge, "merge-confirm").rect;
    assert.deepEqual([cancelHeight, confirmHeight], [28, 28]);
    assert(Math.abs(confirmLeft - cancelLeft - cancelWidth - 4) < 0.02);
    await tap("merge-cancel");
    assert(shows(await screen(), "request-heading", "Open"));
    await tap("merge");
    await tap("merge-confirm");
    const merged = await capture("merged");
    assert(shows(merged, "request-heading", "Merged"));
    assert(!find(merged, "merge"));
    await tap("pr-actions");
    await capture("merged-actions");
    await tap("pr-revert");
    assert(find(await capture("confirm-revert"), "pr-revert-confirm"));
    await tap("pr-revert-confirm");
    const revert = await capture("revert");
    assert(shows(revert, "request-heading", "revert-41"));
    assert(revert.some((e) => e.path.includes("/request-description/") && e.text?.includes("#41")));
    await tap("panel-tab-pull-request");
    assert(shows(await screen(), "request-heading", "Merged"));
    await tap("right-panel");
    console.log("PASS before and after revisions, menu entry, cancel and confirm a fixture merge");

    await tap("thread-002");
    await tap("choice-1");
    await tap("answer");
    const reply = await capture("reply");
    assert(shows(reply, "transcript-thread-002", "Daylight"));
    assert(find(reply, "send"));
    assert(!find(reply, "answer"));
    await tap("right-panel");
    const empty = await capture("no-pull-request");
    assert(!find(empty, "surface-pull-request").focusable);
    await tap("surface-link");
    assert(find(await screen(), "linked-issue-UN-12"));
    await tap("right-panel");

    await tap("new-thread");
    await tap("draft-project");
    await tap("draft-project-project-vorea");
    await tap("draft-workspace");
    await tap("draft-folder");
    await tap("model");
    const models = await capture("models");
    const track = find(models, "model-rail").shadows;
    assert.deepEqual(
      track.map((s) => [s.y, s.spread]),
      [
        [0.5, 0],
        [0, 0.5],
      ],
    );
    const neutral = find(models, "speed").shadows;
    assert.deepEqual(find(models, "effort").shadows, neutral);
    const primary = find(models, "send").shadows;
    for (const layers of [neutral, primary]) {
      assert.deepEqual(
        layers.map((s) => [s.y, s.blur, s.spread]),
        [
          [1, 2, 0],
          [0.5, 0, 0],
          [0, 0, 0.5],
        ],
      );
    }
    assert.deepEqual(primary, neutral);
    assert.deepEqual(neutral.slice(1), track);
    assert(!find(models, "model-menu").clips);
    async function checkOptions(key, choice) {
      await tap(key);
      const options = await capture(key + "-menu");
      assert(find(options, choice)?.focused);
      const [x, y, w, h] = find(options, key + "-menu").rect;
      assert.deepEqual([x, y + h + 6, w, 32], find(models, key).rect);
      await press("Escape");
    }
    await checkOptions("effort", "effort-high");
    await checkOptions("speed", "speed-menu-standard");
    await tap("presets-edit");
    const presets = await capture("presets");
    assert(!find(presets, "presets-editor").clips);
    destructiveButton(presets, "preset-1-delete", 32);
    assert.equal(find(presets, "presets-reset").fill, "#00000000");
    for (const key of ["presets-add", "presets-reset"]) {
      assert.equal(find(presets, key).rect[3], 28, key);
    }
    assert.deepEqual(find(presets, "presets-add").shadows, neutral);
    for (const key of ["preset-1-model", "preset-1-effort", "preset-1-mode"]) {
      const control = find(presets, key);
      assert.equal(control.rect[3], 32, key);
      assert.deepEqual(control.shadows, neutral, key);
    }
    await tap("presets-back");
    await tap("rail-codex");
    await tap("model-gpt-6.3-astra");
    const draft = await capture("draft");
    for (const key of ["draft-project", "draft-workspace", "model", "access", "send"]) {
      assert.equal(find(draft, key).rect[3], 28, key);
    }
    assert.equal(find(draft, "draft-project")?.label, "vorea");
    toolbarSpacing(draft, "draft-project", "draft-workspace");
    assert.equal(find(draft, "draft-workspace")?.label, "Current checkout");
    assert(find(draft, "composer-draft")?.focused);
    function checkMode(elements, mode) {
      const model = find(elements, "model");
      assert.equal(model.label, "Model: GPT-6.3 Astra, High · " + mode);
      const children = elements.filter((e) => e.path.startsWith(model.path + "/"));
      assert.deepEqual(
        children.filter((e) => e.text).map((e) => e.text),
        ["GPT-6.3 Astra", "High"],
      );
      const symbol = find(children, "model-mode-" + mode.toLowerCase());
      assert(children.some((e) => e.path.startsWith(symbol.path + "/") && e.role === "icon"));
    }
    checkMode(draft, "Standard");
    await tap("model");
    await tap("speed");
    await tap("speed-menu-priority");
    await press("Escape");
    checkMode(await capture("draft-fast"), "Fast");
    const message = "Restore the workspace on launch";
    await input({ type: "type", text: message, every: 0 });
    await press("Enter");
    const sent = await capture("sent");
    assert.equal(find(sent, "thread-options").rect[3], find(sent, "thread-details").rect[3]);
    assert.equal(find(sent, "thread-new-1")?.label, message);
    assert(shows(sent, "header-thread-new-1", "vorea"));
    assert(shows(sent, "transcript-thread-new-1", message));
    checkMode(sent, "Fast");

    await tap("Inbox");
    const inbox = await capture("inbox");
    assert(shows(inbox, "page-header", "Inbox"));
    await tap("spaces");
    const spaces = await capture("spaces");
    const trigger = spaces.find((e) => e.path.includes("/spaces/") && e.text === "P");
    const current = spaces.find((e) => e.path.includes("/spaces-menu/") && e.text === "P");
    assert(trigger && current);
    assert.equal(current.rect[0], trigger.rect[0], "The active space must align with its trigger");
    assert(!shows(inbox, "spaces", "W"), "Only the current space belongs in the sidebar footer");
    for (const name of ["Personal", "Work"]) {
      const row = spaces.find((e) => e.path.includes("/spaces-menu/") && e.label === name);
      assert(
        row && shows(spaces, row.key, name[0]),
        name + " tile missing from the space switcher",
      );
    }
    await press("Escape");
    assert(!find((await call("tree")).tree.elements, "spaces-menu"));
    console.log(
      "PASS approval, question, keyboard and hover menus, snooze/wake, new thread, spaces",
    );
    assert(!find(inbox, "gallery"));
    console.log("Fixture Inbox covers grouping only. Check Start thread with a scratch kernel.");
    await tap("thread-003");
    await tap("right-panel");
    await tap("panel-new");
    await tap("surface-link");
    await tap("linked-issue-208");
    await tap("issue-build-208");
    const choices = await capture("build-projects");
    assert(shows(choices, "build-in-project-monodrive", "Suggested"));
    await press("Escape");
    assert(!find(await screen(), "thread-new-2"), "Dismissing Build must not start a thread");
    await tap("issue-build-208");
    await tap("build-in-project-monodrive");
    const built = await capture("build-github");
    assert.equal(headerProject(built), "monodrive");
    assert(find(built, "linked-issue-208"));
    assert(!find(built, "linked-issue-MON-42"));
    const buildDraft = find(built, "composer-thread-new-2").text;
    assert(buildDraft?.includes("https://github.com/donnes/monodrive/issues/208"));
    assert(!shows(built, "transcript-thread-new-2", buildDraft), "Build opens an unsent message");
    await tap("composer-thread-new-2");
    await press("End");
    await type(" Include tests.");
    const edited = find(await screen(), "composer-thread-new-2").text;
    assert(edited.includes("Include tests."));
    await tap("thread-003");
    await tap("issue-back");
    await tap("linked-issue-MON-42");
    await tap("issue-build-MON-42");
    await tap("build-in-project-vorea");
    const custom = await capture("build-linear");
    assert.equal(headerProject(custom), "vorea");
    assert(find(custom, "linked-issue-MON-42"));
    assert(!find(custom, "linked-issue-208"));
    await tap("thread-new-2");
    const returned = await screen();
    assert(
      find(returned, "linked-issue-208"),
      "The new thread retains its own issue across visits",
    );
    assert.equal(find(returned, "composer-thread-new-2").text, edited);
    await tap("send");
    const afterBuild = await screen();
    const bubble = find(afterBuild, "user-bubble-sent-thread-new-2-1");
    assert(bubble);
    const rendered = afterBuild.find((e) => e.path.startsWith(bubble.path + "/") && e.text);
    assert.equal(rendered.text.replace(/[\u2066-\u2069]/gu, ""), edited.replace("\n", " "));
    await tap("thread-new-3");
    await tap("thread-new-2");
    assert(!find(await screen(), "composer-thread-new-2").text, "Sending clears the Build draft");
    await tap("linked-issue-208");
    await tap("issue-actions");
    await tap("issue-unlink");
    await tap("issue-back");
    assert(!find(await screen(), "linked-issue-208"));
    await tap("thread-003");
    await tap("issue-back");
    assert(find(await screen(), "linked-issue-208"), "Unlink only affects the selected thread");
    console.log(
      "PASS GitHub and Linear Build, project suggestion, cancellation, override and separate issue links",
    );
  },
  display.env,
);
