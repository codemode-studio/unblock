import * as NodeFS from "node:fs";
import { registerHooks } from "node:module";

const file = process.env.RECORD_MODULES_FILE;
const loaded: Array<string> = [];

registerHooks({
  resolve: (specifier, context, next) => {
    const resolved = next(specifier, context);
    loaded.push(resolved.url);
    return resolved;
  },
});

process.on("exit", () => {
  if (file !== undefined) NodeFS.writeFileSync(file, loaded.join("\n"));
});
