import { describe, expect, it } from "vite-plus/test";

import { discoverShells, parseEtcShells, shellOptionLabel } from "../src/shells.ts";

describe("terminal shells", () => {
  it("parses /etc/shells ignoring comments and blank lines", () => {
    expect(
      parseEtcShells("\n# comment\n/bin/zsh\n  /bin/bash  \n# /bin/csh\n/usr/bin/fish\n"),
    ).toEqual(["/bin/zsh", "/bin/bash", "/usr/bin/fish"]);
  });

  it("discovers unique executable shells prioritizing SHELL and /etc/shells", () => {
    const existing = new Set(["/opt/homebrew/bin/fish", "/bin/zsh", "/bin/sh"]);
    const shells = discoverShells({
      platform: "darwin",
      env: { SHELL: "/opt/homebrew/bin/fish" },
      readEtcShells: () => "# shells\n/bin/zsh\n/bin/missing\n/opt/homebrew/bin/fish\n/bin/sh\n",
      isExecutable: (p) => existing.has(p),
    });
    expect(shells).toEqual(["/opt/homebrew/bin/fish", "/bin/zsh", "/bin/sh"]);
  });

  it("formats shell option labels with basename and path", () => {
    expect(shellOptionLabel("/bin/zsh")).toBe("zsh (/bin/zsh)");
    expect(shellOptionLabel("pwsh.exe")).toBe("pwsh.exe");
  });
});
