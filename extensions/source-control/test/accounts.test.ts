import { ExtensionId } from "@unblock/contracts/extension";
import { SettingsUnavailable } from "@unblock/contracts/setting";
import { Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect, it } from "vite-plus/test";

import * as Accounts from "../src/accounts.ts";
import * as Provider from "../src/provider.ts";

const unset = new SettingsUnavailable({ reason: "No setting is saved here." });

/** Settings with nothing saved, so every setting reads as its default. */
const nothingSaved = Setting.Settings.of({
  list: Effect.fail(unset),
  ui: Effect.fail(unset),
  layered: Effect.fail(unset),
  inspect: () => Effect.fail(unset),
  set: () => Effect.fail(unset),
  setEntry: () => Effect.fail(unset),
  reset: () => Effect.fail(unset),
  replace: () => Effect.fail(unset),
  changes: () => Stream.fail(unset),
  read: () => Effect.fail(unset),
});

/** A host command signed in as `login`, counting each time it is asked which account is active. */
const command = (login: () => string | null) => {
  const asked: Array<string> = [];
  const provider: Accounts.ProviderContribution = {
    extensionId: ExtensionId.make("github"),
    descriptor: { kind: "github", title: "GitHub", hosts: ["github.com"], command: "gh" },
    implementation: {
      signedIn: () => Effect.succeed([]),
      active: (host) =>
        Effect.sync(() => {
          asked.push(host);
          return login();
        }),
      token: (host) => Effect.fail(new Provider.Unavailable({ reason: `No token on ${host}.` })),
      connect: () => Effect.die("No connection is made here."),
    },
  };
  return { provider, asked };
};

it("asks a host's command which account is active once a minute, again when told to forget, and each time while it has none", async () => {
  let login: string | null = "donnes-personal";
  const gh = command(() => login);
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const active = yield* Accounts.makeActive;
      const chosen = Effect.map(
        Accounts.choose(gh.provider, "github.com", "github.com/donnes/monodrive", active.on),
        (account) => account.login,
      );
      const together = yield* Effect.all([chosen, chosen], { concurrency: "unbounded" });
      login = "donnes-work";
      yield* TestClock.adjust("59 seconds");
      const within = [yield* chosen, gh.asked.length];
      yield* TestClock.adjust("1 second");
      const after = [yield* chosen, gh.asked.length];
      login = "donnes-personal";
      yield* active.forget;
      const forgotten = [yield* chosen, gh.asked.length];
      login = null;
      yield* active.forget;
      yield* Effect.all([Effect.flip(chosen), Effect.flip(chosen)]);
      return { together, within, after, forgotten, asked: gh.asked };
    }).pipe(
      Effect.provideService(Setting.Settings, nothingSaved),
      Effect.provide(TestClock.layer()),
    ),
  );

  expect(result.together).toEqual(["donnes-personal", "donnes-personal"]);
  expect(result.within).toEqual(["donnes-personal", 1]);
  expect(result.after).toEqual(["donnes-work", 2]);
  expect(result.forgotten).toEqual(["donnes-personal", 3]);
  expect(result.asked).toHaveLength(5);
});
