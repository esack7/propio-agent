import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { listWorkspaceFiles, sensitivePath } from "./workspace.js";

type FileState = {
  hash?: string;
  reason?: string;
  mode?: number;
  stamp?: string;
  stored?: boolean;
};
type Snapshot = Record<string, FileState>;
interface Change {
  path: string;
  before?: FileState;
  after?: FileState;
  done?: boolean;
  removalReason?: string;
}
interface UnstoredSource {
  path: string;
  identity: string;
  hash?: string;
  missingAtCapture?: boolean;
}
interface Checkpoint {
  unstoredSources?: UnstoredSource[];
  inventoryIncomplete?: boolean;
  protectedPaths?: string[];
  omitted?: number;
  omittedWarnings?: number;
  restoring?: boolean;
  snapshots?: Snapshot[];
  id: string;
  started: string;
  ended: string;
  changes: Change[];
  warnings: string[];
}
interface Index {
  retention?: string;
  failure?: string;
  root: string;
  checkpoints: Checkpoint[];
}
const aliasKey = (relative: string): string =>
  relative.normalize("NFC").toLowerCase();

function aliasesFor(snapshot: Snapshot): Map<string, string[]> {
  const aliases = new Map<string, string[]>();
  for (const relative of Object.keys(snapshot)) {
    const key = aliasKey(relative);
    const names = aliases.get(key);
    if (names) names.push(relative);
    else aliases.set(key, [relative]);
  }
  return aliases;
}

function changedAliases(
  beforeAliases: Map<string, string[]>,
  afterAliases: Map<string, string[]>,
): Set<string> {
  const renamedAliases = new Set<string>();
  for (const key of new Set([
    ...beforeAliases.keys(),
    ...afterAliases.keys(),
  ])) {
    const beforeNames = beforeAliases.get(key) ?? [];
    const finalNames = new Set(afterAliases.get(key) ?? []);
    if (
      (beforeNames.length !== finalNames.size ||
        beforeNames.some((name) => !finalNames.has(name))) &&
      new Set([...beforeNames, ...finalNames]).size > 1
    )
      renamedAliases.add(key);
  }
  return renamedAliases;
}

const digest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

function incomplete(change: Change): string | undefined {
  return change.removalReason ?? change.before?.reason ?? change.after?.reason;
}
function pendingChange(change: Change): boolean {
  return !change.done && !incomplete(change);
}
function sameCapturedState(before?: FileState, after?: FileState): boolean {
  return (
    before?.hash === after?.hash &&
    before?.stamp === after?.stamp &&
    before?.reason === after?.reason
  );
}
function availableBeforeImage(state?: FileState): FileState | undefined {
  if (state?.hash && state.stored === false)
    return {
      ...state,
      reason: "session storage budget exhausted; before-image unavailable",
    };
  return state;
}
function changeLabel(change: Change): string {
  if (change.done) return "completed";
  if (!change.before) return "created (remove)";
  if (!change.after) return "deleted (recreate)";
  return "modified (restore)";
}
function previewLine(change: Change): string {
  const reason = incomplete(change);
  return `${changeLabel(change)}: ${change.path}${reason ? ` — INCOMPLETE: ${reason}` : ""}`;
}

/** Resolve existing ancestors without requiring host storage to exist yet. */
function canonicalStoragePath(directory: string): string {
  const absolute = path.resolve(directory);
  try {
    return fs.realpathSync(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = path.dirname(absolute);
    if (parent === absolute) throw error;
    return path.join(canonicalStoragePath(parent), path.basename(absolute));
  }
}

/** A sequential-writer private store. Construction is inert; the host explicitly opens it. */
export class WorkspaceRewind {
  private index!: Index;
  private baseline?: Snapshot;
  private started = "";
  private inventory = new Set<string>();
  private inventoryFiles: UnstoredSource[] = [];
  private inventoryIncomplete = false;
  private scope = "";
  private baselineScope = "";
  private baselineAliases = new Map<string, string[]>();
  private materialBytes = 0;
  private evictionOptions?: { removed: Set<Checkpoint>; bytes: number }[];
  private materialSizes = new Map<string, number>();
  private cachedMetadataBudget?: number;
  private warnings: string[] = [];
  private activeMaterials = new Set<string>();
  private cache = new Map<string, { stamp: string; state: FileState }>();
  private constructor(
    private readonly root: string,
    private readonly directory: string,
    private readonly limits: { bytes: number; file: number; turns: number },
    private readonly excludedDirectories: string[],
  ) {}

  static open(options: {
    workspace: string;
    directory: string;
    owner: string;
    session: string;
    limits?: { bytes: number; file: number; turns: number };
    excludedDirectories?: string[];
  }): WorkspaceRewind {
    const scope = digest(
      Buffer.from(JSON.stringify([options.owner, options.session])),
    );
    const store = new WorkspaceRewind(
      fs.realpathSync(options.workspace),
      path.join(options.directory, scope),
      options.limits ?? {
        bytes: 50 * 1024 * 1024,
        file: 5 * 1024 * 1024,
        turns: 10,
      },
      [options.directory, ...(options.excludedDirectories ?? [])].flatMap(
        (directory) => [
          path.resolve(directory),
          canonicalStoragePath(directory),
        ],
      ),
    );
    fs.mkdirSync(options.directory, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(options.directory).isSymbolicLink())
      throw new Error("Linked rewind root refused");
    store.initialize();
    return store;
  }
  private initialize(): void {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(this.directory).isSymbolicLink())
      throw new Error("Linked rewind store refused");
    fs.chmodSync(this.directory, 0o700);
    const filename = path.join(this.directory, "index.json");
    this.index = fs.existsSync(filename)
      ? (JSON.parse(this.readPrivate(filename).toString()) as Index)
      : { root: this.root, checkpoints: [] };
    this.materialBytes = this.usage();
    if (this.index.root !== this.root)
      throw new Error("Rewind workspace identity mismatch");
  }
  private readPrivate(filename: string): Buffer {
    const fd = fs.openSync(
      filename,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
    try {
      if (!fs.fstatSync(fd).isFile())
        throw new Error("Not regular rewind material");
      return fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  private metadataBudget(): number {
    return (this.cachedMetadataBudget ??= this.measureMetadataBudget());
  }
  private measureMetadataBudget(): number {
    // Reserve the largest index written while applying retained restores.
    return (
      Buffer.byteLength(JSON.stringify(this.index)) +
      64 +
      this.index.checkpoints.reduce(
        (bytes, checkpoint) =>
          bytes + 20 + checkpoint.changes.filter(pendingChange).length * 12,
        0,
      )
    );
  }
  private save(): void {
    this.cachedMetadataBudget = undefined;
    const tmp = path.join(this.directory, `${randomUUID()}.tmp`);
    this.collect();
    if (this.materialBytes + this.metadataBudget() > this.limits.bytes) {
      this.collect(false);
    }
    while (this.materialBytes + this.metadataBudget() > this.limits.bytes) {
      if (!this.evictOldest()) break;
    }
    this.boundLatestMetadata();
    const encoded = JSON.stringify(this.index);
    if (Buffer.byteLength(encoded) + this.materialBytes > this.limits.bytes)
      throw new Error(
        "Session storage budget exhausted by checkpoint metadata",
      );
    fs.writeFileSync(tmp, encoded, {
      mode: 0o600,
      flag: "wx",
    });
    const fd = fs.openSync(tmp, fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, path.join(this.directory, "index.json"));
    const directoryFd = fs.openSync(this.directory, fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(directoryFd);
    } finally {
      fs.closeSync(directoryFd);
    }
  }
  private boundLatestMetadata(): void {
    const latest = this.index.checkpoints[this.index.checkpoints.length - 1];
    if (!latest || latest.restoring) return;
    while (this.metadataBudget() + this.materialBytes > this.limits.bytes) {
      if (!this.trimCheckpointMetadata(latest)) break;
      this.cachedMetadataBudget = undefined;
      this.collect(false);
    }
  }
  private trimCheckpointMetadata(checkpoint: Checkpoint): boolean {
    if (checkpoint.warnings.length) {
      checkpoint.warnings.pop();
      checkpoint.omittedWarnings = (checkpoint.omittedWarnings ?? 0) + 1;
    } else if (checkpoint.unstoredSources?.length) {
      delete checkpoint.unstoredSources;
      checkpoint.inventoryIncomplete = true;
    } else if (checkpoint.changes.length) {
      checkpoint.changes.pop();
      if (!checkpoint.changes.some((change) => !change.before))
        delete checkpoint.protectedPaths;
      checkpoint.omitted = (checkpoint.omitted ?? 0) + 1;
    } else return false;
    return true;
  }
  private material(hash: string): string {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid rewind digest");
    return path.join(this.directory, hash);
  }
  private safe(relative: string): string {
    const absolute = path.resolve(this.root, relative);
    if (
      !relative ||
      !absolute.startsWith(this.root + path.sep) ||
      sensitivePath(relative) ||
      this.excluded(absolute)
    )
      throw new Error(`Unsafe or excluded path: ${relative}`);
    let cursor = this.root;
    for (const part of path.relative(this.root, absolute).split(path.sep)) {
      cursor = path.join(cursor, part);
      try {
        if (fs.lstatSync(cursor).isSymbolicLink())
          throw new Error(`Symlink refused: ${relative}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return absolute;
  }
  private usage(): number {
    for (const name of fs.readdirSync(this.directory)) {
      if (/^[a-f0-9]{64}$/.test(name))
        this.materialSizes.set(name, fs.lstatSync(this.material(name)).size);
      else if (name.endsWith(".tmp"))
        fs.unlinkSync(path.join(this.directory, name));
    }
    return [...this.materialSizes.values()].reduce(
      (sum, size) => sum + size,
      0,
    );
  }

  private collect(retainCache = true): void {
    const live = new Set<string>();
    const retain = (state?: FileState) => {
      if (state?.hash) live.add(state.hash);
    };
    for (const checkpoint of this.index.checkpoints)
      this.retainCheckpoint(checkpoint, retain);
    for (const state of Object.values(this.baseline ?? {})) retain(state);
    for (const hash of this.activeMaterials) live.add(hash);

    for (const cached of this.cache.values())
      if (retainCache && cached.state.stored) retain(cached.state);
    this.removeUnreferenced(live);
  }
  private removeUnreferenced(live: Set<string>): void {
    for (const [name, size] of this.materialSizes)
      if (!live.has(name)) {
        this.materialBytes -= size;
        this.materialSizes.delete(name);
        fs.unlinkSync(this.material(name));
      }
  }
  private retainCheckpoint(
    checkpoint: Checkpoint,
    retain: (state?: FileState) => void,
  ): void {
    for (const snapshot of checkpoint.snapshots ?? [])
      for (const state of Object.values(snapshot)) retain(state);
    for (const change of checkpoint.changes) {
      retain(change.before);
    }
  }
  private cachedFile(relative: string, stamp: string): FileState | undefined {
    const cached = this.cache.get(relative);
    if (cached?.stamp !== stamp) {
      this.cache.delete(relative);
      return undefined;
    }
    if (!cached.state.hash) return cached.state;
    const stored = fs.existsSync(this.material(cached.state.hash));
    if (!stored && !this.baseline && this.makeRoom(Number(stamp.split(":")[0])))
      return undefined;
    // Digest memoization survives material reclamation. Never reread an
    // unchanged file unless there is room to actually retain its bytes.
    cached.state = { ...cached.state, stored };
    return cached.state;
  }

  private captureFile(relative: string): FileState | undefined {
    if (sensitivePath(relative)) return { reason: "sensitive path excluded" };
    try {
      const filename = this.safe(relative);
      const stat = fs.lstatSync(filename, { bigint: true });
      if (!stat.isFile()) return { reason: "not a regular file" };
      const stamp = `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      if (stat.size > BigInt(this.limits.file))
        return {
          reason: `file exceeds ${this.limits.file} byte capture limit`,
          stamp,
        };
      const cached = this.cachedFile(relative, stamp);
      if (cached) return cached;
      return this.storeFile(relative, filename, stat, stamp);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.cache.delete(relative);
        return undefined;
      }
      return { reason: `capture failed: ${String(error)}` };
    }
  }
  private boundedRead(filename: string): Buffer {
    const fd = fs.openSync(
      filename,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
    try {
      const buffer = Buffer.alloc(
        Math.min(Number(fs.fstatSync(fd).size) + 1, this.limits.file + 1),
      );
      const count = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (count > this.limits.file)
        throw new Error("File exceeds capture limit");
      return buffer.subarray(0, count);
    } finally {
      fs.closeSync(fd);
    }
  }
  private evictOldest(protectLatest = true): boolean {
    const index = this.index.checkpoints.findIndex(
      (checkpoint) =>
        !checkpoint.restoring &&
        (!protectLatest ||
          checkpoint !==
            this.index.checkpoints[this.index.checkpoints.length - 1]),
    );
    if (index < 0) return false;
    this.index.checkpoints.splice(index, 1);
    this.cachedMetadataBudget = undefined;
    this.index.retention =
      "Older rewind checkpoints were removed by retention pressure.";
    this.collect(false);
    return true;
  }
  private makeRoom(bytes: number): boolean {
    // Reserve room for checkpoint metadata and durable restore progress.
    const reserve = Math.min(1024 * 1024, Math.floor(this.limits.bytes / 2));
    if (bytes > this.limits.bytes - reserve) return false;
    const fits = () =>
      this.materialBytes + bytes <= this.limits.bytes - reserve &&
      this.materialBytes + bytes + Math.max(reserve, this.metadataBudget()) <=
        this.limits.bytes;
    if (fits()) return true;
    // Keep unchanged cached bytes, including paths not yet visited in this
    // baseline. Evict checkpoints only when doing so can admit the file.
    this.admitByEviction(bytes, reserve);
    return fits();
  }

  private admitByEviction(bytes: number, reserve: number): void {
    if (!this.evictionOptions) {
      const removed = new Set<Checkpoint>();
      this.evictionOptions = this.index.checkpoints
        .slice(0, -1)
        .filter((checkpoint) => !checkpoint.restoring)
        .map((checkpoint) => {
          removed.add(checkpoint);
          return {
            removed: new Set(removed),
            bytes: this.retainedBytesWithout(removed),
          };
        });
    }
    const option = this.evictionOptions.find(
      (option) =>
        option.bytes + bytes + Math.max(reserve, this.metadataBudget()) <=
        this.limits.bytes,
    );
    if (!option) return;
    this.index.checkpoints = this.index.checkpoints.filter(
      (item) => !option.removed.has(item),
    );
    this.index.retention =
      "Older rewind checkpoints were removed by retention pressure.";
    this.cachedMetadataBudget = undefined;
    this.collect();
  }

  private retainedBytesWithout(removed: Set<Checkpoint>): number {
    const live = new Set(this.activeMaterials);
    for (const cached of this.cache.values())
      if (cached.state.stored && cached.state.hash) live.add(cached.state.hash);
    const retain = (state?: FileState) => {
      if (state?.hash) live.add(state.hash);
    };
    for (const state of Object.values(this.baseline ?? {})) retain(state);
    for (const checkpoint of this.index.checkpoints)
      if (!removed.has(checkpoint)) this.retainCheckpoint(checkpoint, retain);
    return this.materialSize(live);
  }

  private materialSize(hashes: Iterable<string>): number {
    let bytes = 0;
    for (const hash of hashes) bytes += this.materialSizes.get(hash) ?? 0;
    return bytes;
  }

  private storeFile(
    relative: string,
    filename: string,
    stat: fs.BigIntStats,
    stamp: string,
  ): FileState {
    const bytes = this.boundedRead(filename);
    const hash = digest(bytes);
    const stored =
      fs.existsSync(this.material(hash)) ||
      (!!this.baseline ? false : this.makeRoom(bytes.length));
    if (stored && !fs.existsSync(this.material(hash))) {
      const tmp = path.join(this.directory, `${randomUUID()}.tmp`);
      try {
        fs.writeFileSync(tmp, bytes, { mode: 0o600, flag: "wx" });
        const fd = fs.openSync(tmp, "r");
        try {
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(tmp, this.material(hash));
      } finally {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      }
      this.materialBytes += bytes.length;
      this.materialSizes.set(hash, bytes.length);
      // Newly admitted bytes are pinned by this baseline and every projection.
      for (const option of this.evictionOptions ?? [])
        option.bytes += bytes.length;
    }
    const state = { hash, stored, mode: Number(stat.mode) & 0o777 };
    this.cache.set(relative, { stamp, state });
    return state;
  }
  private excluded(absolute: string): boolean {
    return this.excludedDirectories.some(
      (directory) =>
        absolute === directory || absolute.startsWith(directory + path.sep),
    );
  }
  private pruneCache(paths: string[]): void {
    const listed = new Set(paths);
    for (const [relative, cached] of this.cache) {
      try {
        if (!listed.has(relative)) {
          this.cache.delete(relative);
          continue;
        }
        const stat = fs.lstatSync(this.safe(relative), { bigint: true });
        const stamp = `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
        if (!stat.isFile() || cached.stamp !== stamp)
          this.cache.delete(relative);
      } catch {
        this.cache.delete(relative);
      }
    }
  }
  private snapshot(
    listed = listWorkspaceFiles(this.root, (filename) =>
      this.excluded(filename),
    ),
  ): Snapshot {
    const snapshot: Snapshot = Object.create(null) as Snapshot;
    this.scope = listed.scope;
    for (const relative of listed.paths) {
      const state = this.captureFile(relative);
      if (state) snapshot[relative] = state;
      if (state?.hash && state.stored) this.activeMaterials.add(state.hash);
      if (state?.reason)
        this.warnings.push(`INCOMPLETE: ${relative}: ${state.reason}`);
    }
    return snapshot;
  }
  captureFailed(error: unknown): void {
    this.index.failure = `INCOMPLETE: latest turn capture failed: ${String(error)}. An older checkpoint may be shown.`;
    try {
      this.save();
    } catch {
      /* Retain the warning in memory if storage failed. */
    }
  }
  begin(): void {
    this.warnings = [];
    this.evictionOptions = undefined;
    this.activeMaterials.clear();
    this.baseline = undefined;
    const listed = listWorkspaceFiles(this.root, (filename) =>
      this.excluded(filename),
    );
    this.pruneCache(listed.paths);
    this.collect();
    this.save();
    this.started = new Date().toISOString();
    this.inventory.clear();
    this.inventoryFiles = [];
    this.inventoryIncomplete = false;
    this.visitInventory(this.root);
    this.baseline = this.snapshot(listed);
    this.baselineScope = this.scope;
    this.baselineAliases = aliasesFor(this.baseline);
  }

  private visitInventory(directory: string): void {
    try {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const filename = path.join(directory, entry.name);
        if (this.excluded(filename)) continue;
        const relative = path.relative(this.root, filename);
        this.inventory.add(aliasKey(relative));
        const stat = fs.lstatSync(filename);
        if (stat.isFile())
          this.inventoryFiles.push({
            path: relative,
            identity: `${stat.dev}:${stat.ino}`,
          });
        else if (stat.isDirectory()) this.visitInventory(filename);
      }
    } catch (error) {
      this.inventoryIncomplete = true;
      this.warnings.push(
        `INCOMPLETE: inventory unavailable for ${path.relative(this.root, directory)}: ${String(error)}`,
      );
    }
  }

  checkpoint(): void {
    if (this.baseline) this.snapshot();
  }
  finish(): void {
    if (!this.baseline) return;
    const baselineScope = this.baselineScope;
    const after = this.snapshot();
    const changes: Change[] = [];
    const renamedAliases = changedAliases(
      this.baselineAliases,
      aliasesFor(after),
    );
    for (const relative of new Set([
      ...Object.keys(this.baseline),
      ...Object.keys(after),
    ])) {
      const change = this.captureChange(
        relative,
        after,
        baselineScope,
        renamedAliases,
      );
      if (change) changes.push(change);
    }

    this.retainChanges(changes, this.baseline);
    this.baseline = undefined;
    this.activeMaterials.clear();
    if (this.warnings.length && !changes.length)
      this.index.failure =
        "INCOMPLETE: latest unchanged turn had capture omissions; ignored, excluded or over-budget files cannot be restored.";
    else delete this.index.failure;
    this.collect();
    this.save();
  }
  private retainChanges(changes: Change[], baseline: Snapshot): void {
    if (changes.length) {
      // Resolve conservative copy/move coverage while the baseline inventory is
      // available. Persist verdicts per change, never the whole workspace tree.
      const sources = this.inventoryFiles.filter((source) => {
        const state = baseline[source.path];
        if (state?.hash && state.stored) return false;
        source.hash = state?.hash;
        source.missingAtCapture =
          !source.hash && !this.protectedStat(source.path);
        return true;
      });
      const checkpoint: Checkpoint = {
        unstoredSources: [],
        id: randomUUID(),
        started: this.started,
        ended: new Date().toISOString(),
        changes,
        warnings: [...new Set(this.warnings)],
      };
      for (const change of changes) {
        if (change.before) continue;
        try {
          if (this.inventoryIncomplete)
            throw new Error(
              "baseline inventory unavailable; preserve created files and restore manually",
            );
          this.validateUnstoredSources(
            change,
            fs.lstatSync(this.safe(change.path)),
            sources,
          );
        } catch (error) {
          change.removalReason = `INCOMPLETE: ${String(error)}`;
        }
      }
      this.index.checkpoints.push(checkpoint);
    }
    while (this.index.checkpoints.length > this.limits.turns) {
      if (!this.evictOldest()) break;
    }
  }
  /** Release speculative source copies, preserving durable restore material. */
  close(): void {
    this.baseline = undefined;
    this.activeMaterials.clear();
    this.cache.clear();
    this.collect(false);
  }
  private absenceUnproven(relative: string, baselineScope: string): boolean {
    return (
      this.inventory.has(aliasKey(relative)) ||
      baselineScope !== this.scope ||
      relative
        .split(path.sep)
        .some((part) =>
          [".git", "node_modules", "dist", "coverage"].includes(part),
        )
    );
  }
  private captureChange(
    relative: string,
    after: Snapshot,
    baselineScope: string,
    renamedAliases: Set<string>,
  ): Change | undefined {
    let before = this.baseline![relative];
    const final = after[relative] ?? this.captureFile(relative);
    if (sameCapturedState(before, final)) return undefined;
    const key = aliasKey(relative);
    if (renamedAliases.has(key))
      return {
        path: relative,
        before: {
          ...before,
          reason:
            "filesystem alias rename; automatic restore unavailable; preserve files and restore manually",
        },
        after: after[relative],
      };
    if (!before && this.absenceUnproven(relative, baselineScope))
      before = {
        reason: "baseline absence unproven; listing coverage changed",
      };
    if (sameCapturedState(before, final)) return undefined;
    return {
      path: relative,
      before: availableBeforeImage(before),
      after: final,
    };
  }
  preview(): { id: string; lines: string[]; paths: string[] } {
    const checkpoint = [...this.index.checkpoints]
      .reverse()
      .find((item) => item.changes.length || item.omitted);
    if (!checkpoint)
      throw new Error(
        [
          this.index.failure,
          this.index.retention,
          "No captured workspace changes. Enable runtime.rewind and complete a turn first.",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    const aliases = this.removalAliases(checkpoint.changes);
    return {
      id: checkpoint.id,
      paths: checkpoint.changes.filter(pendingChange).flatMap((change) => {
        try {
          return [this.safe(change.path)];
        } catch {
          return [];
        }
      }),
      lines: [
        `Capture window: ${checkpoint.started} through ${checkpoint.ended}`,
        "External editor changes within this window may be included. External writes can race the final digest check and replacement.",
        "INCOMPLETE coverage: ignored and excluded content cannot be restored.",
        "Host-owned session and rewind storage is excluded from capture and restore.",
        ...(this.index.failure ? [this.index.failure] : []),
        ...(this.index.retention ? [this.index.retention] : []),
        ...(checkpoint.omitted
          ? [
              `INCOMPLETE: ${checkpoint.omitted} paths omitted because the session metadata budget was exhausted; capture a smaller turn.`,
            ]
          : []),
        ...(checkpoint.omittedWarnings
          ? [
              `INCOMPLETE: ${checkpoint.omittedWarnings} coverage warnings omitted because the session metadata budget was exhausted.`,
            ]
          : []),
        ...checkpoint.warnings,
        ...checkpoint.changes.map((change) =>
          this.previewChange(change, checkpoint, aliases),
        ),
      ],
    };
  }
  private previewChange(
    change: Change,
    checkpoint: Checkpoint,
    aliases: Map<string, string[]>,
  ): string {
    const line = previewLine(change);
    if (change.done) return line;
    try {
      this.safe(change.path);
      this.validateMaterial(change.before);
      if (!change.before) this.validateRemoval(change, checkpoint, aliases);
      return line;
    } catch (error) {
      return `${line} — INCOMPLETE: ${String(error)}`;
    }
  }
  private validate(change: Change): void {
    const filename = this.safe(change.path);
    const reason = incomplete(change);
    if (reason)
      throw new Error(`Incomplete capture: ${change.path}; ${reason}`);
    const current = this.currentDigest(filename, change.path);
    if (current !== change.after?.hash)
      throw new Error(`Conflict: ${change.path}; later edits preserved`);
    this.validateMaterial(change.before);
    let parent = path.dirname(filename);
    while (!fs.existsSync(parent)) parent = path.dirname(parent);
    fs.accessSync(parent, fs.constants.W_OK);
  }
  private validateMaterial(state?: FileState): void {
    if (!state?.hash) return;
    if (digest(this.readPrivate(this.material(state.hash))) !== state.hash)
      throw new Error("Missing or corrupt before-image; capture a new turn");
  }
  private currentDigest(
    filename: string,
    relative: string,
  ): string | undefined {
    try {
      const stat = fs.lstatSync(filename);
      if (!stat.isFile() || stat.size > this.limits.file)
        throw new Error(`Changed file: ${relative}`);
      return digest(this.boundedRead(filename));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    }
  }
  /** Inspect aliases without reading excluded content or following ancestors. */
  private protectedStat(relative: string): fs.Stats | undefined {
    const absolute = path.resolve(this.root, relative);
    if (!absolute.startsWith(this.root + path.sep))
      throw new Error(`Unsafe protected path: ${relative}`);
    let cursor = this.root;
    const parts = path.relative(this.root, absolute).split(path.sep);
    try {
      for (const part of parts.slice(0, -1)) {
        cursor = path.join(cursor, part);
        const stat = fs.lstatSync(cursor);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
      }
      return fs.lstatSync(absolute);
    } catch (error) {
      if (
        ["ENOENT", "ENOTDIR"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        return undefined;
      throw error;
    }
  }
  private validateRemoval(
    change: Change,
    checkpoint: Checkpoint,
    aliases: Map<string, string[]>,
  ): void {
    const filename = this.safe(change.path);
    const target = fs.lstatSync(filename);
    if (
      !fs.readdirSync(path.dirname(filename)).includes(path.basename(filename))
    )
      throw new Error(
        `Conflict: ${change.path}; filesystem spelling changed; later edits preserved`,
      );
    if (!checkpoint.unstoredSources || checkpoint.inventoryIncomplete)
      throw new Error(
        "INCOMPLETE: baseline inventory unavailable; preserve created files and restore manually",
      );
    this.validateUnstoredSources(change, target, checkpoint.unstoredSources);
    this.validateProtectedAliases(change, target, aliases);
    if (target.nlink > 1)
      throw new Error(
        `Conflict: ${change.path} aliases pre-existing content; later edits preserved`,
      );
    if (!aliases.get(`${target.dev}:${target.ino}`)?.includes(change.path))
      throw new Error(
        `Conflict: ${change.path}; filesystem identity changed; later edits preserved`,
      );
  }
  private validateUnstoredSources(
    change: Change,
    target: fs.Stats,
    sources: UnstoredSource[],
  ): void {
    for (const source of sources) {
      const identityMatches = source.identity === `${target.dev}:${target.ino}`;
      if (identityMatches)
        throw new Error(
          `INCOMPLETE: ${change.path} aliases pre-existing ${source.path} whose baseline content was not stored; preserve it and restore manually`,
        );
      const hashMatches = source.hash && source.hash === change.after?.hash;
      // Excluded content is never read. Disappearance during the capture
      // window may be a copy-and-delete move; later moves are unrelated.
      const unknownSourceMissing = source.missingAtCapture;
      if (hashMatches || unknownSourceMissing)
        throw new Error(
          `INCOMPLETE: ${change.path} may contain unrestorable baseline content from ${source.path}; preserve it and restore manually`,
        );
    }
  }
  private liveAliasPaths(directory = this.root): string[] {
    const paths: string[] = [];
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (this.excluded(filename)) continue;
      if (entry.isDirectory()) {
        for (const relative of this.liveAliasPaths(filename))
          paths.push(relative);
      } else if (entry.isFile()) paths.push(path.relative(this.root, filename));
    }
    return paths;
  }
  /** One identity inventory per preview/preflight, shared by all removals. */
  private removalAliases(changes: Change[]): Map<string, string[]> {
    const aliases = new Map<string, string[]>();
    if (!changes.some((change) => pendingChange(change) && !change.before))
      return aliases;
    for (const relative of this.liveAliasPaths()) {
      const stat = this.protectedStat(relative);
      if (!stat?.isFile()) continue;
      const identity = `${stat.dev}:${stat.ino}`;
      const paths = aliases.get(identity) ?? [];
      paths.push(relative);
      aliases.set(identity, paths);
    }
    return aliases;
  }
  private validateProtectedAliases(
    change: Change,
    target: fs.Stats,
    aliases: Map<string, string[]>,
  ): void {
    const other = aliases
      .get(`${target.dev}:${target.ino}`)
      ?.find((relative) => relative !== change.path);
    if (other)
      throw new Error(
        `Conflict: ${change.path} aliases pre-existing ${other}; later edits preserved`,
      );
  }
  private applyChange(
    change: Change,
    checkpoint: Checkpoint,
    aliases: Map<string, string[]>,
  ): void {
    const filename = this.safe(change.path);
    const bytes = change.before?.hash
      ? this.readPrivate(this.material(change.before.hash))
      : undefined;
    if (bytes) {
      this.safe(change.path);
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      const tmp = path.join(path.dirname(filename), `.rewind-${randomUUID()}`);
      try {
        fs.writeFileSync(tmp, bytes, {
          mode: change.before?.mode ?? 0o600,
          flag: "wx",
        });
        fs.chmodSync(tmp, change.before?.mode ?? 0o600);
        this.validate(change);
        this.replaceFile(tmp, filename);
      } finally {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      }
    } else {
      this.validateRemoval(change, checkpoint, aliases);
      // Alias inventory work must precede the final path and content checks.
      this.validate(change);
      fs.unlinkSync(this.safe(change.path));
    }
  }
  private replaceFile(source: string, destination: string): void {
    fs.renameSync(source, destination);
  }
  private reconcileRestore(checkpoint: Checkpoint): void {
    {
      for (const change of checkpoint.changes.filter(pendingChange)) {
        if (
          this.currentDigest(this.safe(change.path), change.path) ===
          change.before?.hash
        )
          change.done = true;
      }
    }
  }
  private assertCompleteRestore(
    checkpoint: Checkpoint,
    completed: string[],
  ): void {
    const skipped = checkpoint.changes.filter((change) => incomplete(change));
    if (skipped.length || checkpoint.omitted)
      throw new Error(
        `Rewind partial. Completed paths: ${JSON.stringify(completed)}. Skipped paths: ${skipped.map((change) => change.path).join(", ")}; incomplete capture cannot be restored (${checkpoint.omitted ?? 0} additional paths omitted).`,
      );
  }
  private preflightRestore(
    checkpoint: Checkpoint,
    aliases: Map<string, string[]>,
  ): Change[] {
    const pending = checkpoint.changes.filter(pendingChange);
    for (const change of pending) {
      this.validate(change);
      if (change.before) continue;
      try {
        this.validateRemoval(change, checkpoint, aliases);
      } catch (error) {
        if (!String(error).includes("INCOMPLETE:")) throw error;
        change.removalReason = String(error);
      }
    }
    return pending;
  }
  private removeCheckpoint(checkpoint: Checkpoint): void {
    const checkpoints = this.index.checkpoints;
    this.index.checkpoints = checkpoints.filter((item) => item !== checkpoint);
    try {
      this.save();
    } catch (error) {
      this.index.checkpoints = checkpoints;
      throw error;
    }
  }
  restore(id: string, beforeMutation?: () => void): string[] {
    const checkpoint = this.index.checkpoints.find((item) => item.id === id);
    if (!checkpoint) throw new Error("Stale rewind preview; preview again");
    const completed = checkpoint.changes
      .filter((change) => change.done)
      .map((change) => change.path);
    try {
      this.reconcileRestore(checkpoint);
      completed.splice(
        0,
        completed.length,
        ...checkpoint.changes
          .filter((change) => change.done)
          .map((change) => change.path),
      );
      const aliases = this.removalAliases(checkpoint.changes);
      const pending = this.preflightRestore(checkpoint, aliases);
      checkpoint.restoring = true;
      this.save();
      beforeMutation?.();
      for (const change of pending.filter(pendingChange)) {
        this.applyChange(change, checkpoint, aliases);
        change.done = true;
        completed.push(change.path);
        this.save();
      }
      this.removeCheckpoint(checkpoint);
    } catch (error) {
      throw new Error(
        `Rewind stopped: ${String(error)}. Completed paths: ${JSON.stringify(completed)}. Retry /rewind after resolving the conflict.`,
      );
    }
    try {
      this.collect();
    } catch {
      // The checkpoint removal is durable; leftover material can be reclaimed later.
    }
    this.assertCompleteRestore(checkpoint, completed);
    return completed;
  }
}
