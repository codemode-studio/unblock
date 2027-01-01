import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { expect, it } from "vite-plus/test";

const mod: { exports: unknown } = { exports: {} };
NodeVM.runInNewContext(
  NodeFS.readFileSync(NodePath.join(import.meta.dirname, "../views/address.js"), "utf8"),
  { module: mod },
);
const addressOf = mod.exports as (typed: string, engine?: string) => string;

it("opens what is an address and searches for the rest", () => {
  for (const address of [
    "https://example.com/a b",
    "about:blank",
    "localhost",
    "localhost:5173/orders?q=1",
    "shop.localhost:3000",
    "devbox:8080",
    "192.168.0.4:3000",
    "[::1]:3000",
    "example.com",
    "docs.example.co.uk/guide#top",
    "bücher.example",
  ]) {
    expect(addressOf(` ${address} `)).toBe(address);
  }
  for (const words of [
    "orders",
    "how to center a div",
    "example.com is down",
    "ana@example.com",
    "std::vector",
    "version 1.2",
    "3.14",
  ]) {
    expect(addressOf(words)).toBe(`https://duckduckgo.com/?q=${encodeURIComponent(words)}`);
  }
});

it("searches with the engine a person picked, or the address they gave for another", () => {
  expect(addressOf("a & b", "google")).toBe("https://www.google.com/search?q=a%20%26%20b");
  expect(addressOf("$& c", "https://find.example/%s?again=%s")).toBe(
    "https://find.example/%24%26%20c?again=%24%26%20c",
  );
});
