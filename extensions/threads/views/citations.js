const prefix = "un-citation://v1/";
const link = /\[Assistant quote\]\((un-citation:\/\/v1\/[^\s)]+)\)/g;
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

function parse(href) {
  try {
    const [path, query] = href.slice(prefix.length).split("?");
    const [, threadId, messageId] = path.split("/").map(decodeURIComponent);
    const fields = {};
    for (const pair of query.split("&")) {
      const at = pair.indexOf("=");
      fields[pair.slice(0, at)] = decodeURIComponent(pair.slice(at + 1).replace(/\+/g, " "));
    }
    return threadId && messageId && fields.text ? { ...fields, threadId, messageId } : null;
  } catch {
    return null;
  }
}

/** `content` as the runs of text and the citations in it, in order. */
function split(content) {
  const parts = [];
  let at = 0;
  const push = (text) => {
    if (text.trim()) parts.push({ text: text.trim() });
  };
  for (const match of content.matchAll(link)) {
    const citation = parse(match[1]);
    if (!citation) continue;
    push(content.slice(at, match.index));
    parts.push({ citation });
    at = match.index + match[0].length;
  }
  push(content.slice(at));
  return parts;
}

function of(source) {
  return split(source)[0]?.citation ?? null;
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

function plain(content) {
  if (!content.includes(prefix)) return content;
  return split(content)
    .map(({ text, citation }) => (citation ? quoted(citation) : text))
    .join("\n\n");
}

function preview(content) {
  return content.replace(link, (source, href) => {
    const citation = parse(href);
    return citation ? (citation.comment ?? citation.text).replace(/\s+/g, " ") : source;
  });
}

module.exports = { blockquote, format, most, of, plain, preview, split };
