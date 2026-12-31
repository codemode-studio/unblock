(() => {
  const MOST_CHASES = 6;
  const LEAST_CHASE = 3;
  const sheet = document.getElementById("un-theme");
  const root = document.documentElement;
  const news = {};
  let waiting = null;
  let width = 0;
  let height = 0;
  let seen = 0;
  let resizedAt = 0;
  let chases = 0;
  let pushes = 0;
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
    const grew = next - seen;
    seen = next;
    const byItself = grew > 0 && performance.now() - resizedAt >= 100;
    if (innerWidth !== width || grew < 0 || byItself) chases = pushes = 0;
    else if (grew >= LEAST_CHASE) chases = Math.abs(innerHeight - height) <= 1 ? chases + 1 : 0;
    if (next === height && innerWidth === width) return;
    // A page whose height follows its frame would otherwise grow without end.
    if (Math.max(chases, pushes) > MOST_CHASES) return;
    width = innerWidth;
    height = next;
    say({ height, width });
  };

  const scrollable = (path) => {
    const can = [false, false, false, false];
    for (const node of path) {
      if (!(node instanceof Element)) continue;
      const style = getComputedStyle(node);
      const moves = (overflow) =>
        node === root ? overflow !== "hidden" : overflow === "auto" || overflow === "scroll";
      if (moves(style.overflowY)) {
        can[0] ||= node.scrollTop >= 1;
        can[1] ||= node.scrollTop + node.clientHeight <= node.scrollHeight - 1;
      }
      if (moves(style.overflowX)) {
        can[2] ||= node.scrollLeft >= 1;
        can[3] ||= node.scrollLeft + node.clientWidth <= node.scrollWidth - 1;
      }
    }
    return can;
  };

  const look = () => {
    const path = [];
    for (let at = pointer && document.elementFromPoint(...pointer); at; at = at.parentElement)
      path.push(at);
    const can = scrollable(path);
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
  // A page's own resize handlers run between these two, and no animation does.
  let before = 0;
  addEventListener("resize", () => {
    resizedAt = performance.now();
    before = seen;
    measure();
    if (document.getAnimations().length > 0) before = seen;
  });
  visualViewport.addEventListener("resize", () => {
    measure();
    if (seen > before) pushes++;
  });
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", start);
  else start();

  Object.defineProperty(window, "__unblockPage", {
    value: Object.freeze({
      next: () =>
        new Promise((resolve) => {
          waiting?.({});
          waiting = resolve;
          if (Object.keys(news).length) say({});
        }),
    }),
  });
})();
