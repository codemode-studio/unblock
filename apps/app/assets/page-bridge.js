(() => {
  const MOST_CHASES = 6;
  const sheet = document.getElementById("un-theme");
  const root = document.documentElement;
  const news = {};
  let waiting = null;
  let width = 0;
  let height = 0;
  let seen = 0;
  let frame = 0;
  let chases = 0;
  let scrolls = "";
  let pointer = null;

  const say = (what) => {
    Object.assign(news, what);
    if (!waiting) return;
    waiting({ ...news });
    waiting = null;
    for (const name of Object.keys(news)) delete news[name];
  };

  const measure = () => {
    const box = root.getBoundingClientRect().height;
    const next = Math.ceil(
      root.scrollHeight > root.clientHeight ? Math.max(root.scrollHeight, box) : box,
    );
    if (innerWidth !== width || next < seen) chases = 0;
    else if (next > seen) chases = innerHeight === frame ? 0 : chases + 1;
    seen = next;
    frame = innerHeight;
    if (next === height && innerWidth === width) return;
    // A page whose height follows its frame would otherwise grow without end.
    if (chases > MOST_CHASES) return;
    width = innerWidth;
    height = next;
    say({ height, width });
  };

  const room = (node) => {
    if (!(node instanceof Element)) return [false, false, false, false];
    const style = getComputedStyle(node);
    const moves = (overflow) =>
      node === root ? overflow !== "hidden" : overflow === "auto" || overflow === "scroll";
    const y = moves(style.overflowY);
    const x = moves(style.overflowX);
    return [
      y && node.scrollTop >= 1,
      y && node.scrollTop + node.clientHeight <= node.scrollHeight - 1,
      x && node.scrollLeft >= 1,
      x && node.scrollLeft + node.clientWidth <= node.scrollWidth - 1,
    ];
  };

  const look = () => {
    const path = [];
    for (let at = pointer && document.elementFromPoint(...pointer); at; at = at.parentElement)
      path.push(at);
    const rooms = path.map(room);
    const can = [0, 1, 2, 3].map((side) => rooms.some((each) => each[side]));
    if (String(can) === scrolls) return;
    scrolls = String(can);
    say({ scrolls: can });
  };

  addEventListener(
    "pointermove",
    (event) => {
      pointer = [event.clientX, event.clientY];
      look();
    },
    { capture: true, passive: true },
  );
  addEventListener("scroll", look, { capture: true, passive: true });

  // Chromium on Linux eases every wheel step, and falls behind a wheel that sends many small ones.
  const follow = (event) => {
    if (event.defaultPrevented || !event.cancelable || event.ctrlKey) return;
    const path = event.composedPath();
    const scroll = (by, back, on, side) => {
      const node = by && path.find((each) => room(each)[by < 0 ? back : on]);
      if (!node) return;
      event.preventDefault();
      node.scrollBy({ [side]: by, behavior: "instant" });
    };
    scroll(event.deltaY, 0, 1, "top");
    scroll(event.deltaX, 2, 3, "left");
  };
  const eases = (eased) => {
    if (eased) removeEventListener("wheel", follow);
    else addEventListener("wheel", follow, { passive: false });
  };
  eases(!navigator.userAgent.includes("Linux"));

  root.addEventListener("pointerleave", () => {
    pointer = null;
    look();
  });

  addEventListener("click", (event) => {
    if (!event.isTrusted || event.defaultPrevented) return;
    const path = event.composedPath();
    const link = path.find((node) => node.matches?.("a[href]"));
    if (link) {
      const url = new URL(link.getAttribute("href"), document.baseURI);
      if (!/^https?:$/.test(url.protocol)) return;
      if (url.origin === location.origin) {
        if (url.pathname !== location.pathname) event.preventDefault();
        return;
      }
      event.preventDefault();
      say({ link: url.href });
    } else if (path[0].matches?.("img") && !path.some((node) => node.matches?.("button"))) {
      say({ image: { src: path[0].currentSrc, alt: path[0].alt } });
    }
  });

  addEventListener("unblock-view", ({ detail }) => say({ view: detail }));

  addEventListener("message", ({ data }) => {
    if (data?.method !== "ui/notifications/host-context-changed") return;
    const { theme, styles } = data.params;
    const rules = Object.entries(styles.variables).map(([name, value]) => `${name}:${value};`);
    sheet.textContent = `:root{color-scheme:${theme};${rules.join("")}}`;
  });

  const frames = (count, then) =>
    count ? requestAnimationFrame(() => frames(count - 1, then)) : then();
  const settled = new Promise((resolve) => {
    addEventListener("resize", () => {
      if (innerHeight >= height) resolve();
    });
  });
  const start = async () => {
    await Promise.all([document.fonts.ready, globalThis.unblockReady]);
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    if (document.body) observer.observe(document.body);
    measure();
    if (innerHeight < height)
      await Promise.race([settled, new Promise((done) => setTimeout(done, 200))]);
    frames(2, () => say({ drawn: true }));
  };
  addEventListener(
    "transitionend",
    ({ propertyName }) => {
      if (!/height|block-size|rows/.test(propertyName)) return;
      chases = 0;
      measure();
    },
    true,
  );
  addEventListener("load", measure);
  addEventListener("resize", measure);
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", start);
  else start();

  Object.defineProperty(window, "__unblockPage", {
    value: Object.freeze({
      eases,
      next: () =>
        new Promise((resolve) => {
          waiting?.({});
          waiting = resolve;
          if (Object.keys(news).length) say({});
        }),
    }),
  });
})();
