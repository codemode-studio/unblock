const rpc = require("./rpc");
const ui = require("./view");
const { icon, iconButton, label, menu, menuItem, radius, row } = ui;

/**
 * A browser's or, with `site`, a site's icon from the folder its answer named, or what stands in for
 * it. A `dark` one lies on something light.
 */
function signInIcon(file, folder, size, { site, dark } = {}) {
  const none = site
    ? row({ w: size, h: size, center: true, radius: radius.sm, fill: "surface-3" }, [
        label(site[0].toUpperCase(), "count", { size: 10, lineHeight: 12, color: "text-weak" }),
      ])
    : icon("globe", "icon-weak", size);
  const image = (side) => ui.image({ src: file, cwd: folder, size: side, radius: 0 }, []);
  return row(
    {
      w: size,
      h: size,
      center: true,
      shrink: false,
      ...(file && dark ? { radius: radius.sm, fill: "avatar-text" } : {}),
    },
    [file ? image(dark ? size - 3 : size) : none],
  );
}

const hostOf = (url) => /^https?:\/\/([^/?#]+)/i.exec(url ?? "")?.[1] ?? null;

/**
 * Offers the sign-in another browser on this computer has for the page's site. `call` reaches the
 * kernel here, whatever machine the page's thread runs on.
 */
function signIn(call, reload, fail) {
  let host = null;
  let asking = null;
  let offer = null;
  let signing = null;
  let open = false;

  const invoke = (command, input) => call("command.invoke", "browser." + command, input);

  function use({ source, profile }) {
    open = false;
    signing = invoke("importSignIns", { source, profile, sites: [offer.site] });
  }

  return {
    /** The page is at `url` now. */
    follow(url) {
      const next = hostOf(url);
      if (next === host) return;
      host = next;
      offer = null;
      open = false;
      asking = next ? invoke("signInOffer", { url }) : null;
    },
    receive(frame) {
      if (frame.id && frame.id === asking) {
        asking = null;
        offer = frame.result?.offer ?? null;
        return true;
      }
      if (!frame.id || frame.id !== signing) return false;
      signing = null;
      if (frame.error) fail(rpc.reason(frame.error, "Couldn’t bring the sign-in over."));
      else if (!frame.result.imported) fail("That browser doesn’t share this sign-in.");
      else {
        offer = null;
        reload();
      }
      return true;
    },
    render(height) {
      if (!offer) return null;
      const { site, from, icons } = offer;
      const [first] = from;
      const busy = !!signing;
      const more = from.length > 1;
      return row(
        {
          key: "browser-sign-in",
          w: "full",
          h: height,
          pl: 14,
          pr: 12,
          gap: 8,
          align: "center",
          shrink: false,
          enter: "none",
          exit: "none",
        },
        [
          signInIcon(first.icon, icons, 16),
          label(`You’re signed in to ${site} in ${first.name}`, "control", {
            grow: 1,
            minW: 0,
            truncate: true,
          }),
          ui.button({
            key: "browser-sign-in-use",
            title: "Sign in here",
            compact: true,
            primary: true,
            disabled: busy,
            onPress: () => use(first),
          }),
          more
            ? iconButton({
                key: "browser-sign-in-more",
                title: "Sign in from another browser",
                symbol: "down",
                onPress: busy
                  ? undefined
                  : () => {
                      open = !open;
                    },
              })
            : null,
          iconButton({
            key: "browser-sign-in-decline",
            title: "Don’t offer for this site",
            symbol: "close",
            onPress: busy
              ? undefined
              : () => {
                  invoke("declineSignIn", { site });
                  offer = null;
                },
          }),
          open
            ? ui.anchored(
                {
                  anchor: "browser-sign-in-more",
                  side: "bottom",
                  align: "end",
                  gap: 4,
                  focusReturn: "browser-sign-in-more",
                  onDismiss: () => {
                    open = false;
                  },
                },
                [
                  menu(
                    { key: "browser-sign-in-menu", width: 232, label: "Browsers" },
                    from.map((each) =>
                      menuItem({
                        key: "browser-sign-in-" + each.source + "-" + each.profile,
                        leading: signInIcon(each.icon, icons, 16),
                        title: each.name,
                        onPress: () => use(each),
                      }),
                    ),
                  ),
                ],
              )
            : null,
        ],
      );
    },
  };
}

module.exports = { signIn, signInIcon };
