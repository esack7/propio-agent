import * as path from "node:path";
import { InMemoryPermissionStore } from "../policy/index.js";
import type {
  OwnerScope,
  PermissionSettings,
  PermissionStore,
  PermissionUpdateOptions,
} from "../policy/index.js";
import { loadConfigurationSources } from "./configurationSources.js";
import { resolveProjectConfig } from "./projectConfig.js";
import type { RuntimeConfig } from "./runtimeValues.js";
import { FilePermissionStore } from "./permissionStore.js";

type Snapshot = ReturnType<typeof resolveProjectConfig>;

/** Explicit source selection; constructing this adapter never discovers a project. */
export class ProjectPermissionStore implements PermissionStore {
  constructor(
    private readonly user: PermissionStore & {
      savingUnavailableReason?: () => Promise<string | undefined>;
    },
    private readonly snapshot: () => Snapshot,
  ) {}

  savingUnavailableReason(): Promise<string | undefined> {
    return this.user.savingUnavailableReason?.() ?? Promise.resolve(undefined);
  }

  private compose(
    user: PermissionSettings,
    snapshot: Snapshot,
  ): PermissionSettings {
    const constraints = Object.entries(snapshot.ruleOrigins).flatMap(
      ([key, origins]) => {
        const separator = key.indexOf(":");
        const effect = key.slice(0, separator);
        if (effect !== "ask" && effect !== "deny") return [];
        return origins
          .filter((origin) => origin.scope === "project")
          .map((origin) => ({
            effect: effect as "ask" | "deny",
            rule: key.slice(separator + 1),
            source: origin.source,
            field: origin.field,
          }));
      },
    );
    return {
      ...user,
      ruleOrigins: Object.fromEntries(
        Object.entries(snapshot.ruleOrigins).flatMap(([rule, origins]) => {
          const origin = origins.find((entry) => entry.scope === "user");
          return origin
            ? [[rule, { source: origin.source, field: origin.field }]]
            : [];
        }),
      ),
      constraints: [...(user.constraints ?? []), ...constraints],
    };
  }

  async load(owner: OwnerScope): Promise<PermissionSettings> {
    const snapshot = this.snapshot();
    return this.compose(await this.user.load(owner), snapshot);
  }

  async update(
    owner: OwnerScope,
    change: Parameters<PermissionStore["update"]>[1],
    options?: PermissionUpdateOptions,
  ): Promise<PermissionSettings> {
    const updated = await this.user.update(
      owner,
      (current) => {
        const snapshot = this.snapshot();
        const {
          constraints: _constraints,
          ruleOrigins: _ruleOrigins,
          ...next
        } = change(this.compose(current, snapshot));
        return next;
      },
      options,
    );
    try {
      return this.compose(updated, this.snapshot());
    } catch {
      throw new Error(
        "User permissions were saved, but settings could not be reloaded. Fix the settings files before continuing.",
      );
    }
  }
}

/** Fix source paths once; reload and validate all selected settings at each boundary. */
export function createProjectPermissionStore(options: {
  readonly owner: OwnerScope;
  readonly workspace: string;
  readonly home: string;
  readonly userSettingsPath: string;
  readonly projectSettingsPath?: string;
  readonly readOnlyReason?: string;
  /** Runtime values actually applied by the caller, fixed for this session. */
  readonly application?: Readonly<Partial<RuntimeConfig>>;
}): ProjectPermissionStore {
  const application = options.application && { ...options.application };
  const workspace = path.resolve(options.workspace);
  const selected = {
    ...options,
    workspace,
    home: path.resolve(options.home),
    userSettingsPath: path.resolve(workspace, options.userSettingsPath),
    projectSettingsPath:
      options.projectSettingsPath === undefined
        ? undefined
        : path.resolve(workspace, options.projectSettingsPath),
  };
  loadConfigurationSources(selected);
  return new ProjectPermissionStore(
    new FilePermissionStore({
      owner: options.owner,
      filePath: selected.userSettingsPath,
      readOnlyReason: options.readOnlyReason,
    }),
    () =>
      resolveProjectConfig({
        ...loadConfigurationSources(selected),
        application,
      }),
  );
}

/** In-memory explicit snapshots do not acquire ambient filesystem ownership. */
export function snapshotPermissionStore(
  snapshot: Snapshot,
  owner: OwnerScope,
): PermissionStore {
  const userRules = (effect: "allow" | "ask" | "deny") =>
    snapshot.permissions[effect].filter((rule) =>
      snapshot.ruleOrigins[`${effect}:${rule}`]?.some(
        (origin) => origin.scope === "user",
      ),
    );
  const user = new InMemoryPermissionStore({
    [owner]: {
      preset: snapshot.permissions.preset,
      ruleOrigins: Object.fromEntries(
        Object.entries(snapshot.ruleOrigins).flatMap(([key, origins]) => {
          const origin = origins.find((origin) => origin.scope === "user");
          return origin
            ? [[key, { source: origin.source, field: origin.field }]]
            : [];
        }),
      ),
      allow: userRules("allow"),
      ask: userRules("ask"),
      deny: userRules("deny"),
    },
  });
  return new ProjectPermissionStore(user, () => snapshot);
}
