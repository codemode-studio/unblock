/** Where this machine's kernel keeps the image of each project on a linked machine, by project. */
const copies = new Map();
/** The icon each project's machine found in its folder, by project. */
const automatic = new Map();

const written = (path) => path.replace(/[%?#]/g, encodeURIComponent);
const pathOf = ({ id, faviconPath }) => faviconPath ?? automatic.get(id);

function imageAt(project, path) {
  const { id, machine, workspaceRoot } = project;
  if (!path) return null;
  if (!machine) return { faviconPath: written(path), workspaceRoot };
  const copy = copies.get(id);
  if (copy?.from !== workspaceRoot + "/" + path) return null;
  const name = copy.path.lastIndexOf("/") + 1;
  return { faviconPath: written(copy.path.slice(name)), workspaceRoot: copy.path.slice(0, name) };
}

const chosenIcon = (project) =>
  project.projectIcon
    ? { projectIcon: project.projectIcon }
    : imageAt(project, project.faviconPath);
const automaticIcon = (project) => imageAt(project, automatic.get(project.id));

/**
 * What `project` is drawn as: its own icon, or else the first one `others` of its repository have.
 * One that somebody chose comes before any that was found.
 */
function lookOf(project, others) {
  const same = [project, ...others];
  const first = (iconOf) => same.values().map(iconOf).find(Boolean);
  return { title: project.title, ...(first(chosenIcon) ?? first(automaticIcon)) };
}

/** Notes the icons `machine`, or this one, found for the `projects` it listed. */
function listed(projects, machine) {
  for (const { id, automaticIconPath } of projects) {
    const key = machine ? machine + "/" + id : id;
    if (automaticIconPath) automatic.set(key, automaticIconPath);
    else automatic.delete(key);
  }
}

/** Asks once for the image of `project`, which one of its `rows` can show, noting that in `asked`. */
function ask(project, rows, asked, invoke) {
  const path = pathOf(project);
  if (project.projectIcon || !path) return;
  const from = project.workspaceRoot + "/" + path;
  if (asked.get(project.id)?.from === from) return;
  const thread = rows.find(({ projectId }) => projectId === project.id);
  if (!thread) return;
  const input = { threadId: thread.threadId, path: written(from), machine: project.machine };
  asked.set(project.id, { from, key: invoke("threads.file", input, null) });
}

/** Whether `frame` answered one of `asked`. */
function receive(asked, { id: key, error, result }) {
  for (const [id, request] of asked) {
    if (request.key !== key) continue;
    if (!error) copies.set(id, { from: request.from, path: result.path });
    return true;
  }
  return false;
}

function forget(machine) {
  for (const icons of [copies, automatic])
    for (const id of icons.keys()) if (id.startsWith(machine + "/")) icons.delete(id);
}

function restore(saved) {
  for (const { id, from, path } of saved?.copies ?? []) copies.set(id, { from, path });
  for (const { id, path } of saved?.automatic ?? []) automatic.set(id, path);
}

const snapshot = () => ({
  copies: [...copies].map(([id, copy]) => ({ id, ...copy })),
  automatic: [...automatic].map(([id, path]) => ({ id, path })),
});

module.exports = { lookOf, listed, ask, receive, forget, restore, snapshot };
