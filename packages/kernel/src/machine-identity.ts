import type { MachineId } from "@unblock/contracts/machine";
import * as Context from "effect/Context";

/** This machine's public identity: its kernel's key. The private key never reaches the kernel. */
export class MachineIdentity extends Context.Service<MachineIdentity, { readonly id: MachineId }>()(
  "unblock/kernel/MachineIdentity",
) {}
