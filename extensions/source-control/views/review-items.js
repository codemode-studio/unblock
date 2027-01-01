const {
  box,
  button,
  col,
  dialogActions,
  disclosureTitle,
  divider,
  emptyState,
  icon,
  iconButton,
  input: textInput,
  label,
  chip,
  menuLayout,
  radius,
  avatar,
  markdown: richText,
  row,
  segments,
  textarea,
} = require("./view");

function attach(input, key, item) {
  const existing = input.comments.findIndex((comment) => comment.url === item.url);
  const added = existing >= 0;
  return button({
    key,
    title: added ? "Remove from composer" : "Add to composer",
    symbol: input.width < 448 ? "attach" : undefined,
    selected: added,
    compact: true,
    onPress: () => {
      if (added) input.comments.splice(existing, 1);
      else input.comments.push(item);
    },
  });
}

function age(iso, nowIso) {
  const elapsed = (nowIso ? Date.parse(nowIso) : Date.now()) - Date.parse(iso);
  if (!Number.isFinite(elapsed)) return "";
  if (elapsed < 60000) return "Now";
  const minutes = Math.floor(elapsed / 60000);
  if (minutes < 60) return minutes + "m ago";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h ago";
  return Math.floor(minutes / 1440) + "d ago";
}

const trackerOf = (host) =>
  /gitlab/i.test(host ?? "") ? "gitlab" : /linear\.app/i.test(host ?? "") ? "linear" : "github";

function referenceParts(symbol, scope, name) {
  return [
    icon(symbol, "icon-base", 14),
    scope ? label(scope, "reference", { color: "text-weak", truncate: true, minW: 0 }) : null,
    label(name, "reference", { color: "text-interactive", shrink: false }),
    icon("open-file", "icon-weak", 12),
  ];
}

const referenceBox = { minW: 0, shrink: true, h: 24, px: 4, gap: 6, radius: radius.md };

function folderFor(projectId, input, cwd) {
  if (!projectId) return cwd;
  const project = input.projects?.find((each) => each.id === projectId);
  return project?.workspaceRoot ?? (input.thread?.projectId === projectId ? cwd : undefined);
}

function repositoryOf(url) {
  const found = /^https?:\/\/[^/]+\/(.+?)\/(?:-\/)?(?:pull|pulls|merge_requests|issues)\/\d+/.exec(
    url ?? "",
  );
  return found ? found[1] : null;
}

function hostOf(url) {
  const found = /^https?:\/\/([^/]+)\//.exec(url ?? "");
  return found ? found[1].toLowerCase() : null;
}

function sameRepository(a, b) {
  const repo = repositoryOf(a);
  return !!repo && hostOf(a) === hostOf(b) && repo.toLowerCase() === repositoryOf(b)?.toLowerCase();
}

function itemTab(kind, item) {
  const {
    url,
    key,
    displayKey,
    title,
    repository,
    host,
    state,
    source,
    viaIssue,
    projectId,
    author,
    updatedAt,
    labels,
    checks,
    review,
    commentCount,
  } = item;
  const number =
    item.number ??
    (Number(/\/(?:pull|pulls|merge_requests|issues)\/(\d+)/.exec(url)?.[1]) || undefined);
  return {
    kind,
    id: (kind === "issue" ? "issue-" : "request-") + url,
    title: displayKey || (number ? "#" + number : key || title),
    url,
    link: {
      title,
      number,
      key,
      displayKey,
      repository,
      host,
      state,
      source,
      viaIssue,
      projectId,
      author,
      updatedAt,
      labels,
      checks,
      review,
      commentCount,
    },
  };
}

/** The tab a pressed link opens. The window decides by the person's settings what becomes of it. */
function linkTarget(href) {
  const found =
    /^(https?:\/\/([a-z0-9.-]+(?::\d+)?)\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/([1-9]\d*))\/?(?:[?#].*)?$/i.exec(
      href,
    );
  if (!found) return { kind: "browser", url: href, follows: true };
  const [, url, host, repository, kind, number] = found;
  const tab = itemTab(kind === "issues" ? "issue" : "pull-request", {
    url,
    host,
    repository,
    number: Number(number),
    key: number,
    displayKey: "#" + number,
  });
  return { ...tab, follows: true };
}

function markdown(key, text, width, open) {
  if (!text) return null;
  return richText({
    id: "review-" + key,
    text,
    selectable: true,
    webOnly: true,
    onLink: open ? ({ href }) => open(linkTarget(href)) : undefined,
    onOpenHere: open ? ({ href }) => open({ ...linkTarget(href), here: true }) : undefined,
    maxWidth: width == null ? undefined : Math.max(1, width),
  });
}

function section({ key, title, open, toggle, trailing = [] }) {
  return row({ w: "full", h: 28, align: "center", gap: 8, shrink: false }, [
    row(
      {
        key,
        role: "button",
        label: title,
        focusable: true,
        h: 26,
        minW: 0,
        shrink: true,
        align: "center",
        radius: radius.sm,
        hoverGroup: true,
        hoverTransition: 0.075,
        onPress: toggle,
      },
      [
        disclosureTitle(
          label(title, "section", { truncate: true, hoverGroupColor: "text-strong" }),
          open,
        ),
      ],
    ),
    box({ grow: 1 }),
    ...trailing,
  ]);
}

function labelDot(color) {
  const hex = /^#?([\da-f]{6})$/i.exec(color ?? "")?.[1];
  return box({
    w: 8,
    h: 8,
    shrink: false,
    radius: 4,
    fill: hex ? "#" + hex : "text-weaker",
    border: "border-strong",
    borderWidth: 0.5,
  });
}

function labelChip(key, name, color) {
  return chip({ key, text: name, leading: labelDot(color), tone: "subtle", truncate: true });
}

function note(comment, { now, width, open, picture }) {
  const author =
    typeof comment.author === "string"
      ? comment.author
      : comment.author?.login || comment.author?.name || "Unknown";
  const key = comment.id || comment.url || author + "-" + comment.createdAt;
  const verdict =
    comment.reviewState === "APPROVED"
      ? label("Approved", "meta", { color: "status-success", shrink: false })
      : comment.reviewState === "CHANGES_REQUESTED"
        ? label("Changes requested", "meta", { color: "status-danger", shrink: false })
        : null;
  return col(
    {
      key,
      w: "full",
      shrink: false,
      clip: true,
      radius: radius.lg,
      border: "border-base",
      borderWidth: 0.5,
    },
    [
      row({ w: "full", h: 34, px: 12, gap: 7, align: "center", fill: "bg-weak" }, [
        avatar(author, "violet", 16, { src: picture?.(comment.author) }),
        label(author, "control", { color: "text-strong", weight: 500, minW: 0, truncate: true }),
        label(age(comment.createdAt, now), "meta", { shrink: false }),
        verdict,
      ]),
      comment.body
        ? col({ w: "full", pad: 12 }, [
            markdown(key, comment.body, width == null ? undefined : width - 26, open),
          ])
        : null,
    ],
  );
}

function skeletonBar(key, w, h = 12) {
  return box({
    key,
    w,
    h,
    radius: radius.md,
    fill: "surface-hover",
    shrink: false,
  });
}

function menuSkeleton(prefix, dot) {
  return [96, 64, 120, 80].map((width, index) =>
    row(
      {
        key: prefix + "-sk-" + index,
        w: "full",
        h: 32,
        px: menuLayout.rowPad,
        gap: menuLayout.gap,
        align: "center",
        shrink: false,
      },
      [
        row({ w: menuLayout.lead, center: true, shrink: false }, [
          box({ w: dot, h: dot, radius: dot / 2, fill: "surface-hover" }),
        ]),
        skeletonBar(prefix + "-sk-name-" + index, width, 10),
      ],
    ),
  );
}

function loadingSkeleton(prefix, kind = "issue") {
  const metaRow = row({ key: prefix + "-sk-meta", w: "full", gap: 8, align: "center" }, [
    skeletonBar(prefix + "-sk-m1", 68, 12),
    skeletonBar(prefix + "-sk-m2", 120, 12),
    skeletonBar(prefix + "-sk-m3", 56, 12),
  ]);
  const tabsRow =
    kind === "pull-request"
      ? col({ key: prefix + "-sk-tabs", w: "full", gap: 10, shrink: false }, [
          divider(),
          row({ w: "full", gap: 16, align: "center" }, [
            skeletonBar(prefix + "-sk-t1", 64, 14),
            skeletonBar(prefix + "-sk-t2", 56, 14),
            skeletonBar(prefix + "-sk-t3", 44, 14),
            skeletonBar(prefix + "-sk-t4", 58, 14),
          ]),
          divider(),
        ])
      : null;
  return col({ key: prefix + "-skeleton", w: "full", gap: 14, pt: 4, shrink: false }, [
    metaRow,
    tabsRow,
    col({ key: prefix + "-sk-body", w: "full", gap: 8, shrink: false }, [
      skeletonBar(prefix + "-sk-h1", 84, 11),
      skeletonBar(prefix + "-sk-b1", "full", 12),
      skeletonBar(prefix + "-sk-b2", "full", 12),
      skeletonBar(prefix + "-sk-b3", 220, 12),
    ]),
    col(
      {
        key: prefix + "-sk-card",
        w: "full",
        pad: 12,
        gap: 8,
        radius: radius.lg,
        fill: "bg-weak",
        border: "border-base",
        borderWidth: 0.5,
        shrink: false,
      },
      [
        row({ w: "full", gap: 8, align: "center" }, [
          skeletonBar(prefix + "-sk-c1", 96, 12),
          skeletonBar(prefix + "-sk-c2", 48, 11),
        ]),
        skeletonBar(prefix + "-sk-c3", "full", 11),
        skeletonBar(prefix + "-sk-c4", 180, 11),
      ],
    ),
  ]);
}

function empty(symbol, title, action) {
  return emptyState({ symbol, title, action });
}

const noEdits = () => ({ title: null, body: null, preview: false });

function editor(key, { busy, valid, close, save }, children) {
  return col({ key, w: "full", gap: 8, shrink: false }, [
    ...children,
    dialogActions([
      button({
        key: key + "-cancel",
        title: "Cancel",
        compact: true,
        quiet: true,
        disabled: busy,
        onPress: close,
      }),
      button({
        key: key + "-save",
        title: "Save",
        compact: true,
        primary: true,
        disabled: busy || !valid,
        onPress: save,
      }),
    ]),
  ]);
}

function editTrigger(key, title, busy, onPress) {
  return iconButton({ key, title, symbol: "rename", onPress: busy ? undefined : onPress });
}

function titleRow({ key, field, name, title, edits, busy, update }) {
  if (edits.title === null)
    return row({ w: "full", gap: 8, align: "start", shrink: false }, [
      label(title, "title", { grow: 1, minW: 0, wrap: true, selectable: true }),
      update
        ? editTrigger(key + "-start", "Edit title", busy, () => {
            edits.title = title;
          })
        : null,
    ]);
  const close = () => {
    edits.title = null;
  };
  const save = () => {
    const next = edits.title.trim();
    if (busy || !next) return;
    if (next === title) close();
    else update?.({ title: next }, close);
  };
  return editor(key, { busy, valid: !!update && !!edits.title.trim(), close, save }, [
    textInput({
      key: key + "-field",
      id: field,
      name,
      placeholder: name,
      initial: edits.title,
      autoFocus: true,
      transient: true,
      keepText: true,
      disabled: busy,
      onChange: ({ text }) => {
        edits.title = text;
      },
      onSubmit: save,
      onEscape: close,
    }),
  ]);
}

function bodyEditor({ key, field, name, placeholder, body, edits, busy, width, open, update }) {
  const close = () => {
    edits.body = null;
    edits.preview = false;
  };
  const save = () => {
    if (busy) return;
    if (edits.body === body) close();
    else update?.({ body: edits.body }, close);
  };
  return editor(key, { busy, valid: !!update, close, save }, [
    row({ shrink: false }, [
      segments(
        [
          { key: "write", title: "Write" },
          { key: "preview", title: "Preview" },
        ],
        edits.preview ? "preview" : "write",
        (mode) => {
          edits.preview = mode === "preview";
        },
        key + "-mode",
        true,
      ),
    ]),
    edits.preview
      ? col(
          {
            key: key + "-preview",
            w: "full",
            minH: 160,
            px: 12,
            py: 10,
            shrink: false,
            radius: radius.lg,
            border: "border-base",
            borderWidth: 0.5,
          },
          [
            edits.body.trim()
              ? markdown(field + "-preview", edits.body, width - 24, open)
              : label("No description", "body", { color: "text-weaker" }),
          ],
        )
      : textarea({
          key: key + "-field",
          id: field,
          name,
          placeholder,
          initial: edits.body,
          autoFocus: true,
          transient: true,
          keepText: true,
          breakOnReturn: true,
          minH: 160,
          maxLines: 16,
          disabled: busy,
          onChange: ({ text }) => {
            edits.body = text;
          },
          onSubmit: save,
        }),
  ]);
}

module.exports = {
  age,
  attach,
  bodyEditor,
  divider,
  editTrigger,
  empty,
  folderFor,
  hostOf,
  labelChip,
  labelDot,
  loadingSkeleton,
  menuSkeleton,
  repositoryOf,
  sameRepository,
  section,
  skeletonBar,
  itemTab,
  linkTarget,
  markdown,
  noEdits,
  note,
  referenceBox,
  referenceParts,
  titleRow,
  trackerOf,
};
