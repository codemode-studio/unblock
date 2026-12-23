const { failure } = require("./rpc");

const lost = { data: [{ _tag: "Interrupt" }] };
/** What each request waiting on another machine was, by its id. */
const routed = new Map();

/** `frame`, sent to `machine` through this one when it names a linked machine. */
function to(machine, frame) {
  const { id, method, params } = frame;
  if (!machine) return frame;
  if (method === "command.invoke") {
    routed.set(id, "call");
    const input = { machine, command: params.id, input: params.input };
    return { id, method, params: { id: "machines.call", input } };
  }
  if (method === "stream.subscribe") {
    routed.set(id, "watch");
    const { id: stream, input, ...rest } = params;
    return {
      id,
      method,
      params: { ...rest, id: "machines.watch", input: { machine, stream, input } },
    };
  }
  return frame;
}

/**
 * What the other machine answered to a frame `to` sent it, as this one would have. An answer lost
 * on the way reads as a lost connection does. A frame of a stream says `away` while that machine
 * can't be reached.
 */
function from(frame) {
  if (failure(frame.error)?.mayHaveRun) return { ...frame, error: lost };
  const kind = routed.get(frame.id);
  if (!kind) return frame;
  if (!frame.chunk) routed.delete(frame.id);
  if (frame.error) return frame;
  if (kind === "call") return { ...frame, result: frame.result.output };
  if (!frame.chunk) return frame;
  const result = [];
  let away = null;
  for (const { sequence, item } of frame.result) {
    away = item.away ?? null;
    if (away === null) result.push({ sequence, item: item.item });
  }
  return { ...frame, result, away };
}

module.exports = { to, from, clear: () => routed.clear() };
