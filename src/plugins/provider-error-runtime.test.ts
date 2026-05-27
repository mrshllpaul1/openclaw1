import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { classifyProviderErrorWithPlugin } from "./provider-error-runtime.js";
import { createEmptyPluginRegistry } from "./registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "./runtime.js";

function resetRuntimePlugins() {
  resetPluginRuntimeStateForTest();
}

const CUSTOM_PROVIDER_WITH_FOREIGN_API_OWNER = {
  models: {
    providers: {
      modelstudio: {
        api: "openai-completions",
        baseUrl: "https://example.invalid/v1",
        models: [],
      },
    },
  },
} as unknown as OpenClawConfig;

describe("provider-error-runtime", () => {
  beforeEach(() => {
    resetRuntimePlugins();
  });

  afterEach(() => {
    resetRuntimePlugins();
  });

  it("lazily resolves provider hooks without importing provider-runtime first", () => {
    const registry = createEmptyPluginRegistry();
    registry.providers.push({
      pluginId: "demo-provider",
      pluginName: "Demo Provider",
      source: "provider-error-runtime-test",
      provider: {
        id: "demo-provider",
        label: "Demo Provider",
        auth: [],
        classifyProviderError: ({ code }) =>
          code === "PROVIDER_QUOTA_EXHAUSTED" ? { reason: "billing", code } : undefined,
      },
    });
    setActivePluginRegistry(registry, "provider-error-runtime-test");

    expect(
      classifyProviderErrorWithPlugin({
        provider: "demo-provider",
        context: {
          provider: "demo-provider",
          errorMessage: "Forbidden",
          status: 403,
          code: "PROVIDER_QUOTA_EXHAUSTED",
        },
      }),
    ).toEqual({
      reason: "billing",
      code: "PROVIDER_QUOTA_EXHAUSTED",
    });
  });

  it("uses the declared api owner instead of an alias-matched provider hook", () => {
    const registry = createEmptyPluginRegistry();
    registry.providers.push(
      {
        pluginId: "qwen",
        pluginName: "Qwen",
        source: "provider-error-runtime-test",
        provider: {
          id: "qwen",
          label: "Qwen",
          aliases: ["modelstudio"],
          auth: [],
          classifyProviderError: () => ({ reason: "billing", code: "WRONG_ALIAS" }),
        },
      },
      {
        pluginId: "openai-completions",
        pluginName: "OpenAI-compatible",
        source: "provider-error-runtime-test",
        provider: {
          id: "openai-completions",
          label: "OpenAI-compatible",
          auth: [],
          classifyProviderError: ({ code }) => ({ reason: "auth", code }),
        },
      },
    );
    setActivePluginRegistry(registry, "provider-error-runtime-test");

    expect(
      classifyProviderErrorWithPlugin({
        provider: "modelstudio",
        config: CUSTOM_PROVIDER_WITH_FOREIGN_API_OWNER,
        context: {
          provider: "modelstudio",
          errorMessage: "Unauthorized",
          status: 401,
          code: "OWNER_AUTH",
        },
      }),
    ).toEqual({
      reason: "auth",
      code: "OWNER_AUTH",
    });
  });

  it("does not fall back to alias hooks for custom providers with a foreign api owner", () => {
    const registry = createEmptyPluginRegistry();
    registry.providers.push({
      pluginId: "qwen",
      pluginName: "Qwen",
      source: "provider-error-runtime-test",
      provider: {
        id: "qwen",
        label: "Qwen",
        aliases: ["modelstudio"],
        auth: [],
        classifyProviderError: () => ({ reason: "billing", code: "WRONG_ALIAS" }),
      },
    });
    setActivePluginRegistry(registry, "provider-error-runtime-test");

    expect(
      classifyProviderErrorWithPlugin({
        provider: "modelstudio",
        config: CUSTOM_PROVIDER_WITH_FOREIGN_API_OWNER,
        context: {
          provider: "modelstudio",
          errorMessage: "Unauthorized",
          status: 401,
          code: "OWNER_AUTH",
        },
      }),
    ).toBeUndefined();
  });
});
