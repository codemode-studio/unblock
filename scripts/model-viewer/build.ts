import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const here = import.meta.dirname;
const three = path.join(here, "../node_modules/three");
const out = path.join(here, "../../apps/app/assets/model-viewer");
const draco = path.join(three, "examples/jsm/libs/draco");

execFileSync(
  "bun",
  ["build", "viewer.js", "--minify", "--format=esm", "--outfile", path.join(out, "viewer.js")],
  { cwd: here, stdio: "inherit" },
);
for (const name of ["draco_decoder.wasm", "draco_wasm_wrapper.js"]) {
  fs.copyFileSync(path.join(draco, "gltf", name), path.join(out, name));
}
fs.copyFileSync(path.join(three, "LICENSE"), path.join(out, "LICENSE-THREE"));
