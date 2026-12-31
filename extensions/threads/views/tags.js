const {
  displayName,
  effortLabel,
  effortOf,
  entryOf,
  fromKernelPreset,
  speedOf,
} = require("./pickers");
const { agentSymbol, icon, row } = require("./view");

const MODEL = "unblock://model/";
const MACHINE = "unblock://machine/";
const modelLink = /\]\(unblock:\/\/model\/([^\s()<>#]+)\)/g;

const encoded = (text) =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );

/** The model presets someone can name in a message, each with the exact choice in its link. */
function modelItems(presets, providers) {
  return (presets ?? []).flatMap((saved) => {
    const preset = fromKernelPreset(saved);
    const entry = preset && entryOf(providers, preset.provider, preset.slug);
    if (!entry) return [];
    const { provider, model } = entry;
    const speed = speedOf(model, preset.options);
    const about = [
      effortLabel(effortOf(model, preset.options).selected),
      speed && !speed.standard && speed.title,
    ].filter(Boolean);
    const name = displayName(model);
    const path = [agentSymbol(provider.driver, provider.id), provider.id, preset.slug];
    const options = Object.entries(preset.options)
      .filter(([, value]) => value !== undefined)
      .map(([id, value]) => encoded(id) + "=" + encoded(String(value)));
    return {
      kind: "model",
      id: preset.id,
      name: preset.name ?? name,
      about: (preset.name ? [name, ...about].join(" · ") : about.join(" ")) || undefined,
      label: preset.name ?? [name, ...about].join(" "),
      provider,
      href: MODEL + path.map(encoded).join("/") + (options.length ? "?" + options.join("&") : ""),
    };
  });
}

/** The linked machines someone can name in a message, those that are away last. */
function machineItems({ names, labels = {}, icons = {}, away = [] }) {
  return names
    .map((name) => {
      const symbol = icons[name] ?? "machines";
      return {
        kind: "machine",
        name: labels[name] ?? name,
        label: labels[name] ?? name,
        symbol,
        away: away.includes(name),
        href: MACHINE + encoded(symbol) + "/" + encoded(name),
      };
    })
    .toSorted((a, b) => Number(a.away) - Number(b.away));
}

/** `text` decoded, or as it is when someone typed what no encoder writes. */
function decoded(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function selectionIn(link) {
  const [path, query = ""] = link.split("?");
  const [, instanceId, model] = path.split("/").map(decoded);
  const options = query
    .split("&")
    .filter(Boolean)
    .map((pair) => pair.split("=").map(decoded));
  return { instanceId, model, options };
}

const isModel = ({ providerInstanceId, modelSelection, model }, tag) =>
  (modelSelection?.instanceId ?? providerInstanceId) === tag.instanceId &&
  (modelSelection?.model ?? model) === tag.model;

const isExact = ({ modelSelection }, { options }) =>
  options.every(([id, value]) =>
    modelSelection?.options?.some((each) => each.id === id && String(each.value) === value),
  );

/** The delegate that went to each model `text` names, by the place of the name in it. */
function delegatesOf(text, records, { threadId, runId }) {
  if (!runId || !records?.size || !text?.includes(MODEL)) return new Map();
  const tags = Array.from(text.matchAll(modelLink), ([, link]) => selectionIn(link));
  const started = [...records.values()]
    .filter((record) => record.threadId === threadId && record.runId === runId)
    .toSorted(
      (a, b) => Date.parse(a.startedAt ?? a.updatedAt) - Date.parse(b.startedAt ?? b.updatedAt),
    );
  const found = new Map();
  const take = (fits) =>
    tags.forEach((tag, at) => {
      if (found.has(at)) return;
      const next = started.findIndex((record) => isModel(record, tag) && fits(record, tag));
      if (next >= 0) found.set(at, ...started.splice(next, 1));
    });
  take(isExact);
  take(() => true);
  return found;
}

/** `text` with a number on each model it names, which its delegate is drawn beside. */
function numbered(text) {
  let at = 0;
  return text.replace(modelLink, (link) => link.slice(0, -1) + "#" + at++ + ")");
}

const numberIn = (href) => (href.startsWith(MODEL) ? Number(href.split("#")[1]) : undefined);

const leading = ({ symbol }) =>
  row({ w: 16, justify: "center" }, [icon(symbol, "text-machine", 16)]);

module.exports = { delegatesOf, leading, machineItems, modelItems, numberIn, numbered };
