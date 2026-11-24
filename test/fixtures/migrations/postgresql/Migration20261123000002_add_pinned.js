import { Migration } from '@mikro-orm/migrations';

export class Migration20261123000002_add_pinned extends Migration {
  name = 'Migration20261123000002_add_pinned';

  async up() {
    this.addSql(`alter table "diadem_mig_note" add column "pinned" boolean not null default false;`);
  }

  async down() {
    this.addSql(`alter table "diadem_mig_note" drop column "pinned";`);
  }
}
