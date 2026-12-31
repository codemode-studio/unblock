const pageNotes = require("./page-notes");

const prefix = "un-citation://v1/";
const link = /\[Assistant quote\]\((un-citation:\/\/v1\/[^\s)]+)\)/g;
const terminalPrefix = "un-terminal://v1/?";
const terminalLink = /\[Terminal quote\]\((un-terminal:\/\/v1\/\?[^\s)]+)\)/g;
/** A citation, a page note or what a terminal printed. */
const any = new RegExp(
  [link, pageNotes.link, terminalLink].map((each) => each.source).join("|"),
  "g",
);
/** What the kernel takes for a passage and for a comment. */
const most = 8000;

function escaped(value) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

function format({ machine, threadId, messageId, comment, ...passage }) {
  const fields = ["text", "start", "end", "prefix", "suffix"].map((name) => [name, passage[name]]);
  if (comment) fields.push(["comment", comment]);
  const query = fields.map(([name, value]) => name + "=" + escaped(String(value))).join("&");
  const path = [machine ?? "local", threadId, messageId].map(escaped).join("/");
  return "[Assistant quote](" + prefix + path + "?" + query + ")";
}

function fieldsOf(query) {
  const fields = {};
  for (const pair of query.split("&")) {
    const at = pair.indexOf("=");
    fields[pair.slice(0, at)] = decodeURIComponent(pair.slice(at + 1).replace(/\+/g, " "));
  }
  return fields;
}

/** The link that `text` from a terminal is in a message. */
function formatTerminal({ text, comment }) {
  const query = "text=" + escaped(text) + (comment ? "&comment=" + escaped(comment) : "");
  return "[Terminal quote](" + terminalPrefix + query + ")";
}

function parseTerminal(href) {
  try {
    const { text, comment } = fieldsOf(href.slice(terminalPrefix.length));
    return text ? { text, comment } : null;
  } catch {
    return null;
  }
}

function parse(href) {
  try {
    const [path, query] = href.slice(prefix.length).split("?");
    const [, threadId, messageId] = path.split("/").map(decodeURIComponent);
    const fields = fieldsOf(query);
    return threadId && messageId && fields.text ? { ...fields, threadId, messageId } : null;
  } catch {
    return null;
  }
}

/** The citation, page note or terminal quote that `part` holds. */
const cited = ({ citation, note, terminal }) => citation ?? note ?? terminal ?? null;

/** What one match of `any` stands for, or null when it can't be read. */
function read([, quote, page, terminal]) {
  if (quote) return { citation: parse(quote) };
  return page ? { note: pageNotes.parse(page) } : { terminal: parseTerminal(terminal) };
}

/** `content` as the runs of text and what it cites, in order. */
function split(content) {
  const parts = [];
  let at = 0;
  const push = (text) => {
    if (text.trim()) parts.push({ text: text.trim() });
  };
  for (const match of content.matchAll(any)) {
    const part = read(match);
    if (!cited(part)) continue;
    push(content.slice(at, match.index));
    parts.push(part);
    at = match.index + match[0].length;
  }
  push(content.slice(at));
  return parts;
}

function of(source) {
  return split(source)[0]?.citation ?? null;
}

function terminalOf(source) {
  return split(source)[0]?.terminal ?? null;
}

function blockquote(text) {
  return text
    .split("\n")
    .map((line) => "> " + line)
    .join("\n");
}

function quoted({ text, comment }) {
  return comment ? blockquote(text) + "\n\n" + comment : blockquote(text);
}

function commented({ name, url, comment }) {
  return blockquote(name + " (" + url + ")") + (comment ? "\n\n" + comment : "");
}

function plain(content) {
  if (content.search(any) < 0) return content;
  return split(content)
    .map(({ text, citation, note, terminal }) => {
      if (note) return commented(note);
      return citation || terminal ? quoted(citation ?? terminal) : text;
    })
    .join("\n\n");
}

function preview(content) {
  return content.replace(any, (...match) => {
    const citation = cited(read(match));
    if (!citation) return match[0];
    return (citation.comment ?? citation.text ?? citation.name).replace(/\s+/g, " ");
  });
}

module.exports = {
  blockquote,
  cited,
  format,
  formatTerminal,
  most,
  of,
  plain,
  preview,
  split,
  terminalOf,
};
