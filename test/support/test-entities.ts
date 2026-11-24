import { EntitySchema } from "@mikro-orm/core";

/** A minimal entity for round-trip tests. Defined without decorators, like the apps will. */
export interface Note {
  id: number;
  body: string;
  meta: Record<string, unknown>;
  pinned: boolean;
}

export function createNoteEntity(tableName = "diadem_test_note"): EntitySchema<Note> {
  return new EntitySchema<Note>({
    name: "Note",
    tableName,
    properties: {
      id: { type: "integer", primary: true, autoincrement: true },
      body: { type: "string" },
      meta: { type: "json" },
      pinned: { type: "boolean" },
    },
  });
}
