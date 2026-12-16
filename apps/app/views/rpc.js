function interrupted(error) {
  return (
    Array.isArray(error?.data) &&
    error.data.length > 0 &&
    error.data.every((cause) => cause._tag === "Interrupt")
  );
}

function failure(error) {
  return Array.isArray(error?.data)
    ? (error.data.find((cause) => cause._tag === "Fail")?.error ?? null)
    : null;
}

function reason(error, fallback) {
  const fail = failure(error);
  if (fail?._tag === "CommandNotAllowed" || fail?._tag === "StreamNotAllowed")
    return "Requires " + fail.needs + " access.";
  if (fail?._tag === "ConnectionBusy") return "The kernel is busy. Try again shortly.";
  if (fail?._tag === "KernelStopping") return "The kernel is stopping.";
  const message =
    fail?.reason ??
    fail?.issue ??
    fail?.message ??
    (error?._tag || Array.isArray(error?.data) ? null : error?.message);
  return typeof message === "string" && message.trim() ? message : fallback;
}

function client(prefix) {
  const outgoing = [];
  const slots = [];
  let serial = 0;
  let epoch = 0;

  function nextId(tag = prefix) {
    return tag + ":" + ++serial;
  }

  function push(frame) {
    outgoing.push(frame);
  }

  function invoke(id, input) {
    const key = nextId();
    outgoing.push({ id: key, method: "command.invoke", params: { id, input } });
    return key;
  }

  function latest(onReply) {
    let pending = null;
    const slot = {
      get active() {
        return pending !== null;
      },
      call(id, input) {
        pending = invoke(id, input);
      },
      receive(frame) {
        if (!pending || frame.id !== pending) return false;
        pending = null;
        onReply(frame);
        return true;
      },
      disconnect() {
        pending = null;
      },
    };
    slots.push(slot);
    return slot;
  }

  function keyed({ lost, fallback, onSuccess }) {
    const entries = new Map();
    const slot = {
      entries,
      pending(id) {
        return Boolean(entries.get(id)?.key);
      },
      start(id, title, commandId, input) {
        const key = invoke(commandId, input);
        entries.set(id, { key, title });
      },
      fail(id, title, error) {
        entries.set(id, { title, error });
      },
      delete(id) {
        entries.delete(id);
      },
      receive(frame) {
        for (const [id, entry] of entries) {
          if (!entry.key || entry.key !== frame.id) continue;
          if (frame.error) {
            entries.set(id, {
              title: entry.title,
              error: interrupted(frame.error) ? lost : reason(frame.error, fallback),
            });
          } else {
            entries.delete(id);
            onSuccess?.(id, frame.result, entry);
          }
          return true;
        }
        return false;
      },
      disconnect() {
        for (const [id, entry] of entries) {
          if (entry.key) entries.set(id, { title: entry.title, error: lost });
        }
      },
    };
    slots.push(slot);
    return slot;
  }

  return {
    get connection() {
      return epoch;
    },
    nextId,
    push,
    latest,
    keyed,
    drain() {
      return outgoing.splice(0);
    },
    receive(frame) {
      for (const slot of slots) {
        if (slot.receive(frame)) return true;
      }
      return false;
    },
    disconnect() {
      epoch++;
      outgoing.length = 0;
      for (const slot of slots) slot.disconnect();
    },
  };
}

module.exports = { interrupted, reason, client };
