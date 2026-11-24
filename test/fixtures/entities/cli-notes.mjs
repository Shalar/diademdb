// Entities module for the diadem-db-generate CLI tests: plain ESM, as an app's compiled output would be.
import { EntitySchema } from '@mikro-orm/core';

export const entities = [
  new EntitySchema({
    name: 'CliNote',
    tableName: 'cli_note',
    properties: {
      id: { type: 'integer', primary: true, autoincrement: true },
      body: { type: 'string' },
    },
  }),
];
