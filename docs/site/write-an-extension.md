---
title: Write an extension
description: Make a command in a few lines of TypeScript, then call it from the palette, the terminal or an agent.
---

An extension is a folder with an `extension.json` and a TypeScript file. There is no build step.

## Create it

```sh
un run extensions.create --input '{"id":"hello","name":"Hello"}'
```

That makes `~/.un/spaces/default/extensions/hello/` with a working command in it. Replace `src/index.ts` with:

```ts
import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Greet = Command.make("hello.greet", {
  title: "Say hello",
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ message: Schema.String }),
  access: "read",
  expose: ["palette", "cli", "agent"],
});

export default Extension.make({
  activate: Command.handle(Greet, ({ name }) => Effect.succeed({ message: `Hello, ${name}` })),
});
```

## Call it

```sh
un run hello.greet --input '{"name":"Ana"}'
```

```json
{ "message": "Hello, Ana" }
```

Edit the file and the next call uses the new code. Delete the folder and the command is gone.

## Name and limit commands

An id is the extension's id, a dot and a name, such as `hello.greet`. `access` says what a command does, and so who may call it:

| Access        | For                            | Agents need        |
| ------------- | ------------------------------ | ------------------ |
| `read`        | Looking something up           | Any mode           |
| `write`       | Creating or changing something | **Accept edits**   |
| `destructive` | Something hard to undo         | **Approve for me** |
| `admin`       | Changing Unblock itself        | **Full access**    |

`expose` lists where it shows up. Leave out `agent` and agents can't call it.

## Check and keep your work

```sh
un run extensions.check --input '{"id":"hello"}'
un run extensions.commit --input '{"id":"hello","title":"Greet by name"}'
```

`extensions.check` tries the code without replacing the version that runs. Each commit can be undone from **Extensions**.

## Go further

Extensions can also have settings, stored data, secrets, streams and views in the app. The [extension guide](https://github.com/codemode-studio/unblock/blob/main/docs/writing-an-extension.md) covers them, and the [built-in extensions](https://github.com/codemode-studio/unblock/tree/main/extensions) are examples.
