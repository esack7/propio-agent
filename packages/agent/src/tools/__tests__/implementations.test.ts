import * as realFs from "node:fs";
let resolveToolPath: (raw: unknown, root: string) => string;
let executeNodeShell: import("../nodeShell.js").ShellExecutor;
const pathOptions = {
  resolvePath: (raw: unknown) => resolveToolPath(raw, "/test"),
};
const localOptions = {
  workspaceRoot: "/test",
  shellExecutor: (options: import("../nodeShell.js").ShellExecutionOptions) =>
    executeNodeShell(options),
};
import {
  jest,
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
} from "@jest/globals";

jest.unstable_mockModule("fs/promises", () => ({
  readFile: jest.fn(),
  writeFile: jest.fn(),
  readdir: jest.fn(),
  mkdir: jest.fn(),
  rm: jest.fn(),
  rename: jest.fn(),
  stat: jest.fn(),
  open: jest.fn(),
  realpath: jest.fn(async (value: string) => value),
}));

const mockStatSync = jest.fn(() => ({
  isDirectory: () => true,
  isFile: () => true,
}));
const mockReaddirSync = jest.fn();
const fsMock = {
  ...realFs,
  realpathSync: jest.fn((value: string) => value),
  statSync: mockStatSync,
  readdirSync: mockReaddirSync,
};
jest.unstable_mockModule("node:fs", () => fsMock);
jest.unstable_mockModule("fs", () => fsMock);

jest.unstable_mockModule("child_process", () => ({
  execSync: jest.fn(),
  execFile: jest.fn(),
  spawn: jest.fn(),
}));

jest.unstable_mockModule("util", () => ({
  promisify: jest.fn(),
}));

let createDefaultToolRegistry: any;
let ReadTool: any;
let WriteTool: any;
let EditTool: any;
let BashTool: any;
let GrepTool: any;
let FindTool: any;
let LsTool: any;
let mockFsPromises: jest.Mocked<any>;
const mockExecFileAsync = jest.fn();

function mockFileStat(isDirectory: boolean): void {
  mockStatSync.mockReturnValue({
    isDirectory: () => isDirectory,
    isFile: () => true,
  });
  // The search root is the directory; every entry beneath it is a file.
  jest.mocked(mockFsPromises.stat).mockResolvedValue({
    isDirectory: () => isDirectory,
    isFile: () => true,
  } as any);
}

function mockFileContents(contents: string): void {
  jest.mocked(mockFsPromises.readFile).mockResolvedValue(Buffer.from(contents));
}

function mockOpenFileContents(contents: string): void {
  const content = Buffer.from(contents);
  jest.mocked(mockFsPromises.open).mockResolvedValue({
    read: jest.fn(
      async (
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
      ) => {
        if (position >= content.length) return { bytesRead: 0 };
        const bytesRead = Math.min(length, content.length - position);
        content.copy(buffer, offset, position, position + bytesRead);
        return { bytesRead };
      },
    ),
    close: jest.fn(async () => {}),
  });
}

/** One directory of plain files, as the search walk lists it. */
function mockGlobFiles(paths: string[]): void {
  jest.mocked(mockFsPromises.readdir).mockResolvedValue(
    paths.map((filePath) => ({
      name: filePath.slice(filePath.lastIndexOf("/") + 1),
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
    })) as any,
  );
}

function mockDirectoryEntries(entries: unknown[]): void {
  mockReaddirSync.mockReturnValue(entries);
  jest.mocked(mockFsPromises.readdir).mockResolvedValue(entries as any);
}

beforeAll(async () => {
  mockFsPromises = (await import("fs/promises")) as jest.Mocked<any>;
  await import("child_process");
  const util = await import("util");
  jest.mocked(util.promisify).mockReturnValue(mockExecFileAsync as any);

  ({ resolveToolPath } = await import("../shared.js"));
  ({ executeNodeShell } = await import("../nodeShell.js"));
  const factory = await import("../factory.js");
  createDefaultToolRegistry = factory.createDefaultToolRegistry;

  const readModule = await import("../read.js");
  ReadTool = readModule.ReadTool;

  const writeModule = await import("../write.js");
  WriteTool = writeModule.WriteTool;

  const editModule = await import("../edit.js");
  EditTool = editModule.EditTool;

  const bashModule = await import("../bash.js");
  BashTool = bashModule.BashTool;

  const grepModule = await import("../grep.js");
  GrepTool = grepModule.GrepTool;

  const findModule = await import("../find.js");
  FindTool = findModule.FindTool;

  const lsModule = await import("../ls.js");
  LsTool = lsModule.LsTool;
});

describe("Tool Implementations", () => {
  const originalCwd = process.cwd;

  beforeEach(() => {
    jest.clearAllMocks();
    mockFileStat(false);
    jest.mocked(mockFsPromises.open).mockImplementation(async (filePath) => ({
      stat: async () => ({ isFile: () => true }),
      readFile: () => mockFsPromises.readFile(filePath),
      close: async () => {},
    }));
    process.cwd = jest.fn(() => "/test");
  });

  afterEach(() => {
    process.cwd = originalCwd;
  });

  describe("ReadTool", () => {
    it("reads file contents", async () => {
      const tool = new ReadTool(pathOptions);
      jest.mocked(mockFsPromises.stat).mockResolvedValue({
        isDirectory: () => false,
        isFile: () => true,
      } as any);
      jest
        .mocked(mockFsPromises.readFile)
        .mockResolvedValue(Buffer.from("file content"));

      const result = await tool.execute({ path: "/test/file.txt" });

      expect(result).toBe("file content");
    });

    it("rejects directories", async () => {
      const tool = new ReadTool(pathOptions);
      mockFileStat(true);

      await expect(tool.execute({ path: "/test/dir" })).rejects.toThrow(
        "Path is a directory, not a file",
      );
    });

    it("rejects missing files", async () => {
      const tool = new ReadTool(pathOptions);
      const error = new Error("ENOENT") as NodeJS.ErrnoException;
      error.code = "ENOENT";
      jest.mocked(mockFsPromises.stat).mockRejectedValue(error);

      await expect(tool.execute({ path: "/test/missing.txt" })).rejects.toThrow(
        "File not found",
      );
    });

    it("rejects permission failures", async () => {
      const tool = new ReadTool(pathOptions);
      const error = new Error("EACCES") as NodeJS.ErrnoException;
      error.code = "EACCES";
      jest.mocked(mockFsPromises.stat).mockRejectedValue(error);

      await expect(
        tool.execute({ path: "/test/protected.txt" }),
      ).rejects.toThrow("Permission denied");
    });

    it("returns full content for large files (agent layer handles persistence)", async () => {
      const tool = new ReadTool(pathOptions);
      const content = "x".repeat(60 * 1024);
      jest.mocked(mockFsPromises.stat).mockResolvedValue({
        isDirectory: () => false,
        isFile: () => true,
      } as any);
      jest
        .mocked(mockFsPromises.readFile)
        .mockResolvedValue(Buffer.from(content));

      const result = await tool.execute({ path: "/test/large.txt" });

      expect(result).toEqual(content);
      expect(result.length).toBe(60 * 1024);
    });
  });

  describe("WriteTool", () => {
    it("writes content and creates parent directories", async () => {
      const tool = new WriteTool(pathOptions);
      jest.mocked(mockFsPromises.writeFile).mockResolvedValue(undefined);
      jest.mocked(mockFsPromises.rename).mockResolvedValue(undefined);

      const result = await tool.execute({
        path: "/test/nested/file.txt",
        content: "new content",
      });

      expect(result).toBe("Wrote file: /test/nested/file.txt");
      expect(mockFsPromises.mkdir).toHaveBeenCalledWith("/test/nested", {
        recursive: true,
      });
      expect(mockFsPromises.writeFile).toHaveBeenCalled();
      expect(mockFsPromises.rename).toHaveBeenCalledWith(
        expect.stringContaining("/test/nested/file.txt.tmp-"),
        "/test/nested/file.txt",
      );
    });

    it("reports resolved path and content hashes for a completed replacement", async () => {
      const tool = new WriteTool(pathOptions);
      mockFileStat(false);
      mockOpenFileContents("old content");
      jest.mocked(mockFsPromises.writeFile).mockResolvedValue(undefined);
      jest.mocked(mockFsPromises.rename).mockResolvedValue(undefined);

      const result = await tool.executeWithStatus({
        path: "/test/file.txt",
        content: "new content",
      });

      expect(result.status).toBe("success");
      expect(result.outcome).toMatchObject({
        kind: "file_write",
        classification: "succeeded",
        operation: "replace",
        resolvedPath: "/test/file.txt",
        sideEffect: "completed",
        beforeHash: expect.stringMatching(/^sha256:/),
        afterHash: expect.stringMatching(/^sha256:/),
      });
    });

    it("propagates permission errors", async () => {
      const tool = new WriteTool(pathOptions);
      const error = new Error("EPERM") as NodeJS.ErrnoException;
      error.code = "EPERM";
      jest.mocked(mockFsPromises.writeFile).mockRejectedValue(error);

      await expect(
        tool.execute({ path: "/test/protected.txt", content: "x" }),
      ).rejects.toThrow("Permission denied");
    });

    it("cleans up the temp file when atomic rename fails", async () => {
      const tool = new WriteTool(pathOptions);
      const error = new Error("rename failed");
      jest.mocked(mockFsPromises.writeFile).mockResolvedValue(undefined);
      jest.mocked(mockFsPromises.rename).mockRejectedValue(error);
      jest.mocked(mockFsPromises.rm).mockResolvedValue(undefined);

      await expect(
        tool.execute({
          path: "/test/nested/file.txt",
          content: "new content",
        }),
      ).rejects.toThrow("Failed to write file");

      expect(mockFsPromises.rm).toHaveBeenCalled();
    });
  });

  describe("EditTool", () => {
    it("replaces a single exact match", async () => {
      const tool = new EditTool(pathOptions);
      mockFileStat(false);
      mockFileContents("hello world");
      jest.mocked(mockFsPromises.writeFile).mockResolvedValue(undefined);
      jest.mocked(mockFsPromises.rename).mockResolvedValue(undefined);

      const result = await tool.execute({
        path: "/test/file.txt",
        old_string: "world",
        new_string: "agent",
      });

      expect(result).toBe("Edited file: /test/file.txt (1 replacement)");
    });

    it("reports before and after hashes for a completed edit", async () => {
      const tool = new EditTool(pathOptions);
      mockFileStat(false);
      mockFileContents("hello world");
      jest.mocked(mockFsPromises.writeFile).mockResolvedValue(undefined);
      jest.mocked(mockFsPromises.rename).mockResolvedValue(undefined);

      const result = await tool.executeWithStatus({
        path: "/test/file.txt",
        old_string: "world",
        new_string: "agent",
      });

      expect(result.outcome).toMatchObject({
        kind: "file_edit",
        classification: "succeeded",
        operation: "replace",
        resolvedPath: "/test/file.txt",
        sideEffect: "completed",
        beforeHash: expect.stringMatching(/^sha256:/),
        afterHash: expect.stringMatching(/^sha256:/),
      });
    });

    it("fails when the match is missing", async () => {
      const tool = new EditTool(pathOptions);
      mockFileStat(false);
      mockFileContents("hello world");

      await expect(
        tool.execute({
          path: "/test/file.txt",
          old_string: "missing",
          new_string: "agent",
        }),
      ).rejects.toThrow("String not found in file");
    });

    it("fails when multiple matches are ambiguous", async () => {
      const tool = new EditTool(pathOptions);
      mockFileStat(false);
      mockFileContents("foo foo");

      await expect(
        tool.execute({
          path: "/test/file.txt",
          old_string: "foo",
          new_string: "bar",
        }),
      ).rejects.toThrow("Multiple matches found for edit");
    });

    it("replaces all matches when replace_all is true", async () => {
      const tool = new EditTool(pathOptions);
      mockFileStat(false);
      mockFileContents("foo foo");
      jest.mocked(mockFsPromises.writeFile).mockResolvedValue(undefined);
      jest.mocked(mockFsPromises.rename).mockResolvedValue(undefined);

      const result = await tool.execute({
        path: "/test/file.txt",
        old_string: "foo",
        new_string: "bar",
        replace_all: true,
      });

      expect(result).toBe("Edited file: /test/file.txt (2 replacements)");
    });
  });

  describe("BashTool", () => {
    it("returns structured JSON output for success", async () => {
      const tool = new BashTool({ ...pathOptions, ...localOptions });
      mockExecFileAsync.mockResolvedValue({
        stdout: "hello world\n",
        stderr: "",
      });

      const result = await tool.execute({ command: "echo hello world" });
      const parsed = JSON.parse(result);

      expect(parsed.stdout).toBe("hello world\n");
      expect(parsed.stderr).toBe("");
      expect(parsed.exit_code).toBe(0);
    });

    it("returns structured JSON output for non-zero exit", async () => {
      const tool = new BashTool({ ...pathOptions, ...localOptions });
      const error: any = new Error("failed");
      error.code = 1;
      error.stdout = "partial";
      error.stderr = "problem";
      mockExecFileAsync.mockRejectedValue(error);

      const result = await tool.execute({ command: "false" });
      const parsed = JSON.parse(result);

      expect(parsed.exit_code).toBe(1);
      expect(parsed.stdout).toBe("partial");
      expect(parsed.stderr).toBe("problem");
    });

    it("keeps legacy success status while classifying a nonzero command exit", async () => {
      const tool = new BashTool({ ...pathOptions, ...localOptions });
      const error: any = new Error("failed");
      error.code = 7;
      error.stderr = "problem";
      mockExecFileAsync.mockRejectedValue(error);

      const result = await tool.executeWithStatus({ command: "exit 7" });

      expect(result.status).toBe("success");
      expect(result.outcome).toMatchObject({
        kind: "command",
        classification: "nonzero_exit",
        exitCode: 7,
        cwd: "/test",
        environmentKeys: [],
        outputDiscarded: false,
        sideEffect: "unknown",
      });
    });

    it("handles timeouts", async () => {
      const tool = new BashTool({ ...pathOptions, ...localOptions });
      const error: any = new Error("timed out");
      error.killed = true;
      mockExecFileAsync.mockRejectedValue(error);

      const result = await tool.execute({
        command: "sleep 10",
        timeout: 1,
      });
      const parsed = JSON.parse(result);

      expect(parsed.exit_code).toBe(-1);
      expect(parsed.stderr).toContain("timed out");
    });

    it("supports cwd and env overrides", async () => {
      const tool = new BashTool({ ...pathOptions, ...localOptions });
      mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });

      await tool.execute({
        command: "pwd",
        cwd: "/custom",
        env: { TEST_VAR: "value" },
      });

      expect(mockExecFileAsync).toHaveBeenCalledWith(
        "/bin/sh",
        ["-c", "pwd"],
        expect.objectContaining({
          cwd: "/custom",
          env: expect.objectContaining({
            TEST_VAR: "value",
          }),
        }),
      );
    });

    it("treats a null env override as empty after the command completes", async () => {
      const tool = new BashTool({ ...pathOptions, ...localOptions });
      mockExecFileAsync.mockResolvedValue({ stdout: "done", stderr: "" });

      const result = await tool.executeWithStatus({
        command: "echo done",
        env: null,
      });

      expect(result.status).toBe("success");
      expect(result.outcome).toMatchObject({
        classification: "succeeded",
        environmentKeys: [],
      });
      expect(JSON.parse(result.content).stdout).toBe("done");
    });

    it("classifies maxBuffer termination as an output limit", async () => {
      const tool = new BashTool({ ...pathOptions, ...localOptions });
      const error: any = new Error("stdout maxBuffer length exceeded");
      error.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      error.killed = true;
      error.stdout = "partial";
      mockExecFileAsync.mockRejectedValue(error);

      const result = await tool.executeWithStatus({ command: "yes" });

      expect(result.outcome).toMatchObject({
        classification: "output_limit",
        outputDiscarded: true,
      });
    });

    it("returns full output for large results (agent layer handles persistence)", async () => {
      const tool = new BashTool({ ...pathOptions, ...localOptions });
      const largeOutput = "x".repeat(60 * 1024);
      mockExecFileAsync.mockResolvedValue({
        stdout: largeOutput,
        stderr: "",
      });

      const result = await tool.execute({ command: "generate" });
      const parsed = JSON.parse(result);

      expect(parsed.stdout).toEqual(largeOutput);
      expect(parsed.stdout.length).toBe(60 * 1024);
    });

    it("leaves global installs to policy and runs what it is given", async () => {
      const tool = new BashTool({ ...pathOptions, ...localOptions });
      mockExecFileAsync.mockResolvedValue({
        stdout: "",
        stderr: "",
      });

      await tool.execute({ command: "npm install -g eslint" });

      expect(mockExecFileAsync).toHaveBeenCalled();
    });
  });

  describe("GrepTool", () => {
    it("finds literal matches in files", async () => {
      const tool = new GrepTool(pathOptions);
      mockFileStat(false);
      mockFileContents("line 1\nquery line\nline 3");

      const result = await tool.execute({
        path: "/test/file.txt",
        pattern: "query",
      });

      expect(result).toContain("/test/file.txt:2:query line");
    });

    it("finds regex matches recursively", async () => {
      const tool = new GrepTool(pathOptions);
      mockFileStat(true);
      mockGlobFiles(["/test/dir/a.txt", "/test/dir/b.txt"]);
      mockFileContents("match 123");

      const result = await tool.execute({
        path: "/test/dir",
        pattern: "match\\s\\d+",
        regex: true,
      });

      expect(result).toContain("/test/dir/a.txt:1:match 123");
      expect(result).toContain("/test/dir/b.txt:1:match 123");
    });

    it("reads recursive matches sequentially to bound open files", async () => {
      const tool = new GrepTool(pathOptions);
      mockFileStat(true);
      mockGlobFiles(["/test/dir/a.txt", "/test/dir/b.txt"]);

      let resolveFirstRead: (() => void) | undefined;
      let signalFirstReadStarted: (() => void) | undefined;
      const firstReadStarted = new Promise<void>((resolve) => {
        signalFirstReadStarted = resolve;
      });
      jest.mocked(mockFsPromises.readFile).mockImplementation((filePath) => {
        if (filePath === "/test/dir/a.txt") {
          signalFirstReadStarted?.();
          return new Promise<Buffer>((resolve) => {
            resolveFirstRead = () => resolve(Buffer.from("first match"));
          });
        }
        return Promise.resolve(Buffer.from("second match"));
      });

      const execution = tool.execute({
        path: "/test/dir",
        pattern: "match",
      });
      await firstReadStarted;

      expect(mockFsPromises.readFile).toHaveBeenCalledTimes(1);
      resolveFirstRead?.();
      await expect(execution).resolves.toContain("/test/dir/b.txt");
      expect(mockFsPromises.readFile).toHaveBeenCalledTimes(2);
    });

    it("returns a no matches message", async () => {
      const tool = new GrepTool(pathOptions);
      mockFileStat(false);
      mockFileContents("nothing useful");

      const result = await tool.execute({
        path: "/test/file.txt",
        pattern: "missing",
      });

      expect(result).toBe("No matches found for pattern: missing");
    });
  });

  describe("FindTool", () => {
    it("finds matching files under a directory", async () => {
      const tool = new FindTool(pathOptions);
      mockFileStat(true);
      mockGlobFiles(["/test/src/a.ts", "/test/src/b.ts"]);

      const result = await tool.execute({
        path: "/test/src",
        pattern: "*.ts",
      });

      expect(result).toBe("/test/src/a.ts\n/test/src/b.ts");
    });

    it("returns a no matches message", async () => {
      const tool = new FindTool(pathOptions);
      mockFileStat(true);
      mockGlobFiles([]);

      const result = await tool.execute({
        path: "/test/src",
        pattern: "*.md",
      });

      expect(result).toBe("No files found matching pattern: *.md");
    });
  });

  describe("LsTool", () => {
    it("lists directory contents with type information", async () => {
      const tool = new LsTool(pathOptions);
      mockFileStat(true);
      mockDirectoryEntries([
        {
          name: "b.txt",
          isDirectory: () => false,
          isFile: () => true,
          isSymbolicLink: () => false,
        },
        {
          name: "a-dir",
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => false,
        },
      ]);

      const result = await tool.execute({ path: "/test" });

      expect(result).toContain("directory: a-dir/");
      expect(result).toContain("file: b.txt");
      expect(mockReaddirSync).toHaveBeenCalledWith("/test", {
        withFileTypes: true,
      });
    });

    it("returns a helpful message for empty directories", async () => {
      const tool = new LsTool(pathOptions);
      mockFileStat(true);
      mockDirectoryEntries([]);

      const result = await tool.execute({ path: "/test/empty" });

      expect(result).toBe("Directory is empty");
    });

    it("rejects non-directory paths", async () => {
      const tool = new LsTool(pathOptions);
      jest.mocked(mockFsPromises.stat).mockResolvedValue({
        isDirectory: () => false,
        isFile: () => true,
      } as any);

      await expect(tool.execute({ path: "/test/file.txt" })).rejects.toThrow(
        "Path is not a directory",
      );
    });
  });

  describe("createDefaultToolRegistry", () => {
    it("registers the built-ins including the skill tool", () => {
      const registry = createDefaultToolRegistry(localOptions);

      expect(registry.getToolNames()).toEqual([
        "read",
        "write",
        "edit",
        "bash",
        "grep",
        "find",
        "ls",
        "web_fetch",
        "read_session",
        "task",
        "ask_operator",
        "task_create",
        "task_list",
        "task_update",
        "skill",
      ]);
    });

    it("enables the default built-ins including skill", () => {
      const registry = createDefaultToolRegistry(localOptions);

      expect(
        registry.getEnabledSchemas().map((tool: any) => tool.function.name),
      ).toEqual([
        "read",
        "write",
        "edit",
        "bash",
        "web_fetch",
        "read_session",
        "task",
        "ask_operator",
        "task_create",
        "task_list",
        "task_update",
        "skill",
      ]);
    });

    it("executes enabled built-ins", async () => {
      jest.mocked(mockFsPromises.stat).mockResolvedValue({
        isDirectory: () => false,
        isFile: () => true,
      } as any);
      jest
        .mocked(mockFsPromises.readFile)
        .mockResolvedValue(Buffer.from("hello"));

      const registry = createDefaultToolRegistry(localOptions);
      const result = await registry.execute("read", { path: "/test/file.txt" });

      expect(result).toBe("hello");
    });
  });
});
