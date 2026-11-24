import { Migration } from '@mikro-orm/migrations';

export class Migration20261123000001_create_notes extends Migration {
  name = 'Migration20261123000001_create_notes';

  async up() {
    this.addSql(`create table \`diadem_mig_note\` (\`id\` int unsigned not null auto_increment primary key, \`body\` varchar(255) not null) default character set utf8mb4 engine = InnoDB;`);
  }

  async down() {
    this.addSql(`drop table if exists \`diadem_mig_note\`;`);
  }
}
