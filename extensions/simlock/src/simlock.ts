import { type agentTool, Pool, ServeSim } from "@unblock/extension-device/source";

import type * as Gateway from "./gateway.ts";

const RENEW_EVERY = 2 * 60_000;

export interface Limits {
  readonly most: number;
  readonly minutes: number;
}

export interface Options {
  readonly gateway: Gateway.Gateway;
  readonly limits: () => Limits;
  readonly tool: ReturnType<typeof agentTool>;
  readonly renewEvery?: number;
}

/** The devices a Simlock gateway lends, each kept while it is renewed. */
export const make = ({ gateway, limits, tool, renewEvery = RENEW_EVERY }: Options) => {
  const models = async () => await gateway.models();

  const open = async (wanted: Pool.Model, signal: AbortSignal): Promise<Pool.Held> => {
    const model = (await gateway.models()).find(({ id }) => id === wanted.id);
    if (model === undefined) throw new Error(`Simlock doesn't have ${wanted.name} any more.`);
    const { id, platform, target } = await gateway.lease(model, signal);
    const taken = Promise.withResolvers<void>();
    const until = Date.now() + limits().minutes * 60_000;
    const agents = tool.elsewhere(id, { ...gateway.agentDevice, target });

    let timer: NodeJS.Timeout | undefined;
    let isOver = false;
    const over = async () => {
      isOver = true;
      clearTimeout(timer);
      await agents.forget().catch(() => {});
    };
    const end = async () => {
      if (isOver) return;
      await over();
      await gateway.end(id);
    };
    const wait = () => {
      timer = setTimeout(
        () => void keep(),
        Math.max(0, Math.min(renewEvery, until - Date.now())),
      ).unref();
    };
    const keep = async () => {
      if (Date.now() >= until) await end().catch(() => {});
      else if (!(await gateway.renew(id))) await over();
      if (isOver) taken.resolve();
      else wait();
    };
    wait();

    return {
      serial: id,
      taken: taken.promise,
      end,
      screen: (watching) =>
        ServeSim.open({ ...gateway.screen(id), back: platform === "android" }, watching),
      snapshot: agents.snapshot,
      act: agents.act,
      screenshot: agents.screenshot,
    };
  };

  return Pool.make({ title: "Simlock", models, most: () => limits().most, open });
};
