const { box, button, col, icon, label, avatar, row } = require("./view");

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

function note(comment, now) {
  const author = comment.author?.name || comment.author?.login || "Unknown";
  const minutes = Math.floor((Date.parse(now) - Date.parse(comment.createdAt)) / 60000);
  const age =
    minutes < 1
      ? "Now"
      : minutes < 60
        ? minutes + "m"
        : minutes < 1440
          ? Math.floor(minutes / 60) + "h"
          : Math.floor(minutes / 1440) + "d";
  const verdict =
    comment.reviewState === "APPROVED"
      ? label("Approved", "meta", { color: "status-success" })
      : comment.reviewState === "CHANGES_REQUESTED"
        ? label("Changes requested", "meta", { color: "status-danger" })
        : null;
  return row({ key: comment.id, w: "full", gap: 10, shrink: false, align: "start" }, [
    avatar(author, comment.author?.login === "donnes" ? "blue" : "violet", 20),
    col({ grow: 1, minW: 0, gap: 4 }, [
      row({ gap: 8, align: "center", h: 20 }, [
        label(author, "control", { color: "text-strong", weight: 500 }),
        verdict,
        label(age, "meta"),
      ]),
      comment.body
        ? label(comment.body, "body", { w: "full", wrap: true, selectable: true })
        : null,
    ]),
  ]);
}

function empty(symbol, title, action) {
  return col({ w: "full", grow: 1, minH: 0, gap: 12, center: true }, [
    icon(symbol, "icon-weak", 22),
    label(title, "body"),
    action,
  ]);
}

function divider() {
  return box({ w: "full", h: 1, shrink: false, fill: "border-weak" });
}

module.exports = { attach, note, empty, divider };
