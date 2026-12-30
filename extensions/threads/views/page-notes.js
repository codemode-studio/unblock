const PREFIX = "un-page://v1/";
const link = /\[Page note\]\((un-page:\/\/v1\/[^\s)]+)\)/g;
const FIELDS = [
  "url",
  "title",
  "name",
  "selector",
  "html",
  "component",
  "source",
  "picture",
  "comment",
];

function escaped(value) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

/** The link a comment on something in a page is in a message, with all the agent hears of it. */
function format(note) {
  const given = FIELDS.filter((name) => note[name]);
  const query = given.map((name) => name + "=" + escaped(String(note[name]))).join("&");
  return "[Page note](" + PREFIX + escaped(note.id) + "?" + query + ")";
}

function parse(href) {
  try {
    const [id, query] = href.slice(PREFIX.length).split("?");
    const note = { id: decodeURIComponent(id) };
    for (const pair of query.split("&")) {
      const at = pair.indexOf("=");
      if (FIELDS.includes(pair.slice(0, at)))
        note[pair.slice(0, at)] = decodeURIComponent(pair.slice(at + 1));
    }
    return note.id && note.url && note.name ? note : null;
  } catch {
    return null;
  }
}

const all = (text) => [...text.matchAll(link)].flatMap(([, href]) => parse(href) ?? []);

/** Names the picture of a note, so the message's file and the note find each other. */
const pictureOf = (id) => "page-note-" + id + ".png";
const isPicture = (name) => /^page-note-[a-z0-9]+\.png$/.test(name);
/** The pictures of the notes in `text`. */
const picturesIn = (text) => new Set(all(text).flatMap(({ picture }) => picture ?? []));

const place = (url) => url.replace(/^https?:\/\//, "").replace(/\/$/, "");

module.exports = { all, format, isPicture, link, parse, pictureOf, picturesIn, place };
