import { jest } from "@jest/globals";
import * as fs from "fs";
import { createProvider, resolveProvider } from "@propio-ai/providers";
import * as path from "path";
import * as os from "os";
import {
  resolveAgentProviderConfig,
  getConfigPath,
  loadProvidersConfig,
  loadProvidersConfigAsync,
} from "../providersConfig.js";

describe("Providers Config", () => {
  describe("getConfigPath()", () => {
    it("should return path to ~/.propio/providers.json", () => {
      const configPath = getConfigPath();
      expect(configPath).toContain(".propio");
      expect(configPath).toContain("providers.json");
    });

    it("should return an absolute path", () => {
      const configPath = getConfigPath();
      expect(path.isAbsolute(configPath)).toBe(true);
    });

    it("should use user home directory", () => {
      const configPath = getConfigPath();
      const homeDir = os.homedir();
      expect(configPath).toContain(homeDir);
    });

    it("should construct path with correct separators", () => {
      const configPath = getConfigPath();
      const expectedPath = path.join(os.homedir(), ".propio", "providers.json");
      expect(configPath).toBe(expectedPath);
    });
  });

  describe("missing-config guidance", () => {
    const missingPath = path.join(
      os.tmpdir(),
      "propio-missing-config",
      "providers.json",
    );

    it("should point users at ~/.propio/providers.json when file is missing", () => {
      expect(() => loadProvidersConfig(missingPath)).toThrow(
        /Please create ~\/\.propio\/providers\.json/,
      );
    });

    it("should use the same guidance for the async loader", async () => {
      await expect(loadProvidersConfigAsync(missingPath)).rejects.toThrow(
        /See README for configuration examples/,
      );
    });
  });
});

// Exercise the same loader -> selection -> sandbox resolver -> factory path as Agent.
describe("Cloudflare gateway configuration wiring", () => {
  let directory: string;
  const model = "cf/deepseek-ai/deepseek-v4.1-flash-1017";

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "propio-gateway-"));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function writeConfig(gatewayId: unknown): string {
    const file = path.join(directory, "providers.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        default: "gateway",
        providers: [
          {
            name: "gateway",
            type: "cloudflare",
            apiKey: "fixture-token",
            accountId: "fixture-account",
            gatewayId,
            defaultModel: model,
            models: [
              { name: "DeepSeek", key: model, contextWindowTokens: 1048576 },
            ],
          },
        ],
      }),
    );
    return file;
  }

  it.each([false, true])(
    "preserves gateway routing through the async=%s loader and public factory",
    async (asyncLoader) => {
      const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response("data: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        }),
      );
      const file = writeConfig("prepaid_gateway-1");
      const loaded = asyncLoader
        ? await loadProvidersConfigAsync(file)
        : loadProvidersConfig(file);
      const config = resolveAgentProviderConfig(resolveProvider(loaded), {
        IS_SANDBOX: "true",
      });
      const provider = createProvider(config);
      for await (const _event of provider.streamChat({
        model,
        messages: [{ role: "user", content: "fixture" }],
      })) {
        /* consume fixture stream */
      }
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = fetch.mock.calls[0];
      expect(url).toBe(
        "https://api.cloudflare.com/client/v4/accounts/fixture-account/ai/v1/chat/completions",
      );
      const headers = new Headers(init?.headers);
      expect(headers.get("cf-aig-gateway-id")).toBe("prepaid_gateway-1");
      expect(headers.get("Authorization")).toBe("Bearer fixture-token");
      expect(JSON.parse(String(init?.body)).model).toBe(`@${model}`);
    },
  );

  it.each(["", "bad/gateway", "a".repeat(65), 123])(
    "rejects invalid gateway %s before network I/O",
    async (gatewayId) => {
      const fetch = jest
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("unexpected I/O"));
      const file = writeConfig(gatewayId);
      expect(() => loadProvidersConfig(file)).toThrow(/gatewayId/);
      await expect(loadProvidersConfigAsync(file)).rejects.toThrow(/gatewayId/);
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});

// Use real files and both public agent loaders: even an unused legacy entry
// must fail validation before selection can construct a provider.
describe("legacy Bedrock configuration migration", () => {
  it.each(["legacy", "supported"])(
    "rejects legacy entries when the default is %s without network I/O",
    async (defaultProvider) => {
      const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), "propio-legacy-"),
      );
      const file = path.join(directory, "providers.json");
      const fetch = jest
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("unexpected network I/O"));
      try {
        fs.writeFileSync(
          file,
          JSON.stringify({
            default: defaultProvider,
            providers: [
              {
                name: "supported",
                type: "anthropic",
                apiKey: "fixture",
                defaultModel: "claude-sonnet-4-5",
                models: [
                  {
                    name: "Claude",
                    key: "claude-sonnet-4-5",
                    contextWindowTokens: 200000,
                  },
                ],
              },
              {
                name: "legacy",
                type: "bedrock",
                region: "us-west-2",
                defaultModel: "historical-model",
                models: [
                  {
                    name: "Historical",
                    key: "historical-model",
                    contextWindowTokens: 128000,
                  },
                ],
              },
            ],
          }),
        );
        const migration =
          /Bedrock provider support has been removed.*Remove.*supported provider/;
        expect(() => loadProvidersConfig(file)).toThrow(migration);
        await expect(loadProvidersConfigAsync(file)).rejects.toThrow(migration);
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        fetch.mockRestore();
        fs.rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
