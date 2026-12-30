import { expect, it } from "vite-plus/test";

import * as Toml from "../src/toml.ts";

it("reads what agents keep in a config file", () => {
  const read = Toml.parse(`
model = "gpt" # a comment
notify = ["one", 'two',
  # inside
  "th#ree", ]
since = 1979-05-27 07:32:00
many = 1_000

[mcp_servers."with dots.and spaces"]
command = "C:\\\\bin\\\\run"
env = { TOKEN = "a=b\\"c", nested.key = 'x' }

[mcp_servers.linear]
url = "https://mcp.linear.app/mcp"
enabled = false
[mcp_servers.linear.http_headers]
"X-Team" = """
one \\
   two"""

[[profiles]]
name = "first"
[[profiles]]
name = "second"
[profiles.more]
on = true
`);
  expect(JSON.parse(JSON.stringify(read))).toEqual({
    model: "gpt",
    notify: ["one", "two", "th#ree"],
    since: "1979-05-27 07:32:00",
    many: 1000,
    mcp_servers: {
      "with dots.and spaces": {
        command: "C:\\bin\\run",
        env: { TOKEN: 'a=b"c', nested: { key: "x" } },
      },
      linear: {
        url: "https://mcp.linear.app/mcp",
        enabled: false,
        http_headers: { "X-Team": "one two" },
      },
    },
    profiles: [{ name: "first" }, { name: "second", more: { on: true } }],
  });
});

it.each([
  "a = 1 b = 2",
  "a = ",
  'a = "open',
  "a = [1 2]",
  "[a\nb = 1",
  "a = 1\na = 2",
  'a = "x"\n[a]\nb = 1',
  "a = secret-word",
])("refuses %j without repeating it", (text) => {
  expect(() => Toml.parse(text)).toThrow(/^Line \d+ is not TOML\.$/);
});
