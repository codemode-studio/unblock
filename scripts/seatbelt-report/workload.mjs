// What an extension's process does: uses its data folder, then loads the code every one runs.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import { DatabaseSync } from "node:sqlite";

const [data, child] = process.argv.slice(2);
const at = (name) => `${data}/${name}`;
fs.mkdirSync(at("folder"), { recursive: true });
fs.writeFileSync(at("a"), "one");
fs.appendFileSync(at("a"), "two");
fs.copyFileSync(at("a"), at("b"));
fs.renameSync(at("b"), at("folder/c"));
fs.chmodSync(at("a"), 0o600);
fs.utimesSync(at("a"), 1, 1);
fs.truncateSync(at("a"), 1);
if (fs.readFileSync(at("folder/c"), "utf8") !== "onetwo") throw new Error("not what was written");
fs.realpathSync(at("a"));
fs.statfsSync(data);
fs.readdirSync(data);
fs.rmSync(at("folder"), { recursive: true });
const database = new DatabaseSync(at("x.db"));
database.exec("pragma journal_mode=wal; create table if not exists a(b); insert into a values(1)");
database.close();
const attempt = (run) => {
  try {
    return run();
  } catch (error) {
    return String(error);
  }
};
process.stdout.write(
  `${JSON.stringify({
    random: crypto.randomBytes(4).length,
    signed: crypto.createHash("sha256").update("a").digest("hex").slice(0, 8),
    cores: os.availableParallelism(),
    cpus: attempt(() => os.cpus().length),
    memory: os.totalmem(),
    page: process.memoryUsage().rss > 0,
    release: os.release(),
    machine: os.machine(),
    zone: new Date(0).toString(),
    host: attempt(() => os.hostname()),
    user: attempt(() => os.userInfo().username),
    load: attempt(() => os.loadavg().length),
    interfaces: attempt(() => Object.keys(os.networkInterfaces()).length > 0),
  })}\n`,
);
await import(child);
