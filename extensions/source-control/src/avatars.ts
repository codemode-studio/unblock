import * as WebImage from "@unblock/extension-threads/web-image";
import { Command } from "@unblock/sdk";
import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type * as Provider from "./provider.ts";

const AT_ONCE = 8;
const LIMITS = { waitMs: 10_000, mostBytes: 256 * 1024 };

const Avatar = Command.make("source-control.avatar", {
  title: "Read a person's picture",
  access: "read",
  expose: ["cli", "link"],
  input: Schema.Struct({
    url: Schema.String.check(Schema.isMaxLength(2_048)).annotate({
      description: "The avatarUrl their code host gave.",
    }),
  }),
  output: Schema.Struct({
    image: Schema.NullOr(Schema.String).annotate({
      description: "A data URL, or null when no code host here serves it.",
    }),
  }),
});

export const register = Effect.fnUntraced(function* (
  providers: Effect.Effect<ReadonlyArray<Pick<Provider.Implementation, "avatar">>>,
) {
  const slots = yield* Semaphore.make(AT_ONCE);
  const pictures = yield* Cache.makeWith(
    (address: string) =>
      Effect.tryPromise(() => WebImage.download(address, LIMITS)).pipe(
        Effect.map((found) =>
          typeof found === "string"
            ? null
            : `data:${found.type};base64,${found.bytes.toString("base64")}`,
        ),
        Effect.orElseSucceed(() => null),
        slots.withPermit,
      ),
    {
      capacity: 512,
      timeToLive: (exit) => (Exit.isSuccess(exit) && exit.value !== null ? "1 day" : "10 minutes"),
    },
  );

  yield* Command.handle(Avatar, ({ url }) =>
    Effect.gen(function* () {
      for (const { avatar } of yield* providers) {
        const address = avatar === undefined ? null : yield* avatar(url);
        if (address !== null) return { image: yield* Cache.get(pictures, address) };
      }
      return { image: null };
    }),
  );
});
