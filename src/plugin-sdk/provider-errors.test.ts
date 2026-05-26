import { describe, expect, it } from "vitest";
import {
  classifyProviderErrorFromMap,
  defineProviderErrorMap,
  normalizeProviderErrorCodeSignal,
} from "./provider-errors.js";

describe("provider error map helpers", () => {
  it("normalizes provider error codes", () => {
    expect(normalizeProviderErrorCodeSignal(" provider-quota-exhausted ")).toBe(
      "PROVIDER_QUOTA_EXHAUSTED",
    );
    expect(normalizeProviderErrorCodeSignal("rate.limit/reached")).toBe("RATE_LIMIT_REACHED");
    expect(normalizeProviderErrorCodeSignal(" ")).toBeUndefined();
  });

  it("maps direct provider codes to structured descriptors", () => {
    const classifyProviderError = defineProviderErrorMap([
      {
        codes: ["PROVIDER_QUOTA_EXHAUSTED"],
        reason: "billing",
        userMessage: "Your provider quota has been exhausted.",
        action: {
          kind: "usage",
          label: "Review usage",
          url: "https://provider.example.com/usage",
        },
      },
    ]);

    expect(
      classifyProviderError({
        provider: "demo-provider",
        errorMessage: "Forbidden",
        status: 403,
        code: "PROVIDER_QUOTA_EXHAUSTED",
      }),
    ).toEqual({
      reason: "billing",
      status: 403,
      code: "PROVIDER_QUOTA_EXHAUSTED",
      userMessage: "Your provider quota has been exhausted.",
      action: {
        kind: "usage",
        label: "Review usage",
        url: "https://provider.example.com/usage",
      },
    });
  });

  it("detects provider codes embedded in JSON error text without substring matches", () => {
    const entries = [
      {
        codes: ["PROVIDER_QUOTA_EXHAUSTED"],
        reason: "billing",
      },
    ] as const;

    expect(
      classifyProviderErrorFromMap(
        {
          errorMessage:
            '{"error":{"code":"PROVIDER_QUOTA_EXHAUSTED","message":"Usage cap reached"}}',
        },
        entries,
      )?.reason,
    ).toBe("billing");
    expect(
      classifyProviderErrorFromMap(
        {
          errorMessage:
            '{"error":{"code":"PROVIDER_QUOTA_EXHAUSTED_EXTRA","message":"Different code"}}',
        },
        entries,
      ),
    ).toBeUndefined();
    expect(
      classifyProviderErrorFromMap(
        {
          errorMessage: "This is not a PROVIDER_QUOTA_EXHAUSTED problem.",
        },
        entries,
      ),
    ).toBeUndefined();
    expect(
      classifyProviderErrorFromMap(
        {
          errorMessage:
            '{"error":{"code":"PROVIDER_QUOTA_EXHAUSTED","message":"Usage cap reached"}}',
          code: "ERR_BAD_REQUEST",
        },
        entries,
      ),
    ).toEqual({
      reason: "billing",
      code: "PROVIDER_QUOTA_EXHAUSTED",
    });
  });

  it("treats direct code and type mismatches as authoritative", () => {
    const classifyProviderError = defineProviderErrorMap([
      {
        codes: ["PROVIDER_QUOTA_EXHAUSTED"],
        reason: "billing",
      },
    ]);

    expect(
      classifyProviderError({
        errorMessage: "This is not a PROVIDER_QUOTA_EXHAUSTED problem.",
        code: "INSUFFICIENT_SCOPE",
      }),
    ).toBeUndefined();
    expect(
      classifyProviderError({
        errorMessage: "This is not a PROVIDER_QUOTA_EXHAUSTED problem.",
        errorType: "INSUFFICIENT_SCOPE",
      }),
    ).toBeUndefined();
  });

  it("supports status, message, and computed recovery values", () => {
    const classifyProviderError = defineProviderErrorMap([
      {
        status: 429,
        messagePatterns: [/try again/i],
        reason: "rate_limit",
        retryAfterMs: ({ status }) => (status === 429 ? 30_000 : undefined),
      },
    ]);

    expect(
      classifyProviderError({
        errorMessage: "Please try again later.",
        status: 429,
      }),
    ).toEqual({
      reason: "rate_limit",
      status: 429,
      retryAfterMs: 30_000,
    });
    expect(
      classifyProviderError({
        errorMessage: "Please try again later.",
        status: 503,
      }),
    ).toBeUndefined();
  });
});
