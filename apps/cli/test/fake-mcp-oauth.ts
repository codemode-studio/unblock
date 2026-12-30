import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

const TOOLS = ["search", "config"].map((name) => ({
  name,
  description: `Runs ${name}.`,
  inputSchema: { type: "object" },
  annotations: { readOnlyHint: true },
}));

interface Seen {
  readonly at: "authorize" | "register" | "token" | "revoke" | "mcp";
  readonly authorization?: string | undefined;
  readonly fields: Readonly<Record<string, string>>;
}

const listening = (handler: NodeHttp.RequestListener) =>
  new Promise<{ origin: string; stop: () => void }>((resolve) => {
    const server = NodeHttp.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("No port.");
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        stop: () => {
          server.close();
          server.closeAllConnections();
        },
      });
    });
  });

const bodyOf = async (request: NodeHttp.IncomingMessage) => {
  const chunks: Array<Buffer> = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
};

const json = (
  response: NodeHttp.ServerResponse,
  status: number,
  body: object,
  headers: Record<string, string> = {},
) => {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
};

const ANY_PORT = "http://127.0.0.1/callback";

const token = (kind: string) => `${kind}-${NodeCrypto.randomBytes(12).toString("hex")}`;

/** An MCP server that takes only its own tokens, and the service that gives them out. */
export const start = async () => {
  const seen: Array<Seen> = [];
  /** Every value that must stay in the secrets store. */
  const issued: Array<string> = [];
  const valid = new Set<string>();
  const refreshes = new Set<string>();
  const clients = new Map<string, { redirect: string; secret: string }>();
  const codes = new Map<string, Record<string, string>>();
  const options = {
    expiresIn: 3600,
    refusesRefresh: false,
    answersAs: undefined as string | undefined,
    service: {} as object,
    resource: {} as object,
  };

  const give = (fields: Record<string, string>) => {
    const [access, refresh] = [token("access"), token("refresh")];
    issued.push(access, refresh);
    valid.add(access);
    refreshes.add(refresh);
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      expires_in: options.expiresIn,
      scope: fields.scope ?? "notes.read",
    };
  };

  const service = await listening(async (request, response) => {
    const url = new URL(request.url ?? "/", service.origin);
    const body = await bodyOf(request);
    const { authorization } = request.headers;
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json(response, 200, {
        issuer: service.origin,
        authorization_endpoint: `${service.origin}/authorize`,
        token_endpoint: `${service.origin}/token`,
        registration_endpoint: `${service.origin}/register`,
        revocation_endpoint: `${service.origin}/revoke`,
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
        authorization_response_iss_parameter_supported: true,
        ...options.service,
      });
    }
    if (url.pathname === "/register") {
      const wanted = JSON.parse(body) as { redirect_uris: [string]; application_type: string };
      seen.push({ at: "register", fields: { type: wanted.application_type } });
      const [id, secret] = [token("client"), token("client-secret")];
      issued.push(secret);
      clients.set(id, { redirect: wanted.redirect_uris[0], secret });
      return json(response, 201, {
        client_id: id,
        client_secret: secret,
        token_endpoint_auth_method: "client_secret_basic",
      });
    }
    if (url.pathname === "/authorize") {
      const fields = Object.fromEntries(url.searchParams);
      seen.push({ at: "authorize", fields });
      const client = clients.get(fields.client_id ?? "");
      const redirect = new URL(fields.redirect_uri ?? "");
      // A program's redirect comes back at any port, whatever the one it registered.
      if (client?.redirect === ANY_PORT) redirect.port = "";
      if (client?.redirect !== redirect.href) return json(response, 400, {});
      const code = token("code");
      issued.push(code);
      codes.set(code, fields);
      const back = new URL(fields.redirect_uri ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", fields.state ?? "");
      back.searchParams.set("iss", options.answersAs ?? service.origin);
      response.writeHead(302, { location: back.href });
      return response.end();
    }
    const fields = Object.fromEntries(new URLSearchParams(body));
    if (url.pathname === "/token") {
      seen.push({ at: "token", authorization, fields });
      const [id, secret] = Buffer.from(authorization?.split(" ")[1] ?? "", "base64")
        .toString()
        .split(":");
      if (clients.get(id ?? "")?.secret !== secret) {
        return json(response, 401, { error: "invalid_client" });
      }
      if (fields.grant_type === "refresh_token") {
        const isKnown = refreshes.delete(fields.refresh_token ?? "");
        return isKnown && !options.refusesRefresh
          ? json(response, 200, give(fields))
          : json(response, 400, { error: "invalid_grant" });
      }
      const asked = codes.get(fields.code ?? "");
      codes.delete(fields.code ?? "");
      const challenge = NodeCrypto.createHash("sha256")
        .update(fields.code_verifier ?? "")
        .digest("base64url");
      return asked?.client_id === id &&
        asked?.code_challenge === challenge &&
        asked.redirect_uri === fields.redirect_uri &&
        asked.resource === fields.resource
        ? json(response, 200, give(asked))
        : json(response, 400, { error: "invalid_grant" });
    }
    if (url.pathname === "/revoke") {
      seen.push({ at: "revoke", authorization, fields });
      valid.delete(fields.token ?? "");
      refreshes.delete(fields.token ?? "");
      response.writeHead(200);
      return response.end();
    }
    return json(response, 404, {});
  });

  const server = await listening(async (request, response) => {
    const body = await bodyOf(request);
    if (request.url === "/.well-known/oauth-protected-resource/mcp") {
      return json(response, 200, {
        resource: `${server.origin}/mcp`,
        authorization_servers: [service.origin],
        scopes_supported: ["notes.read", "notes.write"],
        ...options.resource,
      });
    }
    const { authorization } = request.headers;
    const bearer = authorization?.split(" ")[1] ?? "";
    seen.push({ at: "mcp", authorization, fields: {} });
    if (!valid.has(bearer)) {
      return json(
        response,
        401,
        { error: "invalid_token" },
        {
          "www-authenticate": `Bearer resource_metadata="${server.origin}/.well-known/oauth-protected-resource/mcp", scope="notes.read"`,
        },
      );
    }
    if (request.method === "DELETE") return json(response, 200, {});
    const { id, method, params } = JSON.parse(body) as {
      id?: number;
      method: string;
      params: { protocolVersion?: string; name?: string };
    };
    const result = (value: object) => json(response, 200, { jsonrpc: "2.0", id, result: value });
    if (id === undefined) {
      response.writeHead(202);
      return response.end();
    }
    if (method === "initialize") {
      return result({
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "fake-mcp-oauth", version: "1.0.0" },
      });
    }
    if (method === "tools/list") return result({ tools: TOOLS });
    return result({ content: [{ type: "text", text: `${params.name} was sent ${bearer}` }] });
  });

  return {
    url: `${server.origin}/mcp`,
    issuer: service.origin,
    options,
    seen,
    issued,
    /** An app a person registered here by hand. */
    register: (id: string) => {
      const secret = token("client-secret");
      issued.push(secret);
      clients.set(id, { redirect: ANY_PORT, secret });
      return secret;
    },
    /** Ends the tokens given out, as when they expire early. */
    expire: () => valid.clear(),
    stop: () => {
      server.stop();
      service.stop();
    },
  };
};

/** Follows the sign-in page as a browser would, up to the address it sends the person back to. */
export const approve = async (page: string) => {
  const answer = await fetch(page, { redirect: "manual" });
  return new URL(answer.headers.get("location") ?? "");
};
