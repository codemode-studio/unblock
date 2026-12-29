import { expect, it } from "vite-plus/test";

import { ofLinux } from "../src/shape.ts";

const hardware = { release: "7.3.1-arch1", vendor: "ASUS", product: "PRIME", chassis: "3\n" };

it("tells WSL and virtual machines from the enclosure they claim to be in", () => {
  expect(ofLinux(hardware)).toBe("desktop");
  expect(ofLinux({ ...hardware, chassis: "10\n" })).toBe("laptop");
  expect(ofLinux({ ...hardware, vendor: "QEMU", chassis: "1" })).toBe("cloud");
  const hyperV = { vendor: "Microsoft Corporation", product: "Virtual Machine", chassis: "3" };
  expect(ofLinux({ ...hyperV, release: "6.6-microsoft-standard-WSL2" })).toBe("linux");
  expect(ofLinux({ ...hyperV, release: "6.8.0-azure" })).toBe("cloud");
  expect(ofLinux({ ...hardware, chassis: "2" })).toBeUndefined();
});
