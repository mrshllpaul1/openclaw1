import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testing as providerRuntimeTesting } from "../../plugins/provider-runtime.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import type { ProviderPlugin } from "../../plugins/types.js";
import { resolveFailoverReasonFromError } from "../failover-error.js";
import { classifyFailoverSignal, classifyProviderRuntimeFailureKind } from "./errors.js";

function installProviderPlugin(provider: ProviderPlugin) {
  const registry = createEmptyPluginRegistry();
  registry.providers.push({
    pluginId: provider.id,
    pluginName: provider.label,
    provider,
    source: "integration-test",
  });
  setActivePluginRegistry(registry, `provider-error:${provider.id}`);
}

function resetRuntimePlugins() {
  resetPluginRuntimeStateForTest();
  providerRuntimeTesting.clearProviderRuntimePluginCacheForTest();
}

describe("classifyFailoverSignal provider runtime integration", () => {
  beforeEach(() => {
    resetRuntimePlugins();
  });

  afterEach(() => {
    resetRuntimePlugins();
  });

  it("uses provider plugin descriptors without bypassing status precedence", () => {
    installProviderPlugin({
      id: "demo-provider",
      label: "Demo Provider",
      auth: [],
      classifyProviderError: ({ code }) => {
        if (code === "PROVIDER_QUOTA_EXHAUSTED") {
          return {
            reason: "billing",
            code,
            userMessage: "Your provider quota has been exhausted.",
            action: {
              kind: "usage",
              label: "Review usage",
              url: "https://provider.example.com/usage",
            },
          };
        }
        return code === "TEMPORARY_LIMIT" ? { reason: "rate_limit", code } : undefined;
      },
      classifyFailoverReason: ({ errorMessage }) =>
        /\bdeprecated temperature\b/i.test(errorMessage) ? "format" : undefined,
    });

    expect(
      classifyFailoverSignal({
        provider: "demo-provider",
        status: 403,
        code: "PROVIDER_QUOTA_EXHAUSTED",
        message: "Forbidden",
      }),
    ).toEqual({ kind: "reason", reason: "billing" });
    expect(
      classifyFailoverSignal({
        provider: "demo-provider",
        status: 429,
        code: "PROVIDER_QUOTA_EXHAUSTED",
        message: "Forbidden",
      }),
    ).toEqual({ kind: "reason", reason: "rate_limit" });
    expect(
      classifyFailoverSignal({
        provider: "demo-provider",
        status: 403,
        code: "TEMPORARY_LIMIT",
        message: "Forbidden",
      }),
    ).toEqual({ kind: "reason", reason: "rate_limit" });
    expect(
      classifyFailoverSignal({
        provider: "demo-provider",
        status: 403,
        code: "TEMPORARY_LIMIT",
        message: "account has been deactivated",
      }),
    ).toEqual({ kind: "reason", reason: "auth_permanent" });
    expect(
      classifyFailoverSignal({
        provider: "openai",
        status: 403,
        code: "PROVIDER_QUOTA_EXHAUSTED",
        message: "Forbidden",
      }),
    ).toEqual({ kind: "reason", reason: "auth" });
    expect(
      classifyFailoverSignal({
        provider: "demo-provider",
        status: 402,
        code: "TEMPORARY_LIMIT",
        message: "Payment Required",
      }),
    ).toEqual({ kind: "reason", reason: "rate_limit" });
    expect(
      classifyProviderRuntimeFailureKind({
        provider: "demo-provider",
        message: "ValidationException: deprecated temperature",
      }),
    ).toBe("schema");
  });

  it("uses nested provider error types from structured wrapper payloads", () => {
    installProviderPlugin({
      id: "demo-provider",
      label: "Demo Provider",
      auth: [],
      classifyProviderError: ({ errorType }) =>
        errorType === "PROVIDER_QUOTA_EXHAUSTED"
          ? {
              reason: "billing",
              code: errorType,
              userMessage: "Your provider quota has been exhausted.",
            }
          : undefined,
    });

    expect(
      resolveFailoverReasonFromError({
        provider: "demo-provider",
        status: 403,
        type: "error",
        error: {
          type: "PROVIDER_QUOTA_EXHAUSTED",
          message: "Forbidden",
        },
      }),
    ).toBe("billing");
  });
});
