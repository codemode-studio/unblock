// What counts as an address and what is searched for follows T3 Code (pingdotgg/t3code, MIT).
const ENGINES = {
  duckduckgo: "https://duckduckgo.com/?q=%s",
  google: "https://www.google.com/search?q=%s",
  bing: "https://www.bing.com/search?q=%s",
  brave: "https://search.brave.com/search?q=%s",
  kagi: "https://kagi.com/search?q=%s",
  ecosia: "https://www.ecosia.org/search?q=%s",
};

const SCHEME = /^[a-z][a-z\d+.-]*:\/\//i;
/** Schemes the browser refuses with a reason, which a search would hide. */
const OTHER_SCHEME = /^(?:about|blob|chrome|data|file|javascript|mailto|sms|tel|view-source):/i;
const HOST =
  /^(?:localhost|[^.]+(?:\.[^.]+)*\.localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[\da-f:.]+\]|(?:[^.]+\.)+[a-z\u00a1-\uffff][\da-z\u00a1-\uffff-]+\.?)$/i;

function isAddress(text) {
  if (SCHEME.test(text) || OTHER_SCHEME.test(text)) return true;
  if (/\s/.test(text)) return false;
  const authority = text.split(/[/?#]/, 1)[0];
  if (authority.includes("@")) return false;
  const host = authority.replace(/:\d+$/, "");
  return HOST.test(host) || (host !== authority && /^[\w-]+$/.test(host));
}

/** Where what someone typed in the address bar leads: an address, or a search with `engine`. */
module.exports = (typed, engine) => {
  const text = typed.trim();
  if (isAddress(text)) return text;
  const search = ENGINES[engine] ?? engine ?? ENGINES.duckduckgo;
  return search.replaceAll("%s", () => encodeURIComponent(text));
};
