export { openDatabase, getDb, closeDb, immediate } from "./connection";
export { migrate, defaultMigrationsDir, NewerDatabaseError } from "./migrate";
export { DatabaseBackupError } from "./backup";
export { learnerScope, LEARNER_OWNED_TABLES } from "./scoped";
export type { LearnerScope, LearnerOwnedTable, SelectOptions, SqlParams, Row } from "./scoped";
