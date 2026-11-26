/** The database dialects @diademwom/db supports. Also the migration subfolder names. */
export type Dialect = "postgresql" | "mariadb" | "sqlite";

/** Every supported dialect, in a stable order (used for generator output and reports). */
export const DIALECTS: readonly Dialect[] = ["postgresql", "mariadb", "sqlite"];
