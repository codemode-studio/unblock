/** Where this machine's kernel keeps the image of each project on a linked machine, by project. */
const copies = new Map();

const written = (path) => path.replace(/[%?#]/g, encodeURIComponent);
const pathThere = ({ workspaceRoot, faviconPath }) => workspaceRoot + "/" + faviconPath;

function iconOf(project) {
  const { id, machine, projectIcon, faviconPath, workspaceRoot } = project;
  if (projectIcon) return { projectIcon };
  if (!faviconPath) return null;
  if (!machine) return { faviconPath, workspaceRoot };
  const copy = copies.get(id);
  if (copy?.from !== pathThere(project)) return null;
  const name = copy.path.lastIndexOf("/") + 1;
  return { faviconPath: written(copy.path.slice(name)), workspaceRoot: copy.path.slice(0, name) };
}

/** What `project` is drawn as: its own icon, or else the first one `others` of its repository have. */
function lookOf(project, others) {
  const icon = [project, ...others].values().map(iconOf).find(Boolean);
  return { title: project.title, ...icon };
}

/** Asks once for the image of `project`, which one of its `rows` can show, noting that in `asked`. */
function ask(project, rows, asked, invoke) {
  if (project.projectIcon || !project.faviconPath || asked.has(project.id)) return;
  const thread = rows.find(({ projectId }) => projectId === project.id);
  if (!thread) return;
  const from = pathThere(project);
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
  for (const id of copies.keys()) if (id.startsWith(machine + "/")) copies.delete(id);
}

function restore(saved) {
  for (const { id, from, path } of Array.isArray(saved) ? saved : [])
    if ([id, from, path].every((each) => typeof each === "string")) copies.set(id, { from, path });
}

const snapshot = () => [...copies].map(([id, copy]) => ({ id, ...copy }));

module.exports = { lookOf, ask, receive, forget, restore, snapshot };
