import * as NodeCrypto from "node:crypto";

import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  base32,
  codeFingerprint,
  DeviceName,
  deviceNameFrom,
  PairingCode,
  PairingPhrase,
  phraseOf,
} from "../src/machine.ts";

const isCode = Schema.is(PairingCode);
const isPhrase = Schema.is(PairingPhrase);

describe("machine contracts", () => {
  it("encodes base32 as RFC 4648 does, in lowercase without padding", () => {
    expect(
      ["", "f", "fo", "foo", "foob", "fooba", "foobar"].map((text) => base32(Buffer.from(text))),
    ).toEqual(["", "my", "mzxq", "mzxw6", "mzxw6yq", "mzxw6ytb", "mzxw6ytboi"]);
  });

  it("makes codes the PairingCode schema accepts, and refuses anything else", () => {
    const digest = NodeCrypto.createHash("sha256").update("kernel key").digest();
    const code = `un1-${codeFingerprint(digest)}-${base32(NodeCrypto.randomBytes(10))}`;

    expect(isCode(code)).toBe(true);
    expect(isCode(code.toUpperCase())).toBe(false);
    expect(isCode(`${code}a`)).toBe(false);
    expect(isCode(code.replace("un1-", "un2-"))).toBe(false);
  });

  it("shows the same phrase for the same exporter bytes, in the PairingPhrase format", () => {
    const binding = Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 255]);

    expect(phraseOf(binding)).toBe("AAAQ-EAYE-AUDP-6");
    expect(isPhrase(phraseOf(NodeCrypto.randomBytes(8)))).toBe(true);
    expect(isPhrase("AAAQ-EAYE-AUDP-7")).toBe(false);
  });

  it("refuses a name that could change what the rest of a line on another screen says", () => {
    const isName = Schema.is(DeviceName);

    expect(["laptop", "", `mac-${"1".repeat(80)}.local`].map(deviceNameFrom).map(isName)).toEqual([
      true,
      true,
      true,
    ]);
    expect(["laptop", "Ana's MacBook", "café 2"].map(isName)).toEqual([true, true, true]);
    expect(
      [
        "\u001b[1A\u001b[2Klaptop",
        "laptop\u0007",
        "laptop\u009b2J",
        "laptop\u007f",
        "\u202eNIGOL",
        "lap\u2066top",
        "lap\u200btop",
        "lap\u2028top",
        "lap\ntop",
      ].map(isName),
    ).toEqual(Array(9).fill(false));
  });
});
