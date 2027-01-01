const rpc = require("./rpc");
const device = require("./device");

/** What each tab shows, kept while another tab is in front. */
const chosenIn = new Map();
/** The picture around each device's screen: null while it is on its way, false when there is none. */
const frames = new Map();
const FALLBACK = "That didn’t reach the device. Try again.";
const RETRY_MS = 3000;
const keyOf = (each) => (each.machine ?? "") + "/" + each.deviceId;

/** A call to the machine a device is on: this one, or a linked one as the person here. */
const at = (each, relay, kind, id, input) =>
  each.machine ? { id: relay, input: { machine: each.machine, [kind]: id, input } } : { id, input };

/**
 * Follows the devices of this machine and of each linked one, as the person at this window, and
 * runs what they do in one thread's Device tab. `machine` is where the thread itself runs.
 */
module.exports = function session({ threadId, tab, machine: runsOn }, call, interrupt, patch) {
  const setTitle = (title) => patch({ panelTitle: { tabId: tab.id, title } });
  /** Each machine's devices by its name, "" for this one: `{ stream, item, away, refused }`. */
  const machines = new Map();
  /** The request of each machine's stream, by its id. */
  const streams = new Map();
  let links = null;
  const place = threadId + "/" + tab.id;
  let chosen = chosenIn.get(place) ?? null;
  const choose = (key) => {
    chosen = key;
    if (key) chosenIn.set(place, key);
    else chosenIn.delete(place);
  };
  let error = null;
  let status = null;
  let size = null;
  /** The running device `status` and `size` are about. */
  let drawn = null;
  let menu = false;
  /** The download of the decoder this window needs: its call, then why it failed. */
  let download = null;
  /** The device each call under way is for. */
  const pending = new Map();
  const started = new Map();
  /** The frame each call under way is for. */
  const framing = new Map();
  /** Whether the frame shows, from the press until this machine says so itself. */
  let framed = null;
  let savingFramed = null;
  let toolsOpen = false;
  /** What Tools shows of one running device, and what was asked of it that it doesn't show yet. */
  let tools = null;
  /** The last form's, so the next one's fields are replaced. */
  let formVersion = 0;

  const follow = (machine, state) => {
    const { id, input } = at({ machine }, "machines.watch", "stream", "device.changes", {});
    state.stream = call("stream.subscribe", id, input);
    streams.set(state.stream, machine);
  };
  const newMachine = (name, refused) => {
    const state = { refused };
    machines.set(name, state);
    if (!refused) follow(name, state);
  };
  const unfollow = (machine) => {
    const { stream, retry } = machines.get(machine);
    clearTimeout(retry);
    if (stream) {
      streams.delete(stream);
      interrupt(stream);
    }
    machines.delete(machine);
  };
  newMachine("", false);
  let linked = call("stream.subscribe", "machines.linked", {});

  const called = (machine) => links?.find(({ name }) => name === machine)?.label || machine;
  const listed = () => {
    const here = machines.get("").item;
    if (!here) return null;
    return {
      called,
      here: here.here,
      missing: here.missing,
      problems: [...machines].flatMap(([machine, { item }]) =>
        (item?.problems ?? []).map((problem) => (machine ? called(machine) + ", " : "") + problem),
      ),
      devices: [...machines].flatMap(([machine, { item }]) =>
        (item?.devices ?? []).map((each) => ({ ...each, ...(machine ? { machine } : {}) })),
      ),
      away: [...machines].flatMap(([machine, { away, refused }]) =>
        away && !refused ? [machine] : [],
      ),
      limited: [...machines].flatMap(([machine, { refused }]) => (refused ? [machine] : [])),
    };
  };
  const opened = () => {
    const agent = machines
      .get(runsOn ?? "")
      ?.item?.opened.find((each) => each.threadId === threadId);
    return agent && { ...agent, machine: agent.machine ?? runsOn };
  };
  const decoder = () => machines.get("").item?.decoder ?? "ready";
  const current = () => {
    const agent = opened();
    const wanted = chosen ?? (agent && keyOf(agent));
    return wanted ? (listed()?.devices.find((each) => keyOf(each) === wanted) ?? null) : null;
  };
  const invoke = (each, name, input = {}) => {
    if (!each) return;
    const { id, input: sent } = at(each, "machines.call", "command", "device." + name, {
      deviceId: each.deviceId,
      ...input,
    });
    error = null;
    const key = call("command.invoke", id, sent);
    pending.set(key, keyOf(each));
    return key;
  };

  const closeTools = () => {
    if (tools?.stream) interrupt(tools.stream);
    clearTimeout(tools?.retry);
    formVersion = tools?.form.version ?? formVersion;
    tools = null;
  };
  /** Reads the tools of the device on screen while something here shows them. */
  const readTools = (each) => {
    const about = each?.state === "on" && each.can?.includes("tools") ? keyOf(each) : null;
    if (tools && tools.about !== about) closeTools();
    if (!about || (!tools && !toolsOpen)) return;
    tools ??= {
      about,
      outlined: false,
      asked: new Map(),
      form: {
        menu: null,
        permission: "camera",
        city: null,
        latitude: "",
        longitude: "",
        version: formVersion + 1,
      },
    };
    const wanted = toolsOpen || tools.outlined ? { elements: tools.outlined } : null;
    if (tools.stream && tools.reads !== wanted?.elements) {
      interrupt(tools.stream);
      tools.stream = null;
    }
    if (!wanted || tools.stream || tools.retry) return;
    const { id, input } = at(each, "machines.watch", "stream", "device.tools", {
      deviceId: each.deviceId,
      ...wanted,
    });
    tools.reads = wanted.elements;
    tools.stream = call("stream.subscribe", id, input);
  };
  const heardTools = (frame) => {
    if (!frame.chunk) {
      const ended = tools;
      ended.stream = null;
      if (frame.error && !ended.item) error = rpc.reason(frame.error, FALLBACK);
      ended.retry = setTimeout(() => {
        ended.retry = null;
        readTools(current());
      }, RETRY_MS);
      return;
    }
    for (const { item } of frame.result) {
      if (current()?.machine && "away" in item) continue;
      tools.item = current()?.machine ? item.item : item;
      for (const [name, { answered }] of tools.asked) if (answered) tools.asked.delete(name);
    }
  };
  const set = (each, name, value) => {
    const { asked } = tools;
    const key = invoke(each, "adjust", { change: { do: "set", settings: { [name]: value } } });
    asked.set(name, { key, value });
  };
  const shownTools = (each) => {
    if (!tools) return null;
    const { item, asked, form, outlined } = tools;
    const settings = item && {
      ...item.settings,
      ...Object.fromEntries([...asked].map(([name, { value }]) => [name, value])),
    };
    return {
      platform: each.platform,
      item: item && { ...item, settings },
      form,
      outlined,
      outline: () => (tools.outlined = !outlined),
      set: (name, value) => set(each, name, value),
      adjust: (change) => invoke(each, "adjust", { change }),
      launch: (app) => invoke(each, "act", { action: { do: "open", app } }),
      close: () => (toolsOpen = false),
    };
  };

  const showFrame = () => framed ?? machines.get("").item?.showFrame ?? true;
  const frameOf = (each) => {
    if (!each.can?.includes("frame") || !showFrame()) return false;
    const about = keyOf(each);
    if (!frames.has(about)) {
      frames.set(about, null);
      const { id, input } = at(each, "machines.call", "command", "device.frame", {
        deviceId: each.deviceId,
      });
      framing.set(call("command.invoke", id, input), each);
    }
    return frames.get(about);
  };

  function open(each) {
    if (!each) return;
    choose(keyOf(each));
    error = null;
    setTitle(each.name);
    if (each.state !== "off") return;
    started.set(chosen, Date.now());
    invoke(each, "start", { threadId });
  }

  function getDecoder() {
    download = { key: call("command.invoke", "device.getDecoder", {}) };
  }

  function heard(machine, frame) {
    const state = machines.get(machine);
    if (frame.chunk) {
      for (const { item } of frame.result) {
        if (machine && "away" in item) {
          state.away = true;
          continue;
        }
        const next = machine ? item.item : item;
        const known = !!state.item;
        const order = opened()?.order;
        // What could not be read while it was away can be now.
        if (state.away)
          for (const [about, art] of frames)
            if (art === false && about.startsWith(machine + "/")) frames.delete(about);
        state.away = false;
        state.item = next;
        if (!machine && next.showFrame === framed) framed = null;
        // An agent that opens a device shows it, whatever was chosen before.
        const latest = opened()?.order;
        if (known && latest && latest !== order) choose(null);
      }
      const each = current();
      if (each) setTitle(each.name);
      return;
    }
    streams.delete(state.stream);
    state.stream = null;
    state.away = true;
    state.retry = setTimeout(() => follow(machine, state), RETRY_MS);
  }

  return {
    threadId,
    tabId: tab.id,
    receive(frame) {
      if (linked && frame.id === linked) {
        if (!frame.chunk) linked = null;
        else {
          links = frame.result.at(-1).item.links;
          for (const machine of machines.keys())
            if (machine && !links.some((each) => each.name === machine)) unfollow(machine);
          for (const { name, level } of links) {
            const refused = level !== "full-access";
            if (machines.get(name)?.refused === refused) continue;
            if (machines.has(name)) unfollow(name);
            newMachine(name, refused);
          }
        }
        return true;
      }
      if (streams.has(frame.id)) {
        heard(streams.get(frame.id), frame);
        return true;
      }
      if (download?.key === frame.id) {
        download = { error: frame.error ? rpc.reason(frame.error, "The download failed.") : null };
        return true;
      }
      if (tools?.stream && frame.id === tools.stream) {
        heardTools(frame);
        return true;
      }
      if (framing.has(frame.id)) {
        const each = framing.get(frame.id);
        framing.delete(frame.id);
        const { error: failed, result } = frame;
        frames.set(keyOf(each), failed ? false : each.machine ? result.output : result);
        return true;
      }
      if (!pending.has(frame.id)) return false;
      if (frame.id === savingFramed && frame.error) framed = null;
      for (const [name, each] of tools?.asked ?? []) {
        if (each.key !== frame.id) continue;
        if (frame.error) tools.asked.delete(name);
        else each.answered = true;
      }
      const about = pending.get(frame.id);
      pending.delete(frame.id);
      const shown = current();
      if (frame.error && shown && keyOf(shown) === about) error = rpc.reason(frame.error, FALLBACK);
      return true;
    },
    detach() {
      for (const machine of machines.keys()) unfollow(machine);
      if (linked) interrupt(linked);
      linked = null;
      closeTools();
      for (const each of framing.values()) frames.delete(keyOf(each));
    },
    render(input) {
      const shown = current();
      const running = shown?.state === "on" ? keyOf(shown) : null;
      if (running !== drawn) {
        drawn = running;
        status = size = null;
        if (running) error = null;
      }
      readTools(shown);
      if (running && decoder() === "needed" && !download) getDecoder();
      if (decoder() === "ready" || decoder() === "off") download = null;
      return device({
        ...input,
        device: {
          decoder: decoder(),
          decoderError: download?.error ?? null,
          getDecoder,
          openSettings: () => patch({ openSettings: "devices" }),
          setUpMachine: () => patch({ openMachineSetup: true }),
          surface: "device-" + tab.id,
          listed: listed(),
          current: shown,
          status,
          size,
          error,
          menu,
          setMenu: (next) => (menu = next),
          clearError: () => (error = null),
          startedAt: (each) => {
            const key = keyOf(each);
            if (!started.has(key)) started.set(key, Date.now());
            return new Date(started.get(key)).toISOString();
          },
          open,
          stop: (each) => invoke(each, "stop"),
          key: (each, key) => invoke(each, "input", { events: [{ type: "key", key }] }),
          at,
          frame: shown && frameOf(shown),
          showFrame: showFrame(),
          toggleFrame: () => {
            framed = !showFrame();
            const layer = machines.get("").item?.showFrameLayer;
            const sent = { id: "device.showFrame", value: framed, ...(layer && { layer }) };
            savingFramed = call("command.invoke", "settings.set", sent);
            pending.set(savingFramed, keyOf(shown));
          },
          toolsOpen: toolsOpen && !!tools,
          toggleTools: () => (toolsOpen = !toolsOpen),
          tools: shownTools(shown),
          report: (state) => {
            status = state.status;
            error = state.error ?? null;
            if (state.width) size = { width: state.width, height: state.height };
          },
        },
      });
    },
  };
};
