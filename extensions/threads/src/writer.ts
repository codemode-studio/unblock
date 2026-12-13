import type * as GitWriter from "@unblock/extension-git/writer";
import { ExtensionPoint } from "@unblock/sdk";

/** The writer `threads` offers every extension: the agent `threads.writer` names. */
export const point = ExtensionPoint.make<GitWriter.Descriptor, GitWriter.Implementation>(
  "threads/writer",
);
