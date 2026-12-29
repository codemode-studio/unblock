// Detection follows T3 Code's apps/server/src/environment/ServerEnvironmentMachine.ts.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** What a machine is, for the icon that stands for it. */
export const MachineShape = Schema.Literals([
  "server",
  "cloud",
  "linux",
  "desktop",
  "laptop",
  "mini-pc",
  "workstation",
]);
export type MachineShape = typeof MachineShape.Type;

const VIRTUAL =
  /qemu|kvm|bochs|vmware|virtualbox|innotek|xen|parallels|amazon ec2|google compute engine|digitalocean|hetzner|linode|vultr|scaleway|openstack|cloud|virtual machine/i;

/** By SMBIOS enclosure type. */
const CHASSIS: ReadonlyArray<readonly [MachineShape, ReadonlyArray<number>]> = [
  ["desktop", [3, 4, 5, 6, 7, 13, 15, 16]],
  ["laptop", [8, 9, 10, 14, 31, 32]],
  ["server", [17, 18, 19, 20, 21, 22, 23, 24, 28]],
  ["mini-pc", [35]],
];

const ofApple = (model: string): MachineShape | undefined => {
  const name = model.toLowerCase().replaceAll(/\s+/g, "");
  if (name.startsWith("macmini")) return "mini-pc";
  if (name.startsWith("macstudio") || name.startsWith("macpro")) return "workstation";
  if (name.startsWith("macbook")) return "laptop";
  return name.startsWith("imac") ? "desktop" : undefined;
};

export const ofLinux = (read: {
  readonly release: string;
  readonly vendor: string;
  readonly product: string;
  readonly chassis: string;
}): MachineShape | undefined => {
  if (/microsoft/i.test(read.release)) return "linux";
  if (VIRTUAL.test(`${read.vendor} ${read.product}`)) return "cloud";
  return (
    ofApple(read.product) ??
    CHASSIS.find(([, types]) => types.includes(Number(read.chassis.trim())))?.[0]
  );
};

const text = (path: string) => readFile(path, "utf8").catch(() => "");

const output = (command: string, args: ReadonlyArray<string>) =>
  new Promise<string>((resolve) => {
    execFile(command, [...args], { timeout: 5_000 }, (error, out) => resolve(error ? "" : out));
  });

/** What this machine is, or undefined when its hardware doesn't say. */
export const detect = Effect.promise(async () => {
  if (process.platform === "linux") {
    const [release, vendor, product, chassis] = await Promise.all([
      text("/proc/sys/kernel/osrelease"),
      text("/sys/class/dmi/id/sys_vendor"),
      text("/sys/class/dmi/id/product_name"),
      text("/sys/class/dmi/id/chassis_type"),
    ]);
    return ofLinux({ release, vendor, product, chassis });
  }
  if (process.platform !== "darwin") return undefined;
  const product = /"product-name"\s*=\s*<"([^"]+)">/.exec(
    await output("ioreg", ["-rd1", "-n", "product"]),
  )?.[1];
  return ofApple(product ?? "") ?? ofApple(await output("sysctl", ["-n", "hw.model"]));
});
