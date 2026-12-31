import { expect, it } from "vite-plus/test";

import { isAllowed, noticesOf } from "./notices.ts";

it("ships only what its licence lets anyone ship, with the text", () => {
  const texts = ["The text."];
  for (const licence of [
    "SEE LICENSE IN README.md",
    "GPL-3.0-only",
    "none",
    "(MIT OR ISC) AND GPL-2.0-only",
  ]) {
    expect(() => noticesOf([{ name: "part 1", licence, texts }])).toThrow(`part 1: ${licence}`);
  }
  expect(() => noticesOf([{ name: "part 1", licence: "MIT", texts: [] }])).toThrow(
    "These carry no licence text",
  );
  expect(noticesOf([{ name: "part 1", licence: "MIT", texts: [], by: "Ana" }])).toContain(
    "Copyright (c) Ana\n\nPermission is hereby granted",
  );
  expect(noticesOf([{ name: "part 1", licence: "BSD-2-Clause", texts: [], by: "Ana" }])).toContain(
    "Copyright (c) Ana\n\nRedistribution and use in source and binary forms",
  );
  expect(noticesOf([{ name: "part 1", licence: "BSD-3-Clause", texts: [], by: "Ana" }])).toContain(
    "3. Neither the name of the copyright holder",
  );
  const borrowing = { name: "part 1", licence: "MIT", texts: [], others: texts, by: "Ana" };
  expect(noticesOf([borrowing])).toMatch(/Copyright \(c\) Ana[^]+The text\./);
  for (const licence of [
    "Apache-2.0 OR GPL-2.0-only",
    "(MIT OR Apache-2.0) AND Unicode-3.0",
    "(MIT OR GPL-3.0-only) AND (ISC OR GPL-3.0-only)",
    "Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT",
  ]) {
    expect(isAllowed(licence), licence).toBe(true);
  }
});
