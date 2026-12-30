import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class DatabaseStorageBackendError extends Schema.TaggedError<DatabaseStorageBackendError>()(
  "DatabaseStorageBackendError",
  { cause: Schema.Defect() },
) {}
export interface StorageAccounting {
  readonly databaseBytes: number;
  readonly reclaimableBytes: number;
  readonly reusableBytes?: number;
  readonly storedBytes?: number;
  readonly metadataBytes?: number;
  readonly filesystemBytes?: number;
  readonly fragmentedBytes?: number;
  readonly internalFragmentedBytes?: number;
  readonly pinnedBytes?: number;
  readonly pinnedSampleTruncated?: boolean;
  readonly estimatedTrimBytes?: number;
  readonly headerBytes?: number;
  readonly allocatedBytes?: number;
  readonly incrementalVacuum: boolean;
  readonly autoVacuum: number;
}
export class DatabaseStorageBackend extends Context.Service<
  DatabaseStorageBackend,
  {
    readonly expireToolOutputs?: Effect.Effect<
      { readonly more: boolean; readonly scanned: number; readonly expired: number; readonly removed_bytes: number } | null,
      DatabaseStorageBackendError
    >;
    /** File-only accounting for frequent polls. Detailed inspection may acquire a writer. */
    readonly footprint?: Effect.Effect<StorageAccounting, DatabaseStorageBackendError>;
    readonly inspect: Effect.Effect<StorageAccounting, DatabaseStorageBackendError>;
    readonly reclaim: Effect.Effect<void, DatabaseStorageBackendError>;
    readonly spaceShortfall: (
      databasePath: string,
      liveBytes: number,
    ) => Effect.Effect<
      {
        readonly neededBytes: number;
        readonly freeBytes: number;
      } | null,
      DatabaseStorageBackendError
    >;
  }
>()("t3/persistence/DatabaseStorageBackend") {}
