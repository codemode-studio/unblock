/** The shapes a machine is shown as: the value its setting keeps, its title and its icon. */
const SHAPES = [
  ["server", "Server", "servers"],
  ["cloud", "Cloud VM", "cloud"],
  ["linux", "Linux/WSL", "linux"],
  ["desktop", "Desktop", "machines"],
  ["laptop", "Laptop", "laptop"],
  ["mini-pc", "Mini PC", "mini-pc"],
  ["workstation", "Workstation", "workstation"],
];

/** The icon of each machine: the one `chosen` for its id, or else what its hardware says it is. */
module.exports = function createMachineIcons({ invoke, chosen }) {
  const detected = new Map();
  const detecting = new Map();
  /** The links by name, and the names of those whose machine has answered. */
  let links = new Map();
  const answered = new Set();
  let linksKey = null;
  let isRead = false;
  let hereId = null;

  function of(id) {
    const shape = chosen()?.[id] ?? detected.get(id);
    return SHAPES.find(([each]) => each === shape)?.[2] ?? "machines";
  }

  function detect({ machine: id, level }) {
    if (level !== "full-access" || detected.has(id) || [...detecting.values()].includes(id)) return;
    detecting.set(invoke("machines.call", { machine: id, command: "machines.status" }), id);
  }

  return {
    SHAPES,
    of,
    detect,
    detectedOf: (id) => detected.get(id),
    here: () => of(hereId),
    linked: (name) => of(links.get(name)?.machine),
    idOf: (name) => links.get(name)?.machine,
    /** The name of the link to the machine with that id. */
    linkTo: (id) => links.values().find(({ machine }) => machine === id)?.name,
    isHere: (id) => id === hereId,
    /** Whether this machine is known to have no link to the one with that id. */
    isUnlinked: (id) =>
      isRead && id !== hereId && !links.values().some(({ machine }) => machine === id),
    setHere(machine) {
      hereId = machine.machine;
      detected.set(hereId, machine.detected);
    },
    readLinks() {
      linksKey = invoke("machines.links", {});
    },
    answers(name) {
      answered.add(name);
      if (links.has(name)) detect(links.get(name));
    },
    receive(frame) {
      if (linksKey && frame.id === linksKey) {
        linksKey = null;
        if (frame.error) return true;
        links = new Map(frame.result.links.map((link) => [link.name, link]));
        isRead = true;
        for (const name of answered) if (links.has(name)) detect(links.get(name));
        return true;
      }
      const id = detecting.get(frame.id);
      if (!id) return false;
      detecting.delete(frame.id);
      if (!frame.error) detected.set(id, frame.result.output.detected);
      return true;
    },
    remember: () => ({
      here: hereId,
      detected: [...detected],
      links: links
        .values()
        .map(({ name, machine, level }) => ({ name, machine, level }))
        .toArray(),
    }),
    recall(saved) {
      hereId = saved.here;
      for (const [id, shape] of saved.detected) detected.set(id, shape);
      links = new Map(saved.links.map((link) => [link.name, link]));
    },
    disconnect() {
      linksKey = null;
      detecting.clear();
      answered.clear();
    },
  };
};
