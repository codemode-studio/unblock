import fs from "node:fs";
import { inSeatbelt } from "../../apps/cli/src/isolated/seatbelt.ts";

/** Libraries of this Node that macOS doesn't bring, by the path they were loaded from and their real one. */
export const libraries = () => {
  process.report.excludeNetwork = true;
  const { sharedObjects } = process.report.getReport();
  return [
    ...new Set(
      sharedObjects
        .filter(
          (each) =>
            !/^\/(?:usr\/lib|System)\//.test(each) &&
            !each.endsWith(".node") &&
            fs.existsSync(each),
        )
        .flatMap((each) => [each, fs.realpathSync.native(each)]),
    ),
  ].filter((each) => each !== fs.realpathSync.native(process.execPath));
};

export const sandboxed = (node, reads, data) =>
  inSeatbelt({
    node: fs.realpathSync.native(node),
    libraries: libraries(),
    reads: reads.map((each) => fs.realpathSync.native(each)),
    data: fs.realpathSync.native(data),
  });
