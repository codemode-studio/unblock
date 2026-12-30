import * as Schema from "effect/Schema";

import type { Contribution, Order } from "./engine.ts";
import { valuesOf } from "./engine.ts";
import type { Item } from "./model.ts";
import * as Source from "./source.ts";

export const Choice = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  icon: Schema.optional(Schema.String),
});

export const FilterChoice = Schema.Struct({
  ...Choice.fields,
  values: Schema.Array(Source.Value),
  default: Schema.optional(
    Schema.String.annotate({ description: "Applies when the filter is not given." }),
  ),
});
export type FilterChoice = typeof FilterChoice.Type;

export const Choices = Schema.Struct({
  sorts: Schema.Array(Choice),
  filters: Schema.Array(FilterChoice),
  sources: Schema.Array(
    Schema.Struct({ id: Schema.String, title: Schema.String }).annotate({
      description: "An extension that reads items into the inbox.",
    }),
  ),
});
export type Choices = typeof Choices.Type;

const STATUS: FilterChoice = {
  id: "status",
  title: "Status",
  icon: "inbox",
  default: "active",
  values: [
    { value: "active", title: "Active" },
    { value: "snoozed", title: "Hidden until a time" },
    { value: "done", title: "Hidden until it changes" },
  ],
};

const INBOX_FILTERS: ReadonlyArray<Source.Filter> = [
  {
    id: "kind",
    title: "Type",
    icon: "pull-request",
    values: [
      { value: "pull_request", title: "Pull request" },
      { value: "issue", title: "Issue" },
    ],
  },
  {
    id: "state",
    title: "State",
    icon: "details",
    values: [
      { value: "open", title: "Open" },
      { value: "draft", title: "Draft" },
      { value: "closed", title: "Closed" },
      { value: "merged", title: "Merged" },
    ],
  },
  {
    id: "reason",
    title: "Involvement",
    icon: "attention",
    values: [
      { value: "review_requested", title: "Review requested" },
      { value: "assigned", title: "Assigned" },
      { value: "mentioned", title: "Mentioned" },
      { value: "authored", title: "Authored" },
    ],
  },
  { id: "project", title: "Project", icon: "folder" },
];

const INBOX_SORTS: ReadonlyArray<Source.Sort> = [
  {
    id: "updated",
    title: "Recently updated",
    icon: "calendar-down",
    rank: "updated",
    descending: true,
  },
  {
    id: "oldest",
    title: "Least recently updated",
    icon: "calendar-up",
    rank: "updated",
    descending: false,
  },
];

const declared = <A extends { readonly id: string }>(
  sources: ReadonlyArray<Contribution>,
  of: (descriptor: Source.Descriptor) => ReadonlyArray<A> | undefined,
) => {
  const [first, ...rest] = sources;
  if (first === undefined) return [];
  return (of(first.descriptor) ?? []).filter((each) =>
    rest.every((source) => of(source.descriptor)?.some((other) => other.id === each.id)),
  );
};

const choice = ({ id, title, icon }: { id: string; title: string; icon?: string | undefined }) =>
  icon === undefined ? { id, title } : { id, title, icon };

export const available = (
  sources: ReadonlyArray<Contribution>,
  items: ReadonlyArray<Item>,
  projectsOf: (item: Item) => ReadonlyArray<string>,
  projectTitle: (id: string) => string,
  options: { readonly projects: boolean },
): Choices => {
  const filters = [
    ...INBOX_FILTERS.filter((each) => options.projects || each.id !== "project"),
    ...declared(sources, (descriptor) => descriptor.filters),
  ];
  return {
    sources: sources.map((source) => ({ id: source.extensionId, title: source.descriptor.title })),
    sorts: [...INBOX_SORTS, ...declared(sources, (descriptor) => descriptor.sorts)].map(choice),
    filters: [
      STATUS,
      ...filters.flatMap((filter): ReadonlyArray<FilterChoice> => {
        const values =
          filter.values ??
          [...new Set(items.flatMap((item) => valuesOf(item, filter.id, projectsOf)))]
            .map((value) => ({
              value,
              title: filter.id === "project" ? projectTitle(value) : value,
            }))
            .toSorted((a, b) => a.title.localeCompare(b.title));
        return values.length === 0 ? [] : [{ ...choice(filter), values }];
      }),
    ],
  };
};

const allSorts = (sources: ReadonlyArray<Contribution>) => [
  ...INBOX_SORTS,
  ...sources.flatMap((source) => source.descriptor.sorts ?? []),
];

export const orderOf = (
  sources: ReadonlyArray<Contribution>,
  id: string | undefined,
): Order | undefined | null => {
  if (id === undefined || id === "updated") return undefined;
  const sort = allSorts(sources).find((each) => each.id === id);
  return sort === undefined ? null : { rank: sort.rank, descending: sort.descending };
};

export const knownFilter = (sources: ReadonlyArray<Contribution>, id: string) =>
  id === STATUS.id ||
  INBOX_FILTERS.some((each) => each.id === id) ||
  sources.some((source) => source.descriptor.filters?.some((each) => each.id === id));
