import { Migration } from '@mikro-orm/migrations';

export class Migration20261123000001_create_notes extends Migration {
  name = 'Migration20261123000001_create_notes';

  async up() {
    this.addSql(`create table \`diadem_mig_note\` (\`id\` integer not null primary key autoincrement, \`body\` text not null);`);
  }

  async down() {
    this.addSql(`drop table if exists \`diadem_mig_note\`;`);
  }
}
