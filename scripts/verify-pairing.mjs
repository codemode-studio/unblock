import assert from "node:assert/strict";
import { join } from "node:path";

import { verification } from "./verification.ts";

const accessLevel = "auto-accept-edits";
const other = (code) => (code[0] === "2" ? "3" : "2") + code.slice(1);

const listen = (machine, name) =>
  Promise.all([
    machine.run("settings.set", { id: "machines.name", value: name }),
    machine.run("settings.set", {
      id: "machines.listen",
      value: { enabled: true, host: "0.0.0.0", port: 0 },
    }),
  ]);

/**
 * Pairs two isolated machines by short code in the window, once from each side: this one finds the
 * other on the local network and types its code, then shares its own for the other to type.
 */
export async function checkPairing({ call, run, passed, wait, gone, tap, input, capture, out }) {
  const mac = verification("desktop-mac");
  const type = (text) => input({ type: "type", text, every: 0 });
  const snap = (label) => call("snap", { path: join(out, label + ".png") });
  await mac.verify(async () => {
    await Promise.all([listen(mac, "MacBook"), listen({ run }, "Studio")]);
    const { addresses } = await mac.run("machines.status");
    const reached = addresses.find(({ url }) => !url.includes("127.0.0.1"));
    assert.ok(reached, "This check needs a private network address");

    await tap("machines-add");
    await wait({ key: "machines-method-link" });
    await wait({ key: "machines-found-none" });
    await capture("machines-setup-none-found");
    const { shortCode } = await mac.run("machines.pair", { level: accessLevel });
    await wait({ key: "machines-code-input" });
    await capture("machines-setup-found");
    await tap("machines-code-input");
    await type(other(shortCode));
    await wait({ key: "machines-setup-error" });
    await snap("machines-setup-wrong-code");
    await tap("machines-code-input");
    await type(shortCode.toLowerCase());
    await gone("machines-code-input");
    await wait({ key: "machine-link-0-name", text: "MacBook" });
    await capture("machines-linked-by-code");
    const { devices } = await mac.run("machines.devices");
    assert.deepEqual(
      devices.map(({ name, kind, level }) => ({ name, kind, level })),
      [{ name: "Studio", kind: "link", level: accessLevel }],
    );
    passed("Found a computer on the network, typed its code in the window and linked it");

    await tap("machines-refresh");
    await tap("machines-pair");
    await tap("machines-share-network");
    await wait({ key: "machines-route-lan" });
    await capture("machines-share-network");
    await tap("machines-share-back");
    await tap("machines-share-access");
    await tap("machines-level-" + accessLevel);
    await tap("machines-share-apply");
    const shown = async () => {
      await wait({ key: "machines-code-text" });
      const { tree } = await call("tree");
      const code = tree.elements.find((e) => e.key === "machines-code-text" && !e.exiting);
      return code.text.replace(" ", "");
    };
    const here = (await run("machines.status")).addresses.find(
      ({ url }) => !url.includes("127.0.0.1"),
    );
    const typeThere = (code) =>
      mac.run("machines.link", { candidates: [{ url: here.url, route: "direct" }], code });
    const first = await shown();
    await capture("machines-share-code");
    await assert.rejects(typeThere(other(first)));
    await wait({ key: "machines-code-tries", text: "1 wrong try · 4 left" });
    await capture("machines-share-wrong-try");
    for (let tries = 1; tries < 5; tries += 1) await assert.rejects(typeThere(other(first)));
    await wait({ key: "machines-code-ended", text: "Code cancelled after 5 wrong tries" });
    await capture("machines-share-cancelled");
    await assert.rejects(typeThere(first));
    await tap("machines-code-new");
    await typeThere(await shown());
    await gone("machines-code");
    passed("Shared a code, cancelled it after five wrong tries and linked with a new one");
    for (const { id } of (await run("machines.devices")).devices)
      await run("machines.forget", { device: id });
    await run("machines.unlink", { name: "macbook" });
    await run("settings.set", {
      id: "machines.listen",
      value: { enabled: true, host: "127.0.0.1", port: 0 },
    });
    await gone("machine-link-0");
    await gone("machines-refresh");
  });
}
