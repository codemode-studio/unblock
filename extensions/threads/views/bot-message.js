const references = require("./references");

const CONTEXT = new RegExp(
  [
    String.raw`^(?:<bot-instructions>\n[\s\S]*?\n</bot-instructions>(?:\n\n|$))?`,
    String.raw`(?:<bot-memory-index>\n[\s\S]*?\n</bot-memory-index>(?:\n\n|$))?`,
    String.raw`(?:<bot-mentions>([\s\S]*?)</bot-mentions>(?:\n\n|$))?`,
    String.raw`(?:<referenced-routine\b[^>]*/>(?:\n\n|$))*`,
    String.raw`(?:<referenced-thread\b[^>]*>\n[\s\S]*?\n</referenced-thread>(?:\n\n|$))*`,
  ].join(""),
);
const PEER =
  /^(The message below came from another bot \((.+), depth \d+\/\d+\)[^\n]*\n<bot-message[^>]*>\n)([\s\S]*?)(\n<\/bot-message>[\s\S]*)$/;

const idOf = (mention) => mention.id ?? mention.automationId ?? mention.threadId;

function mentioned(json, text) {
  let all;
  try {
    all = JSON.parse(json);
  } catch {}
  if (!Array.isArray(all)) return [];
  const linked = new Set(references.mentionsIn(text).map(idOf));
  return all.filter((mention) => !linked.has(idOf(mention)));
}

/**
 * What a person or `fromBot` wrote in the message `sent` to a bot, apart from what the bot was told
 * with it. `mentions` are those the text doesn't name itself, and `wrap` puts a new text in place.
 */
function read(sent) {
  const [context, named] = sent.match(CONTEXT);
  const body = sent.slice(context.length);
  const peer = body.match(PEER);
  if (!peer)
    return {
      fromBot: null,
      text: body,
      mentions: named ? mentioned(named, body) : [],
      wrap: (text) => context + text,
    };
  const [, before, fromBot, escaped, after] = peer;
  const text = escaped.replaceAll("\\u003c", "<");
  return {
    fromBot,
    text,
    mentions: named ? mentioned(named, text) : [],
    wrap: (next) => context + before + next.replaceAll("<", "\\u003c") + after,
  };
}

module.exports = { read };
