import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyProviderErrorWithPlugin } from "./provider-error-runtime.js";
import { createEmptyPluginRegistry } from "./registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "./runtime.js";

function resetRuntimePlugins() {
  resetPluginRuntimeStateForTest();
}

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
          code === "ACCOUNT_SPEND_LIMIT" ? { reason: "billing", code } : undefined,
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
          code: "ACCOUNT_SPEND_LIMIT",
        },
      }),
    ).toEqual({
      reason: "billing",
      code: "ACCOUNT_SPEND_LIMIT",
    });
  });
});
