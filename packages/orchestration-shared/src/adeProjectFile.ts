// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/shared/src/t3ProjectFile.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AdeProjectFile, ADE_PROJECT_FILE_SCHEMA_URL } from "@ade/orchestration-contracts";

import { fromLenientJson } from "./schemaJson.ts";

export const AdeProjectFileFromJson = fromLenientJson(AdeProjectFile);

const decodeAdeProjectFile = Schema.decodeExit(AdeProjectFileFromJson);

export function parseAdeProjectFile(contents: string): AdeProjectFile | null {
  const decoded = decodeAdeProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}

export function buildAdeProjectFileJsonSchema(): Record<string, unknown> {
  const document = Schema.toJsonSchemaDocument(AdeProjectFile, { onExcessProperty: "error" });
  const jsonSchema: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: ADE_PROJECT_FILE_SCHEMA_URL,
    ...document.schema,
  };
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    jsonSchema.$defs = document.definitions;
  }
  return jsonSchema;
}
