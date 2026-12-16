import * as Schema from "effect/Schema";

export const LocaleCode = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/)),
  Schema.brand("LocaleCode"),
);
export type LocaleCode = typeof LocaleCode.Type;

export const LocaleCatalog = Schema.Record(Schema.String, Schema.String);
export type LocaleCatalog = typeof LocaleCatalog.Type;

export const LocaleCatalogs = Schema.Record(Schema.String, LocaleCatalog);
export type LocaleCatalogs = typeof LocaleCatalogs.Type;
