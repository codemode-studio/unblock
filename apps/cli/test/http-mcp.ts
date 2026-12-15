interface McpReply {
  readonly id?: number;
  readonly error?: { readonly message: string };
  readonly result?: {
    readonly tools?: ReadonlyArray<{ readonly name: string }>;
    readonly content?: ReadonlyArray<{ readonly text: string }>;
    readonly isError?: boolean;
  };
}

/** Posts one JSON-RPC message to an MCP server over HTTP, as an MCP client does. */
export const post = (
  url: string,
  headers: Record<string, string>,
  body: object,
  signal?: AbortSignal,
) =>
  fetch(url, {
    ...(signal === undefined ? {} : { signal }),
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });

/** The reply to request `id`, from a JSON body or an event stream. */
const replyTo = async (response: Response, id: number) => {
  const body = await response.text();
  const messages = response.headers.get("content-type")?.includes("text/event-stream")
    ? body.split("\n").flatMap((line) => (line.startsWith("data:") ? [line.slice(5)] : []))
    : [body];
  const reply = messages
    .map((message) => JSON.parse(message) as McpReply)
    .find((message) => message.id === id);
  if (reply === undefined) throw new Error(`No reply to request ${id}: ${body}`);
  return reply;
};

/**
 * Initializes a session with the MCP server at `url` as the bearer of
 * `authorization`, sending `headers` with every request.
 */
export const connect = async (
  url: string,
  authorization: string,
  headers: Record<string, string> = {},
) => {
  const initialized = await post(
    url,
    { ...headers, authorization },
    {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0.0.0" },
      },
    },
  );
  await replyTo(initialized, 0);
  const session = {
    ...headers,
    authorization,
    "mcp-session-id": initialized.headers.get("mcp-session-id") ?? "",
    "mcp-protocol-version": "2025-06-18",
  };
  const send = (body: object, signal?: AbortSignal) => post(url, session, body, signal);
  await send({ jsonrpc: "2.0", method: "notifications/initialized" });
  let nextId = 0;
  const request = async (method: string, params: object = {}, signal?: AbortSignal) => {
    nextId += 1;
    const id = nextId;
    return replyTo(await send({ jsonrpc: "2.0", id, method, params }, signal), id);
  };
  /** Calls tool `name`; aborting `signal` closes the request's connection, as a client that went away. */
  const call = async (name: string, input: object, extra: object = {}, signal?: AbortSignal) => {
    const reply = await request("tools/call", { name, arguments: input, ...extra }, signal);
    return { text: reply.result?.content?.[0]?.text ?? "", isError: reply.result?.isError };
  };
  return {
    send,
    tools: async () => ((await request("tools/list")).result?.tools ?? []).map((tool) => tool.name),
    call,
    found: async (query: string) => {
      const { text, isError } = await call("searchTools", { query });
      if (isError === true) throw new Error(text);
      if (!text.startsWith("{")) return [];
      return (JSON.parse(text) as { tools: ReadonlyArray<{ name: string }> }).tools.map(
        (tool) => tool.name,
      );
    },
  };
};
