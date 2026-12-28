import { describe, expect, it } from "vite-plus/test";

import { seemsSecret } from "../src/secrets.ts";

describe("telling a secret from a command line or an address", () => {
  it.each([
    "npx server --api-key abcd1234",
    "server --token=abcd1234",
    "sh -c 'LINEAR_API_KEY=abcd1234 npx server'",
    'curl -H "Authorization: Bearer abcdefgh12"',
    "https://mcp.example.com/mcp?access_token=abcd1234",
    "https://alex:hunter22@mcp.example.com/mcp",
    "https://mcp.example.com/s/Zk3vQ9xTb7LmW2pRd8Ys/mcp",
    "https://mcp.example.com/1c3f0a52-8f0e-4c8e-9b57-2f1f2f0f9a11/mcp",
    "server ghp_0123456789abcdefghij0123456789abcdef",
    "curl -u alex:hunter22 https://api.example.com",
    "server -key abcd1234",
    "server --token-value abcd1234",
    "server --bearer=abcd1234",
    "https://mcp.example.com/mcp?jwt=abcd1234",
    "https://mcp.example.com/mcp?pat=abcd1234",
    "OPENAI_API_KEY_PROD=planted-plain-value",
    "GITHUB_TOKEN_V2=planted-plain-value",
    'curl -H "X-Api-Key: abcd1234"',
    "curl -u node:hunter22 https://api.example.com",
  ])("holds %s", (text) => {
    expect(seemsSecret(text)).toBe(true);
  });

  it.each([
    "npx -y @modelcontextprotocol/server-filesystem@2025.11.25 /home/alex/Work/monodrive",
    "docker run -i --rm mcp/fetch@sha256:0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9",
    "npx github:donnes/server#0123456789abcdef0123456789abcdef01234567",
    "server --token $LINEAR_TOKEN --key-file ./keys.json",
    'curl -H "Authorization: Bearer ${TOKEN}"',
    "https://mcp.example.com/v1/projects/monodrive-2026/mcp?mode=read",
    "vp run build && vp test run --reporter verbose",
    "docker run -u node:node mcp/fetch",
    'docker run --user "root:root" mcp/fetch',
    "server --auth-mode oauth",
    "server --max-token-count 4096",
    "MAX_TOKEN_COUNT=4096 vp test",
    'echo "key: ready"',
    "NODE_ENV=production vp build --mode production",
    "docker run -u 1000:1000 --path ./compat --author alexandra mcp/fetch",
  ])("lets %s through", (text) => {
    expect(seemsSecret(text)).toBe(false);
  });
});
