import * as fs from "node:fs";
import * as path from "node:path";

export interface ReadCommand {
  command: string;
  executable: string;
  argv: string[];
  paths: string[];
}
const ROOT_PATH = "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin";
export const READ_ENV = {
  PATH: ROOT_PATH,
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "",
  GIT_PAGER: "cat",
};

function words(text: string): string[] | undefined {
  // No expansion, escapes, substitution, redirects, pipelines or shell operators.
  if (/[\\`$;|<>\n\r]/.test(text)) return;
  if (!/^(?:\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s'"&]+)(?=\s|$))*\s*$/.test(text))
    return;
  const tokens = text.match(/"[^"\n]*"|'[^'\n]*'|[^\s'"&]+/g);
  if (
    !tokens ||
    tokens.join(" ").replace(/\s/g, "") !== text.trim().replace(/\s/g, "")
  )
    return;
  return tokens.map((token) =>
    /^["']/.test(token) ? token.slice(1, -1) : token,
  );
}

function inside(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function inspectedSize(stat: fs.Stats): number {
  if (stat.isFile()) return stat.size;
  if (stat.isDirectory()) return 0;
  throw new Error("Special file");
}

/** Bounded preflight covers every file the controlled invocation may inspect. */
function inspectPaths(
  operands: string[],
  cwd: string,
  root: string,
  recursive: boolean,
  external = false,
): string[] {
  const found: string[] = [];
  let bytes = 0;
  const deadline = performance.now() + 200;
  let ceiling = root;
  function visit(candidate: string, descend: boolean): void {
    if (found.length >= 2000 || performance.now() > deadline)
      throw new Error("Read traversal limit");
    const actual = fs.realpathSync(candidate);
    if (!inside(actual, ceiling) || fs.lstatSync(candidate).isSymbolicLink())
      throw new Error("Read outside root or symlink");
    const stat = fs.statSync(actual);
    bytes += inspectedSize(stat);
    if (bytes > 1024 * 1024) throw new Error("Read byte limit");
    found.push(actual);
    if (stat.isDirectory() && descend) {
      for (const child of fs.readdirSync(actual))
        visit(path.join(actual, child), recursive);
    }
  }
  for (const operand of operands) {
    const resolved = path.resolve(cwd, operand);
    ceiling = external ? fs.realpathSync(resolved) : root;
    visit(resolved, true);
  }
  return found;
}

function executable(name: string): string {
  for (const dir of ROOT_PATH.split(":")) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* Try the next controlled directory. */
    }
  }
  // An unavailable executable is a launch failure, never a shell diagnostic.
  return `/usr/bin/${name}`;
}

function safeGitRepository(root: string): boolean {
  const gitDir = path.join(root, ".git");
  if (!fs.lstatSync(gitDir).isDirectory()) return false;
  // Validate the entire metadata tree before reading config (including links,
  // special files and size limits). Config itself must be a regular file.
  inspectPaths([gitDir], root, root, true);
  const configPath = path.join(gitDir, "config");
  if (!fs.lstatSync(configPath).isFile()) return false;
  for (const special of [
    "commondir",
    "objects/info/alternates",
    "objects/info/http-alternates",
    "info/grafts",
  ]) {
    if (fs.existsSync(path.join(gitDir, special))) return false;
  }
  const config = fs.readFileSync(configPath, "utf8");
  // Fail closed on configurations capable of loading other config or helpers.
  if (
    /include|fsmonitor|hooksPath|filter|diff|pager|sshCommand|worktree|partialClone|promisor|remote|protocol|url|bare\s*=\s*true/i.test(
      config,
    )
  )
    return false;
  return true;
}

function gitArgs(
  args: string[],
  cwd: string,
  root: string,
): string[] | undefined {
  if (cwd !== root || !["status", "log"].includes(args[0] ?? "")) return;
  if (
    args
      .slice(1)
      .some(
        (arg) =>
          !/^(--short|--porcelain(?:=v1)?|--branch|--oneline|--no-decorate|-\d{1,3}|--max-count=\d{1,3})$/.test(
            arg,
          ),
      )
  )
    return;
  if (!safeGitRepository(root)) return;
  return [
    "--no-pager",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.untrackedCache=false",
    "-c",
    "core.excludesFile=/dev/null",
    "-c",
    "core.attributesFile=/dev/null",
    "-c",
    "diff.external=",
    "-c",
    "submodule.recurse=false",
    ...args,
    ...(args[0] === "log"
      ? ["--max-count=100", "--no-ext-diff", "--no-textconv"]
      : ["--ignore-submodules=all"]),
  ];
}

type Invocation = Omit<ReadCommand, "command">;

function fileInvocation(
  name: string,
  args: string[],
  cwd: string,
  root: string,
  external = false,
): Invocation | undefined {
  let operands: string[];
  let argv: string[];
  if (name === "cat") {
    if (!args.length || args.some((arg) => arg.startsWith("-") || arg === ""))
      return;
    operands = args;
    argv = args.map((arg) => path.resolve(cwd, arg));
  } else {
    if (args.some((arg) => arg.startsWith("-") && !/^-[la1]+$/.test(arg)))
      return;
    operands = args.filter((arg) => !arg.startsWith("-"));
    if (!operands.length) operands = ["."];
    argv = [
      ...args.filter((arg) => arg.startsWith("-")),
      ...operands.map((arg) => path.resolve(cwd, arg)),
    ];
  }
  const paths = inspectPaths(operands, cwd, root, false, external);
  if (name === "cat" && paths.some((item) => !fs.statSync(item).isFile()))
    return;
  return { executable: executable(name), argv, paths };
}

function searchFlags(args: string[]): string[] | undefined {
  const flags: string[] = [];
  while (args[0]?.startsWith("-") && args[0] !== "--") {
    const flag = args.shift()!;
    if (
      ![
        "-F",
        "--fixed-strings",
        "-n",
        "--line-number",
        "-i",
        "--ignore-case",
        "-l",
        "--files-with-matches",
      ].includes(flag)
    )
      return;
    flags.push(flag);
  }
  if (args[0] === "--") args.shift();
  return flags;
}

function searchInvocation(
  args: string[],
  cwd: string,
  root: string,
  external = false,
): Invocation | undefined {
  const flags = searchFlags(args);
  if (!flags) return;
  const pattern = args.shift();
  if (pattern === undefined || pattern.length > 1000) return;
  if (args.some((arg) => arg.startsWith("-"))) return;
  const paths = inspectPaths(
    args.length ? args : ["."],
    cwd,
    root,
    true,
    external,
  );
  const files = paths.filter((item) => fs.statSync(item).isFile());
  if (!files.length) return;
  return {
    executable: executable("rg"),
    argv: [
      "--no-config",
      "--no-ignore",
      "--color=never",
      "-F",
      ...flags,
      "--",
      pattern,
      ...files,
    ],
    paths,
  };
}

function findInvocation(
  args: string[],
  cwd: string,
  root: string,
  external = false,
): Invocation | undefined {
  const validName =
    args.length === 3 && args[1] === "-name" && /^[\w.*?-]+$/.test(args[2]!);
  if (args.length !== 1 && !validName) return;
  if (!args[0] || args[0].startsWith("-")) return;
  return {
    executable: executable("find"),
    argv: [path.resolve(cwd, args[0]), ...args.slice(1)],
    paths: inspectPaths([args[0]], cwd, root, true, external),
  };
}

function safeSqliteDatabase(database: string): boolean {
  // Even a read-only SQLite connection can create WAL shared-memory files.
  // Refuse all journal sidecars, including dangling links, without opening them.
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      fs.lstatSync(database + suffix);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return validSqliteHeader(database);
}

function validSqliteHeader(database: string): boolean {
  const fd = fs.openSync(
    database,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 * 1024) return false;
    const header = Buffer.alloc(100);
    if (fs.readSync(fd, header, 0, header.length, 0) !== header.length)
      return false;
    if (
      header.subarray(0, 16).toString("binary") !== "SQLite format 3\0" ||
      header[18] !== 1 ||
      header[19] !== 1
    )
      return false;
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

function sqliteInvocation(
  args: string[],
  cwd: string,
  root: string,
): Invocation | undefined {
  if (
    args.length !== 2 ||
    !/^SELECT (?:\*|[A-Za-z_][A-Za-z_0-9]*(?:, *[A-Za-z_][A-Za-z_0-9]*)*) FROM [A-Za-z_][A-Za-z_0-9]* LIMIT (?:[1-9][0-9]{0,2}|1000)$/i.test(
      args[1]!,
    )
  )
    return;
  const database = path.resolve(cwd, args[0]!);
  const paths = inspectPaths([database], cwd, root, false);
  if (!fs.lstatSync(database).isFile()) return;
  if (!safeSqliteDatabase(database)) return;
  const script = `import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(process.argv[1], { readOnly: true, allowExtension: false }); db.exec('PRAGMA trusted_schema=OFF'); console.log(JSON.stringify(db.prepare(process.argv[2]).all())); db.close();`;
  return {
    executable: process.execPath,
    argv: ["--input-type=module", "-e", script, paths[0]!, args[1]!],
    paths,
  };
}

function invocation(
  tokens: string[],
  cwd: string,
  root: string,
  external = false,
): Invocation | undefined {
  const [name, ...args] = tokens;
  switch (name) {
    case "cat":
    case "ls":
      return fileInvocation(name, args, cwd, root, external);
    case "rg":
      return searchInvocation(args, cwd, root, external);
    case "find":
      return findInvocation(args, cwd, root, external);
    case "sqlite3":
      return sqliteInvocation(args, cwd, root);
    case "git": {
      const argv = gitArgs(args, cwd, root);
      return argv
        ? {
            executable: executable("git"),
            argv,
            paths: inspectPaths(["."], cwd, root, true),
          }
        : undefined;
    }
    default:
      return;
  }
}

/** Uncertain parsing and excluded commands retain the ordinary approval path. */
export function classifyReadCommands(
  args: Readonly<Record<string, unknown>>,
  workspace: string,
  external = false,
): ReadCommand[] | undefined {
  if (
    typeof args.command !== "string" ||
    args.env ||
    args.background ||
    args.job_id
  )
    return;
  try {
    const root = fs.realpathSync(workspace);
    const cwd = fs.realpathSync(
      path.resolve(root, typeof args.cwd === "string" ? args.cwd : "."),
    );
    if (!inside(cwd, root)) return;
    const segments = args.command.split("&&");
    if (segments.length > 4) return;
    const result: ReadCommand[] = [];
    for (const command of segments) {
      const tokens = words(command);
      if (!tokens) return;
      const parsed = invocation(tokens, cwd, root, external);
      if (!parsed) return;
      result.push({ command: command.trim(), ...parsed });
    }
    return result;
  } catch {
    return;
  }
}
