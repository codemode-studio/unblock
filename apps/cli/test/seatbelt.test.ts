import { expect, it } from "vite-plus/test";

import { inSeatbelt } from "../src/isolated/seatbelt.ts";

const command = (data: string) =>
  inSeatbelt({ node: "/opt/node", libraries: ["/opt/lib/uv.dylib"], reads: ["/app"], data });

it("keeps a folder's name out of the rules", () => {
  const hostile = '/data/") (allow default) ("=\n';
  const [, , rules] = command("/data/greet");
  const [, , same, ...parameters] = command(hostile);
  expect(same).toBe(rules);
  expect(parameters).toContain(`DATA=${hostile}`);
});

it("gives every path the rules name", () => {
  const [, , rules = "", ...parameters] = command("/data/greet");
  const named = [...rules.matchAll(/\(param "(\w+)"\)/g)].map(([, name]) => name);
  const given = parameters.flatMap((each) => /^(\w+)=\//.exec(each)?.[1] ?? []);
  expect(new Set(named)).toEqual(new Set(given));
});
