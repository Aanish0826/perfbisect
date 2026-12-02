export { createDbConnection, type DbConnection } from "./client.js";
export { runMigrations } from "./migrate.js";
export {
  hashEnvironmentFingerprint,
  persistComparisonResult,
  type CommitMetadataInput,
  type PersistComparisonInput,
  type PersistedComparisonIds,
} from "./repository.js";
export type {
  BenchmarkRunRow,
  BenchmarkRunsTable,
  BenchmarkSamplesTable,
  CommitsTable,
  ComparisonRow,
  ComparisonsTable,
  Database,
  EnvironmentFingerprintsTable,
  JobPayload,
  JobRow,
  JobStatus,
  JobType,
  JobsTable,
  PullRequestsTable,
  RepositoriesTable,
  SchemaMigrationsTable,
} from "./schema.js";
