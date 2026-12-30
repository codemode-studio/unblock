// The row, source, unassign and conflict rules follow T3 Code (https://github.com/pingdotgg/t3code),
// apps/web/src/components/settings/KeybindingsSettings.logic.ts at commit
// fc9d1b57cf517bac7375d82b9d6fffec1985aef0.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

import {
  type KeybindingCommand,
  KeybindingRule,
  KeybindingShortcut,
  KeybindingWhenNode,
  MAX_KEYBINDINGS_COUNT,
  MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
  THREAD_JUMP_KEYBINDING_COMMANDS,
} from "@unblock/orchestration-contracts/keybindings";
import {
  compileResolvedKeybindingRule,
  DEFAULT_KEYBINDINGS,
  parseKeybindingShortcut,
} from "@unblock/orchestration-shared/keybindings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const Group = Schema.Literals(["navigation", "threads", "composer", "panel"]);
export type Group = typeof Group.Type;

type ExtraCommand = "inbox.toggle" | "automations.toggle" | "machines.toggle";
type ShortcutCommand = KeybindingCommand | ExtraCommand;

interface Entry {
  readonly id: ShortcutCommand;
  readonly group: Group;
  readonly titleKey: string;
  readonly number?: number;
}

const entry = (id: ShortcutCommand, group: Group): Entry => ({
  id,
  group,
  titleKey: `command.${id}`,
});

/** The commands the desktop has a shortcut action for, in the order Settings lists them. */
export const catalog: ReadonlyArray<Entry> = [
  entry("commandPalette.toggle", "navigation"),
  entry("projectSearch.toggle", "navigation"),
  entry("sidebar.toggle", "navigation"),
  entry("inbox.toggle", "navigation"),
  entry("automations.toggle", "navigation"),
  entry("machines.toggle", "navigation"),
  entry("chat.new", "threads"),
  entry("chat.newWithoutProject", "threads"),
  entry("chat.find", "threads"),
  entry("thread.previous", "threads"),
  entry("thread.next", "threads"),
  ...THREAD_JUMP_KEYBINDING_COMMANDS.map((id, index): Entry => ({
    id,
    group: "threads",
    titleKey: "command.thread.jump",
    number: index + 1,
  })),
  entry("thread.copyReference", "threads"),
  entry("pullRequest.copyNumber", "threads"),
  entry("modelPicker.toggle", "composer"),
  ...MODEL_PICKER_JUMP_KEYBINDING_COMMANDS.map((id, index): Entry => ({
    id,
    group: "composer",
    titleKey: "command.modelPicker.jump",
    number: index + 1,
  })),
  entry("rightPanel.toggle", "panel"),
  entry("terminal.toggle", "panel"),
  entry("diff.toggle", "panel"),
  entry("preview.refresh", "panel"),
  entry("preview.focusUrl", "panel"),
  entry("preview.find", "panel"),
  entry("preview.zoomIn", "panel"),
  entry("preview.zoomOut", "panel"),
  entry("preview.resetZoom", "panel"),
];

const supported: ReadonlySet<string> = new Set(catalog.map((each) => each.id));

/** A rule as the settings file holds it. One that names no known command or key is kept and reported. */
export const StoredRule = Schema.Struct({
  key: Schema.String,
  command: Schema.String,
  when: Schema.optional(Schema.String),
});
export type StoredRule = typeof StoredRule.Type;

export const StoredRules = Schema.Array(StoredRule).check(
  Schema.isMaxLength(MAX_KEYBINDINGS_COUNT),
);

export const Binding = Schema.Struct({
  command: Schema.String,
  /** The chord as a rule spells it: `mod+shift+f`. */
  key: Schema.String,
  /** The condition as a rule spells it. Missing means always. */
  when: Schema.optional(Schema.String),
  shortcut: KeybindingShortcut,
  whenAst: Schema.optional(KeybindingWhenNode),
  /** Custom when the command has a saved rule, even one that spells a default key. */
  source: Schema.Literals(["default", "custom"]),
  /** The person took this command's key away: the rule is kept so its default stays off. */
  unassigned: Schema.Boolean,
  /** The other commands that answer the same chord under an overlapping condition. */
  conflicts: Schema.Array(Schema.String),
});
export type Binding = typeof Binding.Type;

export const Snapshot = Schema.Struct({
  /** Every rule in force, least important first: for one chord the last rule whose condition holds wins. */
  bindings: Schema.Array(Binding),
  commands: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, group: Group })),
  groups: Schema.Array(Schema.Struct({ id: Group, title: Schema.String })),
  /** Why a saved rule was left out. */
  issues: Schema.Array(Schema.String),
});
export type Snapshot = typeof Snapshot.Type;

export class ShortcutRefused extends Schema.TaggedError<ShortcutRefused>()("ShortcutRefused", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

const NEVER = "false";

const inside = (child: KeybindingWhenNode, parent: KeybindingWhenNode["type"]): string =>
  (child.type === "and" || child.type === "or") && child.type !== parent
    ? `(${whenText(child)})`
    : whenText(child);

const whenText = (node: KeybindingWhenNode): string => {
  switch (node.type) {
    case "identifier":
      return node.name;
    case "not":
      return `!${inside(node.node, "not")}`;
    case "and":
      return `${inside(node.left, "and")} && ${inside(node.right, "and")}`;
    case "or":
      return `${inside(node.left, "or")} || ${inside(node.right, "or")}`;
  }
};

const keyText = (shortcut: KeybindingShortcut) =>
  [
    ...(shortcut.modKey ? ["mod"] : []),
    ...(shortcut.metaKey ? ["meta"] : []),
    ...(shortcut.ctrlKey ? ["ctrl"] : []),
    ...(shortcut.altKey ? ["alt"] : []),
    ...(shortcut.shiftKey ? ["shift"] : []),
    shortcut.key === " " ? "space" : shortcut.key,
  ].join("+");

interface ResolvedRule {
  readonly command: string;
  readonly shortcut: KeybindingShortcut;
  readonly whenAst?: KeybindingWhenNode | undefined;
}

interface Compiled {
  readonly command: string;
  readonly key: string;
  readonly when: string | undefined;
  readonly resolved: ResolvedRule;
}

const decodeRule = Schema.decodeUnknownOption(KeybindingRule);

const compiled = (resolved: ResolvedRule): Compiled => ({
  command: resolved.command,
  key: keyText(resolved.shortcut),
  when: resolved.whenAst === undefined ? undefined : whenText(resolved.whenAst),
  resolved,
});

const EXTRA_DEFAULTS: ReadonlyArray<StoredRule> = [
  { key: "mod+i", command: "inbox.toggle", when: "!terminalFocus" },
  { key: "mod+alt+a", command: "automations.toggle", when: "!terminalFocus" },
  { key: "mod+alt+m", command: "machines.toggle", when: "!terminalFocus" },
];

const unknownCommand = (command: string) =>
  `No command named ${command} takes a shortcut. List them with \`un run shortcuts.list\`.`;

/** The keys the desktop matches a chord on, as `apps/app/src/keymap.rs` spells them. */
export const NAMED_KEYS: ReadonlyArray<string> = [
  "enter",
  "tab",
  "escape",
  "backspace",
  "delete",
  "insert",
  "home",
  "end",
  "pageup",
  "pagedown",
  "arrowleft",
  "arrowright",
  "arrowup",
  "arrowdown",
  ...Array.from({ length: 24 }, (_, index) => `f${index + 1}`),
];

const readByDesktop = (key: string) => [...key].length === 1 || NAMED_KEYS.includes(key);

const compile = (rule: StoredRule): Compiled | string => {
  if (!supported.has(rule.command)) return unknownCommand(rule.command);
  const decoded = decodeRule({ ...rule, command: "sidebar.toggle" });
  const resolved = Option.isSome(decoded) ? compileResolvedKeybindingRule(decoded.value) : null;
  if (resolved !== null) {
    return readByDesktop(resolved.shortcut.key)
      ? compiled({ ...resolved, command: rule.command })
      : `${JSON.stringify(rule.key)} ends in a key the desktop cannot read. End it in a letter, a digit, a symbol or a key such as enter, escape, space, arrowup or f5.`;
  }
  return parseKeybindingShortcut(rule.key) === null
    ? `${JSON.stringify(rule.key)} is not a shortcut. Write keys joined with +, like mod+shift+k.`
    : `${JSON.stringify(rule.when)} is not a condition. Write one like !terminalFocus, or leave it out.`;
};

const defaults: ReadonlyArray<Compiled> = [
  ...DEFAULT_KEYBINDINGS.flatMap((rule) => {
    const resolved = supported.has(rule.command) ? compileResolvedKeybindingRule(rule) : null;
    return resolved === null ? [] : [compiled(resolved)];
  }),
  ...EXTRA_DEFAULTS.flatMap((rule) => {
    const result = compile(rule);
    return typeof result === "string" ? [] : [result];
  }),
];

const same = (left: Compiled, right: Compiled) =>
  left.command === right.command && left.key === right.key && left.when === right.when;

const stored = (rule: Compiled): StoredRule => ({
  key: rule.key,
  command: rule.command,
  ...(rule.when === undefined ? {} : { when: rule.when }),
});

const chord = ({ shortcut }: ResolvedRule, mac: boolean) =>
  [
    shortcut.key,
    shortcut.metaKey || (shortcut.modKey && mac),
    shortcut.ctrlKey || (shortcut.modKey && !mac),
    shortcut.shiftKey,
    shortcut.altKey,
  ].join("|");

type When = KeybindingWhenNode | undefined;

const flagsOf = (node: When, into: Set<string>) => {
  if (node === undefined) return;
  if (node.type === "identifier") into.add(node.name);
  else if (node.type === "not") flagsOf(node.node, into);
  else {
    flagsOf(node.left, into);
    flagsOf(node.right, into);
  }
};

const holds = (node: When, on: ReadonlySet<string>): boolean => {
  if (node === undefined) return true;
  switch (node.type) {
    case "identifier":
      return node.name === "true" || (node.name !== "false" && on.has(node.name));
    case "not":
      return !holds(node.node, on);
    case "and":
      return holds(node.left, on) && holds(node.right, on);
    case "or":
      return holds(node.left, on) || holds(node.right, on);
  }
};

const MOST_FLAGS_TRIED = 12;

/** Whether some state of the flags the two conditions name lets both hold. */
const overlaps = (left: When, right: When) => {
  const named = new Set<string>();
  flagsOf(left, named);
  flagsOf(right, named);
  const flags = [...named];
  if (flags.length > MOST_FLAGS_TRIED) return true;
  for (let state = 0; state < 1 << flags.length; state++) {
    const on = new Set(flags.filter((_, index) => (state & (1 << index)) !== 0));
    if (holds(left, on) && holds(right, on)) return true;
  }
  return false;
};

const split = (rules: ReadonlyArray<StoredRule>) => {
  const custom: Array<Compiled> = [];
  const issues: Array<string> = [];
  for (const rule of rules) {
    const result = compile(rule);
    if (typeof result === "string") issues.push(result);
    else custom.push(result);
  }
  return { custom, issues };
};

/** The rules in force and what Settings shows for each. `mac` says which key `mod` is. */
export const snapshot = (
  rules: ReadonlyArray<StoredRule>,
  options: { readonly mac: boolean; readonly text: (key: string, number?: number) => string },
): Snapshot => {
  const { custom, issues } = split(rules);
  const customized = new Set(custom.map((rule) => rule.command));
  const effective = [...defaults.filter((rule) => !customized.has(rule.command)), ...custom].slice(
    -MAX_KEYBINDINGS_COUNT,
  );
  return {
    bindings: effective.map((rule) => ({
      ...stored(rule),
      shortcut: rule.resolved.shortcut,
      ...(rule.resolved.whenAst === undefined ? {} : { whenAst: rule.resolved.whenAst }),
      source: customized.has(rule.command) ? "custom" : "default",
      unassigned: rule.when === NEVER,
      conflicts: [
        ...new Set(
          effective
            .filter(
              (other) =>
                other.command !== rule.command &&
                chord(other.resolved, options.mac) === chord(rule.resolved, options.mac) &&
                overlaps(other.resolved.whenAst, rule.resolved.whenAst),
            )
            .map((other) => other.command),
        ),
      ].toSorted(),
    })),
    commands: catalog.map((each) => ({
      id: each.id,
      title: options.text(each.titleKey, each.number),
      group: each.group,
    })),
    groups: Group.literals.map((id) => ({ id, title: options.text(`group.${id}`) })),
    issues,
  };
};

export interface Target {
  readonly command: string;
  readonly key: string;
  readonly when?: string | undefined;
}

const target = Effect.fnUntraced(function* (input: Target) {
  const result = compile({
    key: input.key,
    command: input.command,
    ...(input.when === undefined ? {} : { when: input.when }),
  });
  return typeof result === "string" ? yield* new ShortcutRefused({ reason: result }) : result;
});

const known = (command: string) =>
  supported.has(command)
    ? Effect.void
    : Effect.fail(new ShortcutRefused({ reason: unknownCommand(command) }));

/** What a command answers to now: its saved rules, or its defaults while it has none. */
const current = (custom: ReadonlyArray<Compiled>, command: string) => {
  const saved = custom.filter((rule) => rule.command === command);
  return saved.length > 0 ? saved : defaults.filter((rule) => rule.command === command);
};

/**
 * Saves a command's rules in place of the ones it had. Rules equal to its defaults are not
 * saved, and neither are rules of other commands touched.
 */
const replace = (
  rules: ReadonlyArray<StoredRule>,
  command: string,
  next: ReadonlyArray<Compiled>,
): ReadonlyArray<StoredRule> => {
  const original = defaults.filter((rule) => rule.command === command);
  const asDefault =
    next.length === original.length &&
    original.every((rule) => next.some((each) => same(each, rule)));
  return [
    ...rules.filter((rule) => rule.command !== command || typeof compile(rule) === "string"),
    ...(asDefault ? [] : next.map(stored)),
  ];
};

/**
 * Binds `key` to a command beside the keys it already has, in place of `replace`, or with `only`
 * in place of them all. Giving an unassigned command a key again brings back its default
 * condition unless `when` names one.
 */
export const set = Effect.fnUntraced(function* (
  rules: ReadonlyArray<StoredRule>,
  input: Target & {
    readonly replace?: Omit<Target, "command"> | undefined;
    readonly only?: boolean | undefined;
  },
) {
  yield* known(input.command);
  const { custom } = split(rules);
  const before = current(custom, input.command);
  const replaced =
    input.replace === undefined
      ? undefined
      : yield* target({ ...input.replace, command: input.command });
  const original = defaults.find((rule) => rule.command === input.command);
  const inherits =
    input.when === undefined && before.some((rule) => rule.when === NEVER)
      ? original?.when
      : input.when;
  const rule = yield* target({ ...input, when: inherits });
  const at = replaced === undefined ? -1 : before.findIndex((each) => same(each, replaced));
  const placed = at === -1 ? [...before, rule] : before.with(at, rule);
  const next = replace(
    rules,
    input.command,
    placed.filter(
      (each) => each === rule || (!input.only && each.when !== NEVER && !same(each, rule)),
    ),
  );
  return next.length > MAX_KEYBINDINGS_COUNT
    ? yield* new ShortcutRefused({
        reason: `Only ${MAX_KEYBINDINGS_COUNT} shortcut rules can be saved. Remove or reset one first.`,
      })
    : next;
});

/**
 * Takes one key away from a command, or all of them when `key` is left out. A command left with
 * no key keeps a rule that never applies, so its default does not come back until it is reset.
 */
export const remove = Effect.fnUntraced(function* (
  rules: ReadonlyArray<StoredRule>,
  input: Omit<Target, "key"> & { readonly key?: string | undefined },
) {
  yield* known(input.command);
  const before = current(split(rules).custom, input.command);
  const { command, key } = input;
  const hasDefault = defaults.some((rule) => rule.command === command);
  if (key === undefined) {
    const assigned = before.find((rule) => rule.when !== NEVER);
    if (assigned === undefined) return rules;
    return replace(
      rules,
      command,
      hasDefault ? [yield* target({ command, key: assigned.key, when: NEVER })] : [],
    );
  }
  const removed = yield* target({ ...input, key });
  if (!before.some((rule) => same(rule, removed))) {
    return yield* new ShortcutRefused({
      reason: `${input.command} has no shortcut ${removed.key}${removed.when === undefined ? "" : ` when ${removed.when}`}. See its shortcuts with \`un run shortcuts.list\`.`,
    });
  }
  const kept = before.filter((rule) => !same(rule, removed));
  if (kept.length > 0 || removed.when === NEVER || !hasDefault) {
    return replace(rules, command, kept);
  }
  return replace(rules, command, [yield* target({ command, key, when: NEVER })]);
});

/** Forgets every saved rule, or those of one command, so the defaults answer again. */
export const reset = Effect.fnUntraced(function* (
  rules: ReadonlyArray<StoredRule>,
  command: string | undefined,
) {
  if (command === undefined) return [];
  yield* known(command);
  return rules.filter((rule) => rule.command !== command);
});
