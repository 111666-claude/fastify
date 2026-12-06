import type { FastifyPluginAsync, FastifyPluginCallback, FastifyPluginOptions } from './plugin'

/**
 * Outcome of an atomic plugin-group load.
 *
 * - `success`: the whole group was validated and published.
 * - `failed`: validation or sandbox loading failed; the previous graph is
 *   unchanged and `conflicts` identifies the offending instance(s).
 * - `cancelled`: the operation was aborted via its signal/handle; nothing
 *   was published.
 * - `duplicate`: the same operation/group was already submitted (or is in
 *   flight); this trigger did not register anything new. `ok` reflects the
 *   outcome of the originating operation.
 */
export type PluginGroupStatus = 'success' | 'failed' | 'cancelled' | 'duplicate'

export interface PluginGroupInstanceRef {
  /** Zero-based position of the entry in the submitted group. */
  index: number | null
  /** Resolved plugin/display name, when available. */
  name: string | null
  /** Explicit entry id, when provided. */
  id: string | null
}

export type PluginGroupConflictType =
  | 'invalid-group'
  | 'invalid-plugin'
  | 'name-conflict'
  | 'dependency-conflict'
  | 'dependency-cycle'
  | 'route-conflict'
  | 'not-found-route-conflict'
  | 'decorator-conflict'
  | 'decorator-dependency'
  | 'version-conflict'
  | 'timeout'
  | 'commit-conflict'
  | 'sandbox-error'
  | 'internal-error'
  | 'plugin-error'
  | 'boot-state'
  | (string & {})

export interface PluginGroupConflict {
  /** Stable Fastify error code associated with the conflict. */
  code: string
  /** Machine-readable conflict category. */
  type: PluginGroupConflictType
  /** Human-readable description. */
  message: string
  /** The conflicting route, decorator or dependency name, when known. */
  target: string | null
  /** The group instance that produced the conflict. */
  instance: PluginGroupInstanceRef
  /** All instances involved (e.g. both owners of a name collision). */
  instances?: PluginGroupInstanceRef[]
}

export interface PluginGroupPublishedEntry {
  index: number
  name: string
  id: string | null
  /** Stable identity used for idempotent deduplication. */
  identity: string
  /** Number of router records (routes + generated HEAD routes) captured. */
  routeCount?: number
}

export interface PluginGroupSkippedEntry {
  index: number
  name: string
  identity?: string
  reason: string
  duplicateOf?: number
}

export interface PluginGroupLoadResult {
  /** True only when the requested group is present in the live graph. */
  ok: boolean
  status: PluginGroupStatus
  /** Id of the originating operation (shared by coalesced duplicates). */
  operationId: string
  /** Id of this specific call (distinct for duplicate triggers). */
  callId: string
  /** Resolved idempotency key. */
  key: string | null
  /** Group label, when provided. */
  group: string | null
  /** Stable fingerprint of the normalized group. */
  fingerprint: string | null
  /** Entries published by this operation. */
  published: PluginGroupPublishedEntry[]
  /** Entries skipped (e.g. duplicates inside the group). */
  skipped: PluginGroupSkippedEntry[]
  /** Structured conflicts; empty for success/cancelled/duplicate results. */
  conflicts: PluginGroupConflict[]
  /** Original error for failed/cancelled operations, when available. */
  error: Error | null
  errorCode: string | null
  durationMs: number
  /** For `duplicate` results: the operation id this call coalesced with. */
  duplicateOf: string | null
  /** The originating terminal result for coalesced duplicate calls. */
  outcome?: PluginGroupLoadResult | null
  /** Re-run the same group; a failed/cancelled key starts a fresh attempt. */
  retry: (overrides?: PluginGroupOptions) => Promise<PluginGroupLoadResult>
}

export interface PluginGroupEntryOptions extends FastifyPluginOptions {
  prefix?: string
}

export type PluginGroupPlugin = FastifyPluginCallback | FastifyPluginAsync

/**
 * One group entry. Accepted forms:
 *   - a plugin function,
 *   - a `[plugin, options]` tuple,
 *   - an object descriptor with `plugin` and optional metadata.
 */
export type PluginGroupEntry =
  | PluginGroupPlugin
  | [plugin: PluginGroupPlugin, options?: PluginGroupEntryOptions]
  | {
    plugin: PluginGroupPlugin
    options?: PluginGroupEntryOptions
    /** Alias for `options`. */
    opts?: PluginGroupEntryOptions
    /** Stable identity for idempotent registration. */
    id?: string
    /** Instance label / reported name. */
    name?: string
    /** Entry-level prefix (composed after the group prefix). */
    prefix?: string
    /** Explicit dependency names (in addition to plugin-meta dependencies). */
    dependsOn?: string[]
    /** Alias for `dependsOn`. */
    dependencies?: string[]
  }

export interface PluginGroupOptions {
  /** Idempotency key; repeated/concurrent calls coalesce onto one operation. */
  key?: string
  /** Alias for `key`. */
  idempotencyKey?: string
  /** Human-readable group name used in reports and error messages. */
  name?: string
  /** Prefix applied to every entry (composed with entry prefixes). */
  prefix?: string
  /** Abort signal; aborting cancels the load without publishing. */
  signal?: AbortSignal
  /** Per-group sandbox plugin timeout in milliseconds. */
  timeout?: number
}

export interface PluginGroupDescriptor extends PluginGroupOptions {
  plugins: PluginGroupEntry[]
  /** Alias for `plugins`. */
  entries?: PluginGroupEntry[]
  /** Alias for `plugins`. */
  list?: PluginGroupEntry[]
}

export interface PluginGroupHandle {
  id: string
  promise: Promise<PluginGroupLoadResult>
  signal: AbortSignal
  cancelled: boolean
  cancel: (reason?: unknown) => void
}

export interface PluginGroupBuilder {
  add(plugin: PluginGroupPlugin, options?: PluginGroupEntryOptions): this
  add(entry: PluginGroupEntry): this
  /** Alias for `add`. */
  use(plugin: PluginGroupPlugin, options?: PluginGroupEntryOptions): this
  use(entry: PluginGroupEntry): this
  key(key: string): this
  name(name: string): this
  prefix(prefix: string): this
  signal(signal: AbortSignal): this
  /** Start loading immediately and return a cancelable handle. */
  start(): PluginGroupHandle
  /** Start loading and await the direct result. */
  load(options?: PluginGroupOptions): Promise<PluginGroupLoadResult>
  /** Cancel the most recently started handle. */
  cancel(reason?: unknown): this
}

export type PluginGroupInput = PluginGroupEntry[] | PluginGroupDescriptor | PluginGroupBuilder
