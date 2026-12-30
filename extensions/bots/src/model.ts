import * as Schema from "effect/Schema";

export const BotId = Schema.String.check(Schema.isPattern(/^bot-[a-z0-9-]+$/)).pipe(
  Schema.brand("BotId"),
);
export type BotId = typeof BotId.Type;

export const AvatarColor = Schema.Literals([
  "orange",
  "yellow",
  "cyan",
  "green",
  "red",
  "pink",
  "blue",
  "purple",
  "gray",
]);
export type AvatarColor = typeof AvatarColor.Type;

export const AVATAR_COLORS: ReadonlyArray<AvatarColor> = [
  "orange",
  "yellow",
  "cyan",
  "green",
  "red",
  "pink",
  "blue",
  "purple",
];

const hashOf = (name: string): number => {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  return hash;
};

export const colorForName = (name: string): AvatarColor =>
  AVATAR_COLORS[hashOf(name) % AVATAR_COLORS.length] ?? "blue";

const Character = Schema.Literals(["rover", "wisp", "nova", "sprout", "bun"]);

const Face = Schema.Struct({
  style: Schema.Literals(["dither", "soft-matte"]),
  character: Character,
});

export const Avatar = Schema.Struct({
  face: Schema.optionalKey(Face),
  color: AvatarColor,
  glyph: Schema.optional(
    Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(4)),
  ),
});
export type Avatar = typeof Avatar.Type;

export const avatarForName = (name: string): Avatar => ({
  color: colorForName(name),
  face: {
    style: "dither",
    character: Character.literals[hashOf(name) % Character.literals.length] ?? "rover",
  },
});

export const AccessMode = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type AccessMode = typeof AccessMode.Type;

export const ModelSelection = Schema.Struct({
  instanceId: Schema.String.annotate({ description: "An agent's id from threads.providers." }),
  model: Schema.String.annotate({ description: "One of its models' slug." }),
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({ id: Schema.String, value: Schema.Union([Schema.String, Schema.Boolean]) }),
    ),
  ),
});
export type ModelSelection = typeof ModelSelection.Type;

export const MAX_BOTS = 50;
export const MAX_BOT_MESSAGE_DEPTH = 3;
export const MAX_INSTRUCTIONS_CHARS = 16_000;

export const BotName = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
);

export const Instructions = Schema.String.check(Schema.isMaxLength(MAX_INSTRUCTIONS_CHARS));

export const Bot = Schema.Struct({
  id: BotId,
  name: BotName,
  avatar: Avatar,
  instructions: Instructions,
  modelSelection: ModelSelection,
  accessMode: AccessMode,
  machine: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  memoryPath: Schema.String,
  chainDepth: Schema.Int,
  routines: Schema.optional(Schema.Array(Schema.String)),
  memoryProjectId: Schema.optional(Schema.NullOr(Schema.String)),
  pendingRoutineProjectId: Schema.optional(Schema.String),
  lastConsolidatedAt: Schema.optional(Schema.NullOr(Schema.Number)),
  lastConsolidatedPosition: Schema.optional(Schema.NullOr(Schema.Int)),
  lastConsolidationRunId: Schema.optional(Schema.NullOr(Schema.String)),
  pendingConsolidation: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        runId: Schema.String,
        watermark: Schema.Number,
        position: Schema.NullOr(Schema.Int),
      }),
    ),
  ),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export type Bot = typeof Bot.Type;

/** A bot another machine may have too, since older versions copied them, and whether it was used. */
export const Copy = Schema.Struct({ id: BotId, used: Schema.Boolean });
export type Copy = typeof Copy.Type;

export const Mention = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("bot"),
    id: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(80)),
    name: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
    color: Schema.optional(AvatarColor),
    face: Schema.optionalKey(Face),
  }),
  Schema.Struct({
    kind: Schema.Literal("thread"),
    threadId: Schema.String.check(
      Schema.isTrimmed(),
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
    ),
    title: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  }),
  Schema.Struct({
    kind: Schema.Literal("routine"),
    automationId: Schema.String.check(
      Schema.isTrimmed(),
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
    ),
    name: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  }),
]);
export type Mention = typeof Mention.Type;

export const PairMessage = Schema.Struct({
  id: Schema.String,
  pairKey: Schema.String,
  fromBotId: BotId,
  fromBotName: BotName,
  fromAvatar: Avatar,
  toBotId: BotId,
  toBotName: BotName,
  text: Schema.String,
  mentions: Schema.optional(Schema.Array(Mention)),
  createdAt: Schema.Number,
});
export type PairMessage = typeof PairMessage.Type;

export const BotActivityKind = Schema.Literals(["message_from", "messaged", "routine_created"]);
export type BotActivityKind = typeof BotActivityKind.Type;

export const BotActivity = Schema.Struct({
  id: Schema.String,
  botId: BotId,
  kind: BotActivityKind,
  peerBotId: Schema.optional(BotId),
  peerBotName: Schema.optional(BotName),
  peerAvatar: Schema.optional(Avatar),
  pairKey: Schema.optional(Schema.String),
  routineId: Schema.optional(Schema.String),
  routineName: Schema.optional(Schema.String),
  createdAt: Schema.Number,
});
export type BotActivity = typeof BotActivity.Type;

const Delivered = Schema.Struct({
  messageId: Schema.String,
  runId: Schema.String,
  delivery: Schema.String,
  sequence: Schema.Number,
});

/**
 * What became of a message sent with an id: written with the message as it was prepared before it
 * goes to the bot's thread, and completed after.
 */
export const Receipt = Schema.Struct({
  id: Schema.String,
  botId: BotId,
  /** Tells a repeated message from another one with the same id. */
  asked: Schema.String,
  threadId: Schema.String,
  depth: Schema.Int,
  at: Schema.Number,
  outcome: Schema.Union([
    Schema.TaggedStruct("Prepared", {
      prompt: Schema.String,
      modelSelection: ModelSelection,
      files: Schema.Array(Schema.String),
    }),
    Schema.TaggedStruct("Delivered", Delivered.fields),
  ]),
});
export type Receipt = typeof Receipt.Type;

export const pairKeyFor = (leftId: string, rightId: string): string =>
  leftId.localeCompare(rightId) <= 0 ? `${leftId}:${rightId}` : `${rightId}:${leftId}`;
