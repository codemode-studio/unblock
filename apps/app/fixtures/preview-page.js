const { hex, row, col, box, text } = require("@rune/ui");
const ui = require("./view");

const colors = {
  linen: hex("#F6F3EE"),
  sand: hex("#E6DED2"),
  light: hex("#DCCFC0"),
  sage: hex("#D8E0D9"),
  tan: hex("#CDBFAB"),
  ink: hex("#161616"),
  brown: hex("#6B6258"),
  clay: hex("#E8603C"),
  white: hex("#FFFFFF"),
};
function copy(value, size, color = "ink", weight = 400) {
  return text(value, { size, lineHeight: size + 6, color: colors[color], weight });
}
function link(key, title, onPress, children, style = {}) {
  return row(
    {
      key: "page-" + key,
      label: title,
      focusable: true,
      role: "button",
      align: "center",
      onPress,
      ...style,
    },
    children,
  );
}

function vorea({ state, url, go, width }) {
  const items = [
    ["Leggings", "Legging Flare Move", "legging-flare-move", "161,40", "189,90"],
    ["Tops", "Top Flex", "top-flex", "101,90", "119,90"],
    ["Acessórios", "Meia Move", "meia-move", "33,90", "39,90"],
  ];
  const [category, name, slug, price, compare] =
    items.find((item) => url.endsWith(item[2])) ?? items[0];
  const wide = width > 760;
  const artWidth = wide ? Math.min(460, width * 0.46) : Math.floor(width * 0.43);
  const artHeight = Math.round(artWidth * 1.35);
  const destination = "http://localhost:3000/";
  if (url !== destination && !url.endsWith("/produtos/" + slug)) return;
  const swatches = ["sand", "sage", "light"];
  const choose = state.color || "sand";
  return col({ w: "full", grow: 1, minH: 0, scrollY: true, fill: colors.linen }, [
    row(
      {
        w: "full",
        px: width < 410 ? 12 : 20,
        h: 52,
        gap: width < 410 ? 12 : 18,
        align: "center",
        shrink: false,
      },
      [
        link("home", "Vorea", () => go(destination), [copy("V O R E A", 15, "ink", 700)]),
        box({ grow: 1 }),
        ...items.map(([title, , ,], i) =>
          link("category-" + i, title, () => go(destination + "produtos/" + items[i][2]), [
            copy(title, 12, category === title ? "ink" : "brown", category === title ? 600 : 400),
          ]),
        ),
      ],
    ),
    box({ w: "full", h: 1, fill: colors.sand, shrink: false }),
    row(
      {
        w: "full",
        px: width < 410 ? 12 : 20,
        py: 24,
        gap: width < 410 ? 12 : 20,
        align: "start",
        shrink: false,
      },
      [
        col({ w: artWidth, shrink: false, gap: 8 }, [
          box({
            key: "product",
            w: artWidth,
            h: artHeight,
            fill: colors[choose],
            gradient: [colors[choose], colors.tan],
            angle: 160,
            radius: 6,
          }),
          row(
            { w: "full", gap: 6 },
            swatches.map((color, i) =>
              link(
                "swatch-" + i,
                ["Areia", "Verde", "Bege"][i],
                () => {
                  state.color = color;
                },
                [],
                {
                  w: 34,
                  h: 42,
                  fill: colors[color],
                  radius: 4,
                  border: colors[color === choose ? "ink" : color],
                  borderWidth: 1,
                },
              ),
            ),
          ),
        ]),
        col({ grow: 1, minW: 0, gap: 12 }, [
          copy("VOREA   /   " + category.toUpperCase(), 11, "brown", 500),
          text(name, {
            size: wide ? 28 : 20,
            lineHeight: wide ? 36 : 25,
            color: colors.ink,
            weight: 600,
            wrap: true,
          }),
          copy("R$ " + price, 18, "ink", 600),
          copy("De R$ " + compare, 12, "brown"),
          box({ h: 4 }),
          copy("Tamanho", 12, "brown", 500),
          row(
            { gap: 8 },
            ["P", "M", "G"].map((size) => {
              const selected = (state.size || "M") === size;
              return link(
                "size-" + size,
                size,
                () => {
                  state.size = size;
                  state.bag = false;
                },
                [copy(size, 13, selected ? "white" : "ink", 500)],
                {
                  w: 35,
                  h: 34,
                  center: true,
                  fill: colors[selected ? "ink" : "linen"],
                  radius: 4,
                  border: colors[selected ? "ink" : "tan"],
                  borderWidth: 1,
                },
              );
            }),
          ),
          box({ h: 2 }),
          link(
            "bag",
            "Adicionar à sacola",
            () => {
              state.bag = !state.bag;
            },
            [
              copy(
                state.bag ? "Na sacola · " + (state.size || "M") : "Adicionar à sacola",
                13,
                "white",
                600,
              ),
            ],
            { w: "full", h: 40, center: true, fill: colors.clay, radius: 5 },
          ),
        ]),
      ],
    ),
  ]);
}

function monodrive({ url, go, width }) {
  const root = "http://localhost:5173/";
  const updates = url === root + "releases";
  if (url !== root && !updates) return;
  return col({ w: "full", grow: 1, minH: 0, fill: "bg-base", scrollY: true }, [
    row({ w: "full", shrink: false, align: "center", h: 62, px: 20, gap: 8 }, [
      ui.image({ src: "/home/donnes/Work/donnes/monodrive/public/favicon.png", size: 24 }),
      link("home", "Monodrive", () => go(root), [ui.label("Monodrive", "card")]),
      box({ grow: 1 }),
      link("releases", "Release notes", () => go(root + "releases"), [
        ui.label("Release notes", "body", { color: updates ? "text-strong" : "text-weak" }),
      ]),
    ]),
    box({ w: "full", h: 1, fill: "border-base" }),
    col({ w: "full", align: "center", py: 44, px: 20, gap: 17 }, [
      ui.image({ src: "/home/donnes/Work/donnes/monodrive/public/favicon.png", size: 64 }),
      text(updates ? "Release notes" : "One place for your files.", {
        size: width < 500 ? 24 : 30,
        lineHeight: 36,
        color: "text-strong",
        weight: 600,
      }),
      ui.label(
        updates ? "0.7.2   ·   December 11" : "Your local folders and cloud drives together.",
        "body",
        { color: "text-weak" },
      ),
      updates
        ? col(
            { gap: 18, w: "full", maxW: 380, py: 16 },
            [
              "Native Linux package for Arch",
              "Faster loading for recent folders",
              "Keep the selected drive after a restart",
            ].map((value) =>
              row({ align: "center", gap: 10 }, [
                ui.icon("check", "status-success", 16),
                ui.label(value, "body", { wrap: true }),
              ]),
            ),
          )
        : ui.button({
            key: "page-new",
            title: "What’s new in 0.7.2",
            primary: true,
            onPress: () => go(root + "releases"),
          }),
    ]),
  ]);
}

function issuePage(issue) {
  return col(
    { key: "issue-preview", w: "full", grow: 1, minH: 0, scrollY: true, pad: 20, gap: 16 },
    [
      row({ align: "center", gap: 10 }, [
        ui.icon(issue.tracker, "text-strong", 20),
        ui.label(issue.scope, "card", { truncate: true, minW: 0 }),
        ui.label(issue.displayKey, "reference"),
      ]),
      ui.label(issue.title, "title", { wrap: true, selectable: true }),
      ui.label(issue.state.name, "control"),
      ui.label(issue.body, "body", { wrap: true, selectable: true }),
      ...issue.comments.map((comment) =>
        col({ gap: 6, shrink: false }, [
          ui.label(comment.author?.name || comment.author?.login || "Unknown", "card"),
          ui.label(comment.body, "body", { wrap: true, selectable: true }),
        ]),
      ),
    ],
  );
}

function pullRequest(request) {
  const repo = request.url.split("/").slice(3, 5).join(" / ");
  return col(
    { key: "github-preview", w: "full", grow: 1, minH: 0, scrollY: true, pad: 20, gap: 20 },
    [
      row({ align: "center", gap: 10 }, [
        ui.icon("github", "text-strong", 20),
        ui.label(repo, "card"),
      ]),
      ui.label(request.title + " #" + request.number, "title", { wrap: true, selectable: true }),
      row({ align: "center", gap: 8 }, [
        ui.icon(
          request.state === "merged" ? "merge" : "pull-request",
          request.state === "merged" ? "text-interactive" : "status-success",
          16,
        ),
        ui.label(request.headBranch + " → " + request.baseBranch, "reference", { truncate: true }),
      ]),
      ui.label(request.body, "body", { wrap: true, selectable: true }),
      ...request.reviewThreads.flatMap((thread) =>
        thread.comments.map((comment) =>
          col({ gap: 6, shrink: false }, [
            ui.label(thread.path, "reference", { truncate: true }),
            ui.label(comment.author?.login ?? "Reviewer", "card"),
            ui.label(comment.body, "body", { wrap: true, selectable: true }),
          ]),
        ),
      ),
    ],
  );
}

module.exports = (input, reviews) => {
  const url = input.url.replace("127.0.0.1", "localhost").replace(/^(https?:\/\/[^/]+)$/, "$1/");
  if (url.startsWith("http://localhost:3000/")) return vorea({ ...input, url });
  if (url.startsWith("http://localhost:5173/")) return monodrive({ ...input, url });
  for (const entry of Object.values(reviews)) {
    if (entry.pullRequest?.url === url) return pullRequest(entry.pullRequest);
    const issue = entry.issues.find((item) => item.url === url);
    if (issue) return issuePage(issue);
  }
};
