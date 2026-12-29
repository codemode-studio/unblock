// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/shared/src/t3ProjectFile.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { UnblockProjectFile, UNBLOCK_PROJECT_FILE_SCHEMA_URL } from "@unblock/orchestration-contracts/unblockProjectFile";

import { fromLenientJson } from "./schemaJson.ts";

export const UnblockProjectFileFromJson = fromLenientJson(UnblockProjectFile);

const decodeUnblockProjectFile = Schema.decodeExit(UnblockProjectFileFromJson);

export function parseUnblockProjectFile(contents: string): UnblockProjectFile | null {
  const decoded = decodeUnblockProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}

export function buildUnblockProjectFileJsonSchema(): Record<string, unknown> {
  const document = Schema.toJsonSchemaDocument(UnblockProjectFile, { onExcessProperty: "error" });
  const jsonSchema: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: UNBLOCK_PROJECT_FILE_SCHEMA_URL,
    ...document.schema,
  };
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    jsonSchema.$defs = document.definitions;
  }
  return jsonSchema;
}
