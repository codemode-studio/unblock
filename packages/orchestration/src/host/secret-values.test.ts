import { expect, it } from "vite-plus/test";

import { canRedact, redact } from "./secret-values.ts";

it("takes a short secret out as a word, and leaves ordinary text and what events are whole", () => {
  const event = {
    type: "a1$b",
    item: { nativeId: "call-a1$b", text: "a1$b, xa1$b, a1$b2, password=a1$b" },
    output: ["a1$b\n"],
  };
  expect(redact(event, ["a1$b"])).toEqual({
    type: "a1$b",
    item: { nativeId: "call-a1$b", text: "[secret], xa1$b, a1$b2, password=[secret]" },
    output: ["[secret]\n"],
  });
  expect(redact("key-a1$b-long xkey-a1$b-longx", ["a1$b", "key-a1$b-long"])).toBe(
    "[secret] x[secret]x",
  );
  expect(redact("gate ab-1/2", ["ab-1/2"])).toBe("gate [secret]");
  const untouched = { text: "nothing here" };
  expect(redact(untouched, ["a1$b", "key-a1$b-long"])).toBe(untouched);
  expect(["739", "test", "7391", "a1$b", "password"].filter(canRedact)).toEqual([
    "7391",
    "a1$b",
    "password",
  ]);
});
