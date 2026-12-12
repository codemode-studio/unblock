import * as NodeFS from "node:fs";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const log = process.env.LOOPBACK_ONLY_LOG;
const fetchFromNode = globalThis.fetch;

globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (LOOPBACK.has(url.hostname)) return fetchFromNode(input, init);
  if (log !== undefined) {
    NodeFS.appendFileSync(log, `${process.env.UNBLOCK_HOME ?? "no home"}: ${url.origin}\n`);
  }
  return Promise.reject(new TypeError(`A test kernel may reach only loopback, not ${url.host}.`));
};
