/**
 * A secret a person pasted, kept out of their message, as Markdown: `[NAME](un-secret://v1/<file>)`.
 * The views write it (`extensions/threads/views/secrets.js`).
 */
const SECRET = /\[([A-Za-z_][A-Za-z0-9_]{0,63})\]\(un-secret:\/\/v1\/([^\s)]{1,8000})\)/g;

const fileOf = (path: string) => {
  try {
    return decodeURIComponent(path);
  } catch {
    return undefined;
  }
};

/** `text` for the agent, each secret in it by its name and told at the end where it is. */
export const withKeptSecrets = (text: string) => {
  const files = new Map<string, string>();
  const said = text.replace(SECRET, (source, name: string, path: string) => {
    const file = fileOf(path);
    if (file === undefined) return source;
    files.set(file, name);
    return `[secret ${name}]`;
  });
  if (files.size === 0) return text;
  const listed = JSON.stringify(Array.from(files, ([file, name]) => ({ name, file })))
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
  return `${said}\n\n<secrets>\nThe user gave you these secrets, each in a file. Use one only inside a command, as in "$(cat <file>)", and never print it or write it anywhere else.\n${listed}\n</secrets>`;
};

/** `text` with each secret by its name alone. */
export const keptSecretsToPlainText = (text: string) => text.replace(SECRET, "$1");
