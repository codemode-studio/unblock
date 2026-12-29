import * as fs from "node:fs";
import * as pathFor from "node:path";

const original = globalThis.fetch;
let state = "idle";
let ip = "203.0.113.10";
const id = "bx_23456789";
const path = "/api/v1/sandboxes";
let identity: string | undefined;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== "boat.dev") return original(input, init);
  if (url.pathname === "/api/box/oauth2/token") {
    const params = new URLSearchParams(String(init?.body));
    if (
      params.get("client_id") !== "boatapp_wXErVjnkqUrMNdNBzs1lrNdf" ||
      params.has("client_secret") ||
      params.get("code") !== "test-code" ||
      !params.get("code_verifier")
    )
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    return Response.json({
      access_token: "boat_test_access",
      refresh_token: "boatrt_test_refresh",
      expires_in: 3600,
      scope: "sandbox.read ssh sandbox.stop sandbox.resume account.read",
      token_type: "Bearer",
    });
  }
  if (url.pathname === "/api/box/oauth2/revoke")
    return new Response(null, {
      status: String(init?.body) === "token=boatrt_test_refresh" ? 200 : 400,
    });
  if (new Headers(init?.headers).get("authorization") !== "Bearer boat_test_access")
    return new Response(null, { status: 401 });
  const hosts = process.env.FAKE_SSH_HOMES;
  const awakeSince =
    hosts && fs.existsSync(pathFor.join(hosts, "restarted"))
      ? "2026-12-29T13:00:00Z"
      : "2026-12-29T10:00:00Z";
  const sandbox = {
    id,
    sshEndpoint: ip + ":22001",
    ...(url.searchParams.get("include") === "awakeSince" ? { awakeSince } : {}),
    name: "Test",
    access: "owner",
    snapshots: true,
    state,
  };
  switch (url.pathname) {
    case path:
      return Response.json({ ok: true, sandboxes: [sandbox] });
    case path + "/" + id:
      return Response.json({ ok: true, sandbox });
    case path + "/" + id + "/sshkey": {
      const { key } = JSON.parse(String(init?.body));
      if (
        typeof key !== "string" ||
        !key.startsWith("ssh-ed25519 ") ||
        (identity && key !== identity)
      )
        return new Response(null, { status: 403 });
      identity = key;
      if (hosts) {
        const dir = pathFor.join(hosts, ip, ".ssh");
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(pathFor.join(dir, "authorized_keys"), key + "\n");
      }
      return Response.json({
        ok: true,
        success: true,
        sshUser: "user",
        sshEndpoint: ip + ":22001",
        hostKey: ip.endsWith(".11")
          ? "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPr1dcSWBRz3Ls8yiRoO+2i9Q2mA4tVN6iK7WU+eaEa6"
          : "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBn1dcSWBRz3Ls8yiRoO+2i9Q2mA4tVN6iK7WU+eaEa6",
      });
    }
    case "/api/v1/me":
      return Response.json({ ok: true, user: { zeroDataRetention: false } });
    case path + "/" + id + "/stop":
      state = "archived";
      break;
    case path + "/" + id + "/resume":
      state = "idle";
      ip = "203.0.113.11";
      break;
    default:
      return new Response(null, { status: 404 });
  }
  return Response.json({ ok: true, id, status: state });
};
