use rune::{Icon, icon};
use rune_psychoscript::HostNode;

static ICONS: &[Icon] = &[
    Icon::svg("steer", include_str!("../icons/steer.svg")),
    Icon::svg("queue", include_str!("../icons/queue.svg")),
    Icon::svg("sort", include_str!("../icons/sort.svg")),
    Icon::svg("filter", include_str!("../icons/filter.svg")),
    Icon::svg("accept-edits", include_str!("../icons/accept-edits.svg")),
    Icon::svg("ask", include_str!("../icons/ask.svg")),
    Icon::svg("check", include_str!("../icons/check.svg")),
    Icon::svg("full-access", include_str!("../icons/full-access.svg")),
    Icon::svg("mode", include_str!("../icons/mode.svg")),
    Icon::svg("preset", include_str!("../icons/preset.svg")),
    Icon::svg("fast", include_str!("../icons/fast.svg")),
    Icon::svg("ultrafast", include_str!("../icons/ultrafast.svg")),
    Icon::svg("ultracode", include_str!("../icons/ultracode.svg")),
    Icon::svg("grip", include_str!("../icons/grip.svg")),
    Icon::svg("hash", include_str!("../icons/hash.svg")),
    Icon::svg("extensions", include_str!("../icons/extensions.svg")),
    Icon::svg(
        "opencode",
        include_str!("../../../assets/providers/opencode.svg"),
    ),
    Icon::svg("codex", include_str!("../../../assets/providers/codex.svg")),
    Icon::svg(
        "grokBuild",
        include_str!("../../../assets/providers/grok-build.svg"),
    ),
    Icon::svg(
        "gemini",
        include_str!("../../../assets/providers/gemini.svg"),
    ),
    Icon::svg("goose", include_str!("../../../assets/providers/goose.svg")),
    Icon::svg("qwen", include_str!("../../../assets/providers/qwen.svg")),
    Icon::svg("kimi", include_str!("../../../assets/providers/kimi.svg")),
    Icon::svg(
        "mistral-vibe",
        include_str!("../../../assets/providers/mistral-vibe.svg"),
    ),
    Icon::svg(
        "auggie",
        include_str!("../../../assets/providers/auggie.svg"),
    ),
    Icon::svg(
        "copilot",
        include_str!("../../../assets/providers/copilot.svg"),
    ),
    Icon::svg("kiro", include_str!("../../../assets/providers/kiro.svg")),
    Icon::svg("fx", include_str!("../../../assets/providers/fx.svg")),
    Icon::svg("pi", include_str!("../../../assets/providers/pi.svg")),
    Icon::svg("muse", include_str!("../../../assets/providers/muse.svg")),
    Icon::svg(
        "ollama",
        include_str!("../../../assets/providers/ollama.svg"),
    ),
    Icon::svg(
        "openrouter",
        include_str!("../../../assets/providers/openrouter.svg"),
    ),
    Icon::svg("acp", include_str!("../../../assets/providers/acp.svg")),
    Icon::svg("unread", include_str!("../icons/unread.svg")),
    Icon::svg("agent", include_str!("../icons/agent.svg")),
    Icon::svg("close", include_str!("../icons/close.svg")),
    Icon::svg("expand", include_str!("../icons/expand.svg")),
    Icon::svg("restore", include_str!("../icons/restore.svg")),
    Icon::svg("grid", include_str!("../icons/grid.svg")),
    Icon::svg("globe", include_str!("../icons/globe.svg")),
    Icon::svg("link", include_str!("../icons/link.svg")),
    Icon::svg("phone", include_str!("../icons/phone.svg")),
    Icon::svg("comment", include_str!("../icons/comment.svg")),
    Icon::svg("commit", include_str!("../icons/commit.svg")),
    Icon::svg("copy", include_str!("../icons/copy.svg")),
    Icon::svg("delete", include_str!("../icons/delete.svg")),
    Icon::svg("diff", include_str!("../icons/diff.svg")),
    Icon::svg("find", include_str!("../icons/find.svg")),
    Icon::svg("handoff", include_str!("../icons/handoff.svg")),
    Icon::svg("laptop", include_str!("../icons/laptop.svg")),
    Icon::svg("merge", include_str!("../icons/merge.svg")),
    Icon::svg("move", include_str!("../icons/move.svg")),
    Icon::svg("passed", include_str!("../icons/passed.svg")),
    Icon::svg("pin", include_str!("../icons/pin.svg")),
    Icon::svg("issue", include_str!("../icons/issue.svg")),
    Icon::svg("issue-closed", include_str!("../icons/issue-closed.svg")),
    Icon::svg("pull-request", include_str!("../icons/pull-request.svg")),
    Icon::svg("regenerate", include_str!("../icons/regenerate.svg")),
    Icon::svg("rename", include_str!("../icons/rename.svg")),
    Icon::svg("theme", include_str!("../icons/theme.svg")),
    Icon::svg("thought", include_str!("../icons/thought.svg")),
    Icon::svg("account", include_str!("../icons/account.svg")),
    Icon::svg("settings", include_str!("../icons/settings.svg")),
    Icon::svg("bell", include_str!("../icons/bell.svg")),
    Icon::svg("keyboard", include_str!("../icons/keyboard.svg")),
    Icon::svg("terminal", include_str!("../icons/terminal.svg")),
    Icon::svg("access", include_str!("../icons/access.svg")),
    Icon::svg("attach", include_str!("../icons/attach.svg")),
    Icon::svg("context", include_str!("../icons/context.svg")),
    Icon::svg("done", include_str!("../icons/done.svg")),
    Icon::svg("failed", include_str!("../icons/failed.svg")),
    Icon::svg("send", include_str!("../icons/send.svg")),
    Icon::svg("arrow-down", include_str!("../icons/arrow-down.svg")),
    Icon::svg("attention", include_str!("../icons/attention.svg")),
    Icon::svg("automations", include_str!("../icons/automations.svg")),
    Icon::svg("branch", include_str!("../icons/branch.svg")),
    Icon::svg("clock", include_str!("../icons/clock.svg")),
    Icon::svg("compose", include_str!("../icons/compose.svg")),
    Icon::svg("details", include_str!("../icons/details.svg")),
    Icon::svg("down", include_str!("../icons/down.svg")),
    Icon::svg("up", include_str!("../icons/up.svg")),
    Icon::svg("eye", include_str!("../icons/eye.svg")),
    Icon::svg("file", include_str!("../icons/file.svg")),
    Icon::svg("code", include_str!("../icons/code.svg")),
    Icon::svg("image", include_str!("../icons/image.svg")),
    Icon::svg("markdown", include_str!("../icons/markdown.svg")),
    Icon::svg("collapse-all", include_str!("../icons/collapse-all.svg")),
    Icon::svg("left", include_str!("../icons/left.svg")),
    Icon::svg("reload", include_str!("../icons/reload.svg")),
    Icon::svg("info", include_str!("../icons/info.svg")),
    Icon::svg("book", include_str!("../icons/book.svg")),
    Icon::svg("hammer", include_str!("../icons/hammer.svg")),
    Icon::svg("revert", include_str!("../icons/revert.svg")),
    Icon::svg("open-file", include_str!("../icons/open-file.svg")),
    Icon::svg("lock", include_str!("../icons/lock.svg")),
    Icon::svg("forward", include_str!("../icons/forward.svg")),
    Icon::svg("github", include_str!("../../../assets/brands/github.svg")),
    Icon::svg("gitlab", include_str!("../../../assets/brands/gitlab.svg")),
    Icon::svg("jira", include_str!("../../../assets/brands/jira.svg")),
    Icon::svg("linear", include_str!("../../../assets/brands/linear.svg")),
    Icon::svg("t3code", include_str!("../../../assets/brands/t3code.svg")),
    Icon::svg("play", include_str!("../icons/play.svg")),
    Icon::svg("pause", include_str!("../icons/pause.svg")),
    Icon::svg("audio", include_str!("../icons/audio.svg")),
    Icon::svg("test", include_str!("../icons/test.svg")),
    Icon::svg("folder", include_str!("../icons/folder.svg")),
    Icon::svg("group", include_str!("../icons/group.svg")),
    Icon::svg("inbox", include_str!("../icons/inbox.svg")),
    Icon::svg("machines", include_str!("../icons/machines.svg")),
    Icon::svg("more", include_str!("../icons/more.svg")),
    Icon::svg("panel", include_str!("../icons/panel.svg")),
    Icon::svg("plus", include_str!("../icons/plus.svg")),
    Icon::svg("right", include_str!("../icons/right.svg")),
    Icon::svg("search", include_str!("../icons/search.svg")),
    Icon::svg("settled", include_str!("../icons/settled.svg")),
    Icon::svg("sidebar", include_str!("../icons/sidebar.svg")),
    Icon::svg("snoozed", include_str!("../icons/snoozed.svg")),
    Icon::svg("update", include_str!("../icons/update.svg")),
    Icon::svg("usage", include_str!("../icons/usage.svg")),
    Icon::svg("gauge", include_str!("../icons/gauge.svg")),
    Icon::svg("working", include_str!("../icons/working.svg")),
    Icon::svg(
        "claude",
        include_str!("../../../assets/providers/claude.svg"),
    ),
];

pub fn icon_names() -> impl Iterator<Item = &'static str> {
    ICONS.iter().map(|icon| icon.name)
}

pub fn render(name: &str, size: f32, color: rune::Color) -> Option<rune::El> {
    ICONS
        .iter()
        .find(|glyph| glyph.name == name)
        .map(|glyph| icon(glyph, size).color(color))
}

pub fn node() -> HostNode {
    HostNode::new("icon", |args| {
        let name = args.string("name").ok_or("Missing icon name")?;
        let glyph = ICONS
            .iter()
            .find(|icon| icon.name == name)
            .or_else(|| {
                args.string("fallback")
                    .and_then(|name| ICONS.iter().find(|icon| icon.name == name))
            })
            .ok_or_else(|| format!("Unknown icon {name}"))?;
        let size = args.number("size").ok_or("Missing icon size")? as f32;
        if !size.is_finite() || size <= 0. {
            return Err("Invalid icon size".into());
        }
        let color = args
            .string("color")
            .and_then(|name| args.palette(name))
            .ok_or("Unknown icon color")?;
        Ok(icon(glyph, size).color(color))
    })
    .props(|key| matches!(key, "name" | "size" | "color" | "fallback"))
}
