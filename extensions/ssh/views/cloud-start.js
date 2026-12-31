const rpc = require("./rpc");
const { confirmDialog } = require("./view");

const LOOK_AGAIN_MS = 30_000;
const STARTING_MS = 3_000;

/** Starts a cloud machine that is linked here and stopped, then connects to it again. */
module.exports = function createCloudStart({ call }) {
  let hostsKey = null;
  let hosts = new Map();
  let providersKey = null;
  let providers = null;
  /** What is known of each cloud machine asked about, by its link. */
  const machines = new Map();
  let shown = null;
  let isAsking = false;

  const recordOf = (link) => hosts.values().find(({ name, provider }) => name === link && provider);
  const command = (id, input) => call("command.invoke", id, input);

  function look(link) {
    const machine = machines.get(link);
    const { provider } = recordOf(link) ?? {};
    if (!machine || machine.key || !provider) return;
    if (!providers?.find(({ id }) => id === provider)?.canResume) return;
    machine.asks = "resources";
    machine.key = command("ssh.resources", { provider });
  }

  function lookAgain(link, after) {
    setTimeout(() => {
      if (machines.get(link)?.starting || shown === link) look(link);
    }, after);
  }

  function control(link, action) {
    const machine = machines.get(link);
    const { provider } = recordOf(link);
    machine.asks = action;
    machine.key = command("ssh.cloud", { provider, resource: machine.resource.id, action });
  }

  function answered(link, machine, frame) {
    const { asks } = machine;
    machine.key = null;
    if (frame.error || frame.result.error) {
      if (machine.starting)
        machine.error = rpc.reason(
          frame.error,
          frame.result?.error ?? link + " couldn’t be started.",
        );
      machine.starting = false;
      return;
    }
    if (asks === "connect") machine.starting = false;
    if (asks === "resume") return lookAgain(link, STARTING_MS);
    if (asks !== "resources") return;
    const { account, resources } = frame.result;
    machine.resource = resources.find(({ host }) => host === recordOf(link)?.host);
    machine.canStart = machine.resource?.state === "stopped" && account?.canResume !== false;
    if (machine.starting && machine.resource?.state === "running") control(link, "connect");
    else lookAgain(link, machine.starting ? STARTING_MS : LOOK_AGAIN_MS);
  }

  function change(item) {
    if (item._tag === "Snapshot") hosts = new Map(item.documents.map((each) => [each.host, each]));
    else if (item._tag === "Put") hosts.set(item.document.host, item.document);
    else if (item._tag === "Deleted") hosts.delete(item.key);
  }

  return {
    /** How to start the machine linked as `link`, which is away, or null when that can't be done. */
    offer(link) {
      const isNew = shown !== link;
      if (isNew) isAsking = false;
      shown = link;
      hostsKey ??= call("stream.subscribe", "ssh.hosts", {});
      if (!recordOf(link)) return null;
      providersKey ??= command("ssh.providers", {});
      if (!machines.has(link)) machines.set(link, { key: null, starting: false, error: null });
      if (isNew || !machines.get(link).asks) look(link);
      const machine = machines.get(link);
      if (!machine.starting && !machine.canStart) return null;
      return {
        isStarting: machine.starting,
        ask() {
          isAsking = true;
        },
      };
    },
    /** Asks before starting the machine on screen, since that costs money. */
    dialog() {
      const machine = machines.get(shown);
      if (!isAsking || !machine?.canStart || machine.starting) return null;
      return confirmDialog({
        key: "machine-start-dialog",
        title: "Start " + shown + "?",
        message: "This starts compute charges.",
        confirmTitle: "Start",
        danger: false,
        focusReturn: "machine-start",
        onCancel: () => {
          isAsking = false;
        },
        onConfirm: () => {
          isAsking = false;
          machine.starting = true;
          machine.error = null;
          control(shown, "resume");
        },
      });
    },
    error: (link) => machines.get(link)?.error ?? null,
    dismiss(link) {
      machines.get(link).error = null;
    },
    leave() {
      shown = null;
      isAsking = false;
    },
    receive(frame) {
      if (hostsKey && frame.id === hostsKey) {
        if (frame.chunk) for (const { item } of frame.result) change(item);
        return true;
      }
      if (providersKey && frame.id === providersKey) {
        if (!frame.error) providers = frame.result.providers;
        if (shown) look(shown);
        return true;
      }
      for (const [link, machine] of machines) {
        if (!machine.key || frame.id !== machine.key) continue;
        answered(link, machine, frame);
        return true;
      }
      return false;
    },
    offline() {
      hostsKey = providersKey = null;
      machines.clear();
      shown = null;
      isAsking = false;
    },
  };
};
