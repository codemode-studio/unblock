/** A working extension: a manifest and an entry with one command. */
export const template = (options: {
  readonly id: string;
  readonly name: string;
  readonly description: string | undefined;
}) => ({
  manifest: `${JSON.stringify(
    {
      name: options.name,
      version: "0.1.0",
      ...(options.description === undefined ? {} : { description: options.description }),
    },
    null,
    2,
  )}\n`,
  entry: `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Hello = Command.make("${options.id}.hello", {
  title: "Say hello",
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.String,
  access: "read",
  expose: ["palette", "cli", "agent"],
});

export default Extension.make({
  activate: Command.handle(Hello, ({ name }) => Effect.succeed(\`Hello, \${name}\`)),
});
`,
});
