/**
 * What a crash in an extension's command or stream says to its caller: the
 * error, and where in the extension's own files it happened. `id` is the
 * command's or stream's, which starts with the extension's.
 */
export const crashed = (id: string, defect: unknown) => {
  const extension = id.split(".")[0];
  const [, file, line] =
    (defect instanceof Error &&
      new RegExp(`/${extension}/([^\\s?:()]+)(?:\\?[^\\s:)]*)?:(\\d+):\\d+`).exec(
        defect.stack ?? "",
      )) ||
    [];
  return `it crashed: ${String(defect)}${file === undefined ? "" : ` (${file}:${line})`}`;
};
