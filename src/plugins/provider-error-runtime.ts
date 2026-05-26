import { normalizeProviderId } from "../agents/provider-id.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveNodeRequireFromMeta } from "../logging/node-require.js";
import { normalizeLowercaseStringOrEmpty } from "../shared/string-coerce.js";
import { resolveProviderConfigApiOwnerHint } from "./provider-config-owner.js";
import { getPluginRegistryState } from "./runtime-state.js";
import type {
  ProviderErrorClassification,
  ProviderFailoverErrorContext,
  ProviderPlugin,
} from "./types.js";

type ProviderErrorPluginResolver = (params: {
  provider?: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}) => ProviderPlugin[];

let providerErrorPluginResolver: ProviderErrorPluginResolver | undefined;
let providerErrorPluginResolverLoadAttempted = false;
const requireProviderHookRuntime = resolveNodeRequireFromMeta(import.meta.url);

type ProviderHookRuntimeModule = {
  resolveProviderHookPlugin: (params: {
    provider: string;
    config?: OpenClawConfig;
    workspaceDir?: string;
    env?: NodeJS.ProcessEnv;
  }) => ProviderPlugin | undefined;
  resolveProviderPluginsForHooks: (params: {
    config?: OpenClawConfig;
    workspaceDir?: string;
    env?: NodeJS.ProcessEnv;
  }) => ProviderPlugin[];
};

export function setProviderErrorPluginResolverForRuntime(
  resolver: ProviderErrorPluginResolver,
): void {
  providerErrorPluginResolver = resolver;
}

function resolveProviderErrorPluginResolver(): ProviderErrorPluginResolver | undefined {
  if (providerErrorPluginResolver || providerErrorPluginResolverLoadAttempted) {
    return providerErrorPluginResolver;
  }
  providerErrorPluginResolverLoadAttempted = true;
  if (!requireProviderHookRuntime) {
    providerErrorPluginResolver = undefined;
    return providerErrorPluginResolver;
  }
  try {
    const hookRuntime = requireProviderHookRuntime(
      "./provider-hook-runtime.js",
    ) as unknown as ProviderHookRuntimeModule;
    providerErrorPluginResolver = (params) =>
      params.provider
        ? [hookRuntime.resolveProviderHookPlugin({ ...params, provider: params.provider })].filter(
            (plugin): plugin is ProviderPlugin => Boolean(plugin),
          )
        : hookRuntime.resolveProviderPluginsForHooks(params);
  } catch {
    providerErrorPluginResolver = undefined;
  }
  return providerErrorPluginResolver;
}

function matchesProviderId(provider: ProviderPlugin, providerId: string): boolean {
  const normalized = normalizeProviderId(providerId);
  if (!normalized) {
    return false;
  }
  if (normalizeProviderId(provider.id) === normalized) {
    return true;
  }
  return [...(provider.aliases ?? []), ...(provider.hookAliases ?? [])].some(
    (alias) => normalizeProviderId(alias) === normalized,
  );
}

function matchesProviderLiteralId(provider: ProviderPlugin, providerId: string): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(providerId);
  return !!normalized && normalizeLowercaseStringOrEmpty(provider.id) === normalized;
}

function matchesProviderErrorPlugin(params: {
  provider: ProviderPlugin;
  providerId: string;
  apiOwnerHint?: string;
}): boolean {
  if (params.apiOwnerHint) {
    return (
      matchesProviderLiteralId(params.provider, params.providerId) ||
      matchesProviderId(params.provider, params.apiOwnerHint)
    );
  }
  return matchesProviderId(params.provider, params.providerId);
}

function resolveLoadedProviderErrorPlugins(params: {
  provider?: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
}): ProviderPlugin[] {
  const state = getPluginRegistryState();
  if (!state?.activeRegistry) {
    return [];
  }
  if (params.workspaceDir !== undefined && state.workspaceDir !== params.workspaceDir) {
    return [];
  }
  const providers = state.activeRegistry.providers.map((entry) =>
    Object.assign({}, entry.provider, { pluginId: entry.pluginId }),
  );
  if (!params.provider) {
    return providers;
  }
  const apiOwnerHint = resolveProviderConfigApiOwnerHint({
    provider: params.provider,
    config: params.config,
  });
  return providers.filter((provider) =>
    matchesProviderErrorPlugin({
      provider,
      providerId: params.provider!,
      apiOwnerHint,
    }),
  );
}

function resolveProviderErrorPlugins(params: {
  provider?: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context?: ProviderFailoverErrorContext;
}): ProviderPlugin[] {
  const loadedPlugins = resolveLoadedProviderErrorPlugins(params);
  if (loadedPlugins.length > 0) {
    return loadedPlugins;
  }
  const hasPluginResolutionContext =
    params.config !== undefined || params.workspaceDir !== undefined || params.env !== undefined;
  if (!hasPluginResolutionContext) {
    return [];
  }
  return resolveProviderErrorPluginResolver()?.(params) ?? [];
}

function normalizeProviderErrorClassification(
  classification: ProviderErrorClassification | null | undefined,
): ProviderErrorClassification | undefined {
  if (!classification) {
    return undefined;
  }
  if (typeof classification === "string") {
    return classification;
  }
  return classification.reason ? classification : undefined;
}

function getProviderErrorDescriptorReason(classification: ProviderErrorClassification | undefined) {
  if (!classification) {
    return undefined;
  }
  return typeof classification === "string" ? classification : classification.reason;
}

export function matchesProviderContextOverflowWithPlugin(params: {
  provider?: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderFailoverErrorContext;
}): boolean {
  for (const plugin of resolveProviderErrorPlugins(params)) {
    if (plugin.matchesContextOverflowError?.(params.context)) {
      return true;
    }
  }
  return false;
}

export function classifyProviderErrorWithPlugin(params: {
  provider?: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderFailoverErrorContext;
}): ProviderErrorClassification | undefined {
  for (const plugin of resolveProviderErrorPlugins(params)) {
    const classification = normalizeProviderErrorClassification(
      plugin.classifyProviderError?.(params.context),
    );
    if (classification) {
      return classification;
    }
    const reason = plugin.classifyFailoverReason?.(params.context);
    if (reason) {
      return reason;
    }
  }
  return undefined;
}

export function classifyProviderFailoverReasonWithPlugin(params: {
  provider?: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  context: ProviderFailoverErrorContext;
}) {
  return getProviderErrorDescriptorReason(classifyProviderErrorWithPlugin(params));
}
