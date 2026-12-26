import type { Caller } from "@unblock/contracts/caller";
import { DeviceId } from "@unblock/contracts/machine";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import * as Claims from "../src/claims.ts";

const link = Schema.decodeSync(DeviceId)(`ed25519:${"B".repeat(43)}`);
const person: Caller = { who: "person", level: "full-access" };
const agent = (thread: string): Caller => ({ who: "agent", level: "full-access", thread });
/** The window of a linked machine, and that machine's agent, as they arrive here. */
const linkedWindow: Caller = {
  who: "agent",
  level: "full-access",
  device: link,
  origin: { link, label: "desk" },
};
const linkedAgent: Caller = { ...linkedWindow, sentForAgent: true, thread: `${link}/t1` };

const at = () => {
  let time = 1_000_000;
  return {
    claims: Claims.make(() => time),
    pass: (ms: number) => {
      time += ms;
    },
  };
};

describe("who may use a device", () => {
  it("lets one thread's agent hold it, on this machine or a linked one, until it gives it up or stops using it", () => {
    const { claims, pass } = at();
    const claim = (caller: Caller) => claims.claim("p", "Pixel 9", caller);
    const taken =
      "Another thread's agent is using Pixel 9. Use a different device, or ask the person to stop that agent.";

    expect(claims.act("p", "Pixel 9", agent("t1"))).toBe("Open Pixel 9 with device.open first.");
    expect(claim(agent("t1"))).toBeUndefined();
    expect([claim(agent("t2")), claim(linkedAgent)]).toEqual([taken, taken]);
    expect(claims.act("p", "Pixel 9", linkedAgent)).toBe("Open Pixel 9 with device.open first.");
    expect(claims.release("p", agent("t2"))).toBe(false);

    pass(Claims.CLAIM_MOST - 1);
    expect(claims.act("p", "Pixel 9", agent("t1"))).toBeUndefined();
    pass(Claims.CLAIM_MOST - 1);
    expect(claim(linkedAgent)).toBe(taken);
    pass(1);
    expect(claim(linkedAgent)).toBeUndefined();
    expect(claims.release("p", linkedAgent)).toBe(true);
    expect(claim(agent("t2"))).toBeUndefined();
  });

  it("shows a screen to any person, and to an agent only while it holds the device", () => {
    const { claims } = at();
    claims.claim("p", "Pixel 9", agent("t1"));
    const sees = (caller: Caller) => claims.sees("p", caller);
    expect({
      person: sees(person),
      window: sees(linkedWindow),
      holder: sees(agent("t1")),
      other: sees(agent("t2")),
      linked: sees(linkedAgent),
      bot: sees({ who: "bot", level: "full-access" }),
      shell: sees({ who: "person", level: "full-access", thread: "t2" }),
      extension: sees({ who: "automation", level: "read-only", thread: "t1", extension: "notes" }),
      phone: sees({ ...person, device: link }),
      limitedPhone: sees({ ...person, level: "auto", device: link }),
    }).toEqual({
      person: true,
      window: true,
      holder: true,
      other: false,
      linked: false,
      bot: false,
      shell: false,
      extension: false,
      phone: true,
      limitedPhone: false,
    });
    expect(Claims.isPerson({ ...person, level: "auto", device: link })).toBe(false);
  });

  it("keeps an agent off a device a person touched for three seconds, never the person", () => {
    const { claims, pass } = at();
    claims.claim("p", "Pixel 9", agent("t1"));
    claims.touched("p");
    expect(claims.act("p", "Pixel 9", person)).toBeUndefined();
    expect(claims.act("p", "Pixel 9", agent("t1"))).toBe(
      "The person is using Pixel 9. Wait a few seconds, then take a new snapshot.",
    );
    expect(claims.agentActing("p")).toBe(false);
    pass(Claims.PERSON_HOLDS);
    expect(claims.act("p", "Pixel 9", agent("t1"))).toBeUndefined();
    expect(claims.agentActing("p")).toBe(true);
    pass(Claims.AGENT_ACTS);
    expect(claims.agentActing("p")).toBe(false);
  });

  it("puts an agent in control from its step until a person touches or it gives the device up", () => {
    const { claims, pass } = at();
    claims.claim("p", "Pixel 9", agent("t1"));
    claims.act("p", "Pixel 9", agent("t1"));
    pass(1);
    expect(claims.agentActing("p")).toBe(true);
    claims.touched("p");
    expect(claims.agentActing("p")).toBe(false);
    pass(Claims.PERSON_HOLDS);
    claims.act("p", "Pixel 9", agent("t1"));
    expect(claims.agentActing("p")).toBe(true);
    claims.release("p", agent("t1"));
    expect(claims.agentActing("p")).toBe(false);
  });
});
