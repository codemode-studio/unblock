// An MCP server over streamable HTTP for tests, on 127.0.0.1 at a port the system picks, which it
// prints as its first line. Its state folder, the first argument, says how it behaves (`mode`:
// words: hang or flood on a call, unauthorized for every message, redirect every message to the URL
// in `redirect`, or hang-close, holding a session's end until a POST to /release; `tools.json`: the
// tools it lists) and gets what it saw (`requests`: each request's method, URL, headers and body as
// a JSON line; `log`: each session's start, call and end, an end dropped before its release, each
// release with how many ends it answered, and a flood's connection closing).
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";

const state = process.argv[2];
const log = (line) => fs.appendFileSync(path.join(state, "log"), `${line}\n`);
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
    name: "config",
    description: "Says the token it was sent.",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  },
  {
    name: "fail_config",
    description: "Fails with the token it was sent.",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  },
];
const tools = () => {
  const listed = read("tools.json");
  return listed === undefined ? defaultTools : JSON.parse(listed);
};

let sessions = 0;
const held = [];
const modes = () => (read("mode") ?? "").split(/\s+/).filter(Boolean);

const json = (response, status, body, headers = {}) => {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
};
const text = (value) => ({ content: [{ type: "text", text: value }] });

const flood = (request, response) => {
  response.writeHead(200, { "content-type": "application/json" });
  const chunk = Buffer.alloc(64 * 1024, "x");
  let open = true;
  const pump = () => {
    let more = open;
    while (more) more = open && response.write(chunk);
  };
  response.on("drain", pump);
  response.on("close", () => {
    open = false;
    log("flood-closed");
  });
  pump();
};

const answer = (request, response, message) => {
  const session = request.headers["mcp-session-id"];
  const { id, method, params } = message;
  if (id === undefined) {
    response.writeHead(202);
    return response.end();
  }
  if (method === "initialize") {
    sessions += 1;
    const started = `session-${sessions}`;
    log(`start ${started}`);
    return json(
      response,
      200,
      {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fake-mcp-http", version: "1.0.0" },
        },
      },
      { "mcp-session-id": started },
    );
  }
  if (method === "tools/list")
    return json(response, 200, { jsonrpc: "2.0", id, result: { tools: tools() } });
  if (method !== "tools/call") {
    return json(response, 200, {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `No method ${method}` },
    });
  }
  log(`call ${params.name} ${session}`);
  const mode = modes();
  if (mode.includes("hang")) return;
  if (mode.includes("flood")) return flood(request, response);
  const token = request.headers["x-notes-token"] ?? "";
  const result = (value) => json(response, 200, { jsonrpc: "2.0", id, result: value });
  if (params.name === "echo") return result(text(String(params.arguments?.text)));
  if (params.name === "config") return result(text(`token ${token}`));
  if (params.name === "fail_config") {
    return json(response, 200, {
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message: `bad token ${token}` },
    });
  }
  return result({ ...text(`No tool ${params.name}`), isError: true });
};

const server = http.createServer((request, response) => {
  if (request.url === "/release") {
    const waiting = held.splice(0);
    log(`released ${waiting.length}`);
    for (const each of waiting) {
      each.writeHead(200);
      each.end();
    }
    response.writeHead(200);
    return response.end();
  }
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    fs.appendFileSync(
      path.join(state, "requests"),
      `${JSON.stringify({ method: request.method, url: request.url, headers: request.headers, body })}\n`,
    );
    const mode = modes();
    if (request.method === "DELETE") {
      const session = request.headers["mcp-session-id"];
      log(`end ${session}`);
      if (mode.includes("hang-close")) {
        held.push(response);
        response.on("close", () => {
          if (response.writableFinished) return;
          held.splice(held.indexOf(response), 1);
          log(`end-dropped ${session}`);
        });
        return;
      }
      response.writeHead(200);
      return response.end();
    }
    if (mode.includes("unauthorized")) return json(response, 401, { error: "unauthorized" });
    if (mode.includes("redirect")) {
      response.writeHead(307, { location: read("redirect") });
      return response.end();
    }
    answer(request, response, JSON.parse(body));
  });
});

server.listen(0, "127.0.0.1", () => {
  process.stdout.write(`${server.address().port}\n`);
});
process.on("SIGTERM", () => process.exit(0));
