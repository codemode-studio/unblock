const diff = require("./diff");
const rpc = require("./rpc");

/**
 * The changes of the checkout in `folder`, read when the panel opens and again after each burst of
 * edits. What is on screen stays until a newer read is whole.
 */
module.exports = function session({ threadId, folder, baseRef }, call, interrupt) {
  /** The subscription to the checkout's edits, and how much of the checkout it covers. */
  let edits = null;
  let coverage = "full";
  let connected = false;
  /** Whether the machine the checkout is on can't be reached for now. */
  let away = false;
  let reading = null;
  let rest = null;
  let turnRead = null;
  /** The sources of a read still missing files that the ones on screen have. */
  let next = null;
  /** Whether the checkout changed since the last read began. */
  let edited = false;
  /** Whether the last read failed. */
  let stale = false;

  const invoke = (id, input) => call("command.invoke", id, input);
  const state = {
    threadId,
    folder,
    folded: new Set(),
    sources: [],
    read: 0,
    /** Whether someone waits for a read, unlike for one that follows edits. */
    loading: false,
    turn: null,
    turnSource: null,
    showTurn: false,
    matches: (other) =>
      other.threadId === threadId && other.folder === folder && other.baseRef === baseRef,
    /** Whether what is on screen may not be all there is, so nothing can be committed. */
    unsettled: () => !state.current() || (!!rest && !next),
    /** Whether the last read someone waits for was answered. */
    current: () => connected && !away && !state.loading,
    /** Whether edits may go unseen here until someone reads the changes again. */
    needsRefresh: () => connected && !away && (stale || coverage !== "full"),
    load,
    start,
    advance,
    receive,
    offline,
    detach() {
      if (edits) interrupt(edits);
      edits = reading = rest = turnRead = null;
    },
  };

  const read = () => {
    edited = false;
    next = rest = null;
    reading = {
      key: invoke("git.diff", { folder, baseRef, includeFileFingerprints: true }),
      result: null,
    };
  };

  /** Reads everything again because someone asked. */
  function load() {
    if (!connected) return;
    state.menu = false;
    state.error = null;
    state.loading = true;
    read();
    turnRead = state.turn === null ? null : invoke("threads.diff", { threadId, turn: state.turn });
    if (!edits) follow();
  }

  function follow() {
    edits = call("stream.subscribe", "git.edits", { folder });
  }

  /** Begins, also after the connection was lost, and says whether it did. */
  function start() {
    if (connected) return false;
    connected = true;
    load();
    return true;
  }

  const onScreen = (sources) => sources.find(({ id }) => id === state.source?.id);

  /** Reads what is still missing, shows what is whole and reads again what changed meanwhile. */
  function advance() {
    if (!connected || reading || rest) return;
    const source = next ? onScreen(next.sources) : state.source;
    const files = source && source.kind !== "turn" ? diff.missing(source) : [];
    if (files.length) return readRest(source, files);
    if (next) publish(next);
    if (edited) read();
  }

  function readRest(source, files) {
    const base = baseRef ?? source.baseRef;
    rest = {
      source,
      key: invoke("git.diff", {
        folder,
        includeFileFingerprints: true,
        ...(base && { baseRef: base }),
        ...(source.mergeBase && { mergeBase: source.mergeBase }),
        files: files.map(({ path, previousPath, changeType }) => ({
          path,
          previousPath: previousPath ?? null,
          sourceKind: source.kind,
          ...(changeType && { changeType }),
        })),
      }),
    };
  }

  function readTheRest(answers) {
    const { source } = rest;
    rest = null;
    const whole = diff.grown(source, answers, next ? state.source : source);
    const swap = (each) => (each === source ? whole : each);
    if (next) next.sources = next.sources.map(swap);
    else {
      state.sources = state.sources.map(swap);
      state.source = swap(state.source);
    }
    advance();
  }

  function publish({ sources, root }) {
    next = null;
    stale = false;
    state.error = null;
    state.loading = false;
    state.root = root;
    state.read++;
    state.sources = state.turnSource ? [state.turnSource, ...sources] : sources;
    state.source =
      (state.showTurn && state.turnSource) || onScreen(state.sources) || state.sources[0];
    state.showTurn = false;
  }

  function settle() {
    if (turnRead || !reading?.result) return;
    const { sources, error, root } = reading.result;
    reading = null;
    if (error) {
      if (state.loading && state.turnSource) publish({ sources: [], root: state.root });
      else if (state.loading) state.error = error;
      state.loading = false;
      stale = true;
    } else {
      const known = new Map(state.sources.map((source) => [source.id, source]));
      next = {
        root,
        sources: sources.map((source) => diff.parse(source, known.get(source.id))),
      };
    }
    advance();
  }

  function heard(frame) {
    if (!frame.chunk) {
      edits = null;
      coverage = "none";
      return;
    }
    const wasAway = away;
    away = typeof frame.away === "string";
    if (away) return;
    coverage = frame.result.at(-1).item.coverage;
    if (wasAway) return load();
    edited = true;
    advance();
  }

  function receive(frame) {
    if (edits && frame.id === edits) heard(frame);
    else if (turnRead && frame.id === turnRead) {
      const patch = frame.result?.diff;
      turnRead = null;
      state.turnSource =
        typeof patch === "string"
          ? { id: "turn", kind: "turn", title: "Turn " + state.turn, diff: patch }
          : null;
      settle();
    } else if (rest && frame.id === rest.key) readTheRest(frame.result?.sources);
    else if (reading && frame.id === reading.key) {
      const sources = frame.result?.sources;
      reading.result =
        frame.error || !Array.isArray(sources) || !sources.length
          ? { error: rpc.reason(frame.error, "Could not load changes. Try refreshing.") }
          : { sources, root: frame.result.cwd };
      settle();
    } else return false;
    return true;
  }

  function offline() {
    connected = away = false;
    edits = reading = rest = turnRead = next = null;
    state.loading = false;
  }

  return state;
};
