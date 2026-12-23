import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { foreignIdentity } from "./foreign-certificate.ts";
import { git } from "./fake-git-server.ts";

/**
 * Git's own HTTP server over TLS on a loopback port, serving the repositories
 * in `folder` to whoever signs in with `accounts`. `/forbidden/` refuses every
 * account and `/moved/` redirects. Dispose of it to close it.
 */
export const privateGitServer = async (
  folder: string,
  accounts: Readonly<Record<string, string>>,
) => {
  const backend = NodePath.join(git(folder, "--exec-path"), "git-http-backend");
  const signIns: Array<string> = [];
  const server = NodeHttps.createServer(foreignIdentity("p-256"), (request, response) => {
    const url = new URL(request.url ?? "/", "https://localhost");
    if (url.pathname.startsWith("/moved/")) {
      response.writeHead(302, { location: "https://localhost:1/elsewhere.git" }).end();
      return;
    }
    const [user = "", password = ""] = Buffer.from(
      request.headers.authorization?.replace(/^Basic /, "") ?? "",
      "base64",
    )
      .toString()
      .split(":");
    if (user !== "") signIns.push(`${user}:${password}`);
    if (user === "" || accounts[user] !== password) {
      response.writeHead(401, { "www-authenticate": 'Basic realm="private"' }).end();
      return;
    }
    if (url.pathname.startsWith("/forbidden/")) {
      response.writeHead(403).end(`refused ${password}`);
      return;
    }
    const answering = NodeChildProcess.spawn(backend, {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: folder,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
        GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
        REMOTE_USER: user,
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    request.pipe(answering.stdin);
    answering.stdin.on("error", () => {});
    const chunks: Array<Buffer> = [];
    answering.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    answering.once("close", () => {
      const answer = Buffer.concat(chunks);
      const end = answer.indexOf("\r\n\r\n");
      const headers = answer.subarray(0, end).toString().split("\r\n");
      const status = headers.find((line) => line.startsWith("Status: "))?.slice(8, 11);
      for (const line of headers) {
        const at = line.indexOf(": ");
        if (!line.startsWith("Status: ")) response.setHeader(line.slice(0, at), line.slice(at + 2));
      }
      response.writeHead(Number(status ?? 200)).end(answer.subarray(end + 4));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const host = `localhost:${(server.address() as NodeNet.AddressInfo).port}`;
  return {
    host,
    url: (repository: string) => `https://${host}/${repository}`,
    /** Every user and password sent to the server. */
    signIns,
    [Symbol.asyncDispose]: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
};

/** Writes a Git config whose credential helper answers for `host` from a file `signInAs`
 * writes, and prints the sign-in to its error output as well. */
export const credentialHelper = (home: string, host: string) => {
  NodeFS.mkdirSync(home, { recursive: true });
  const helper = NodePath.join(home, "helper");
  const saved = NodePath.join(home, "saved");
  NodeFS.writeFileSync(
    helper,
    `#!/bin/sh\n[ "$1" = get ] || exit 0\ncat ${JSON.stringify(saved)}\ncat ${JSON.stringify(saved)} >&2\n`,
    { mode: 0o700 },
  );
  const settings = [
    [`credential.https://${host}.helper`, helper],
    [`http.https://${host}.sslVerify`, "false"],
  ] as const;
  const config = NodePath.join(home, ".gitconfig");
  for (const [key, value] of settings) git(home, "config", "--file", config, key, value);
  return {
    config,
    settings,
    signInAs: (user: string, password: string) =>
      NodeFS.writeFileSync(saved, `username=${user}\npassword=${password}\n`),
  };
};
