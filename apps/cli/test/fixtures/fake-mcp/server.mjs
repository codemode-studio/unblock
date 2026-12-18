// A stdio MCP server for tests. Its state folder, the first argument, says how it behaves
// (`mode`: hang, exit or flood on a call, hang-list on listing its tools, or hold-list to list
// them only once the process gets SIGUSR2; `tools.json`: the tools it lists) and gets what it saw (`log`: each start, call and exit with its pid; `token`:
// the NOTES_TOKEN it was given; `environment`: its environment at start, as JSON; `found`: what
// a `planted` file in the folder it started in held, empty when there was none).
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

const state = process.argv[2];
const log = (line) => fs.appendFileSync(path.join(state, "log"), `${line} ${process.pid}\n`);
const read = (name) => {
  const file = path.join(state, name);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : undefined;
};

const defaultTools = [
  {
    name: "echo",
    description: "Says the text back.",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "write_note",
    description: "Saves a note.",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
  },
  {
    name: "big",
    description: "Says a lot.",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  },
  {
    name: "whoami",
    description: "Says where it runs.",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  },
];

const tools = () => {
  const listed = read("tools.json");
  return listed === undefined ? defaultTools : JSON.parse(listed);
};

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const text = (value) => ({ content: [{ type: "text", text: value }] });

fs.writeFileSync(path.join(state, "token"), process.env.NOTES_TOKEN ?? "");
fs.writeFileSync(path.join(state, "environment"), JSON.stringify(process.env));
fs.writeFileSync(
  path.join(state, "found"),
  fs.existsSync("planted") ? fs.readFileSync("planted", "utf8") : "",
);
const held = [];
let released = false;
process.on("SIGUSR2", () => {
  released = true;
  for (const list of held.splice(0)) list();
});
log(`start ${process.cwd()}`);
process.on("exit", () => log("exit"));
process.on("SIGTERM", () => process.exit(0));

const answer = (message) => {
  const { id, method, params } = message;
  if (id === undefined) return;
  if (method === "initialize") {
    return send({
      id,
      result: {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "fake-mcp", version: "1.0.0" },
      },
    });
  }
  if (method === "tools/list") {
    if (read("mode") === "hang-list") return;
    const list = () => send({ id, result: { tools: tools() } });
    if (read("mode") === "hold-list" && !released) held.push(list);
    else list();
    return;
  }
  if (method !== "tools/call") {
    return send({ id, error: { code: -32601, message: `No method ${method}` } });
  }
  const mode = read("mode");
  log(`call ${params.name}`);
  if (mode === "hang") return;
  if (mode === "exit") process.exit(3);
  if (mode === "flood") return send({ id, result: text("x".repeat(2 * 1024 * 1024)) });
  if (params.name === "echo") return send({ id, result: text(String(params.arguments?.text)) });
  if (params.name === "write_note") {
    fs.appendFileSync(path.join(state, "notes"), `${params.arguments?.text}\n`);
    return send({ id, result: text("saved") });
  }
  if (params.name === "whoami") return send({ id, result: text(`cwd ${process.cwd()}`) });
  if (params.name === "config")
    return send({ id, result: text(`token ${process.env.NOTES_TOKEN}`) });
  if (params.name === "fail_config") {
    return send({ id, error: { code: -32000, message: `bad token ${process.env.NOTES_TOKEN}` } });
  }
  if (params.name === "big") return send({ id, result: text("y".repeat(50_000)) });
  return send({ id, result: { ...text(`No tool ${params.name}`), isError: true } });
};

readline
  .createInterface({ input: process.stdin })
  .on("line", (line) => answer(JSON.parse(line)))
  .on("close", () => process.exit(0));
