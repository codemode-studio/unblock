const references = require("./references");

const CONTEXT = new RegExp(
  [
    String.raw`^((?:<bot-instructions>\n[\s\S]*?\n</bot-instructions>(?:\n\n|$))?`,
    String.raw`(?:<bot-memory-index>\n[\s\S]*?\n</bot-memory-index>(?:\n\n|$))?)`,
    String.raw`(?:<bot-mentions>([\s\S]*?)</bot-mentions>(?:\n\n|$))?`,
    String.raw`((?:<referenced-routine\b[^>]*/>(?:\n\n|$))*`,
    String.raw`(?:<referenced-thread\b[^>]*>\n[\s\S]*?\n</referenced-thread>(?:\n\n|$))*)`,
  ].join(""),
);
const REFERENCED =
  /<referenced-(?:routine id="([^"]*)"[^>]*\/>|thread id="([^"]*)"[^>]*>\n[\s\S]*?\n<\/referenced-thread>)(?:\n\n|$)/g;
const PEER =
  /^(The message below came from another bot \((.+), depth \d+\/\d+\)[^\n]*\n<bot-message[^>]*>\n)([\s\S]*?)(\n<\/bot-message>[\s\S]*)$/;

const idOf = (mention) => mention.id ?? mention.automationId ?? mention.threadId;

const namedIn = (text) => new Set(references.mentionsIn(text).map(idOf));

function mentionsOf(json) {
  try {
    const all = JSON.parse(json);
    if (Array.isArray(all)) return all;
  } catch {}
  return [];
}

/**
 * What a person or `fromBot` wrote in the message `sent` to a bot, apart from what the bot was told
 * with it. `mentions` are those the text doesn't name itself, and `wrap` puts a new text in place.
 */
function read(sent) {
  const [context, told, named, referenced] = sent.match(CONTEXT);
  const all = named ? mentionsOf(named) : [];
  const body = sent.slice(context.length);
  const [, before, fromBot = null, escaped, after] = body.match(PEER) ?? [];
  const text = fromBot === null ? body : escaped.replaceAll("\\u003c", "<");
  const names = namedIn(text);
  const contextOf = (next) => {
    const gone = names.difference(namedIn(next));
    if (!gone.size) return context;
    const left = all.filter((mention) => !gone.has(idOf(mention)));
    return (
      told +
      (left.length ? `<bot-mentions>${JSON.stringify(left)}</bot-mentions>\n\n` : "") +
      referenced.replace(REFERENCED, (section, routine, thread) =>
        gone.has(routine ?? thread) ? "" : section,
      )
    );
  };
  return {
    fromBot,
    text,
    mentions: all.filter((mention) => !names.has(idOf(mention))),
    wrap: (next) =>
      contextOf(next) +
      (fromBot === null ? next : before + next.replaceAll("<", "\\u003c") + after),
  };
}

module.exports = { read };
