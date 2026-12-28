import { homedir } from "node:os";

import { ProviderDriverKind, ProviderInstanceId } from "@unblock/orchestration-contracts";
import { expect, it } from "vite-plus/test";

import { group } from "../src/sign-ins.ts";

const claude = (folder: string, own: boolean, label: string) => ({
  id: ProviderInstanceId.make("claudeAgent"),
  name: "Claude Code",
  driver: ProviderDriverKind.make("claudeAgent"),
  available: true,
  hasModels: true,
  auth: { status: "authenticated" as const, label },
  signIn: { folder, own },
});
const shown = (spaces: Parameters<typeof group>[0]) =>
  group(spaces).map((each) => [each.auth?.label, each.signIn?.own, each.spaces]);

it("lists spaces that inherit a sign-in together and one with its own folder apart, shared first", () => {
  expect(
    shown([
      { space: "work", accounts: [claude("~/.claude-work", true, "Claude Team")] },
      { space: "default", accounts: [claude("", false, "Claude Max")] },
      { space: "lab", accounts: [claude("~/.claude-old", false, "Claude Pro")] },
      { space: "client", accounts: [claude(`${homedir()}/.claude-work/`, true, "Claude Team")] },
    ]),
  ).toEqual([
    ["Claude Max", false, ["default", "lab"]],
    ["Claude Team", true, ["work", "client"]],
  ]);
});

it("takes a space's own setting that names the shared folder as the shared sign-in", () => {
  expect(
    shown([
      { space: "work", accounts: [claude("~/.claude-main", true, "Claude Max")] },
      { space: "default", accounts: [claude(`${homedir()}/.claude-main`, false, "Claude Max")] },
    ]),
  ).toEqual([["Claude Max", false, ["work", "default"]]]);
});
