export interface FeatureFlagConfig {
  loyaltyTierBonus: boolean;
}

export interface FeatureFlagContext {
  previewHeader?: string | string[];
}

/**
 * Parses runtime feature flags from environment variables.
 * Defaults every flag to false so dark deployments start with 0% exposure.
 */
export function parseFeatureFlags(env: NodeJS.ProcessEnv = process.env): FeatureFlagConfig {
  const raw = (env.FEATURE_LOYALTY_BONUS ?? '').trim().toLowerCase();
  return {
    loyaltyTierBonus: raw === 'true' || raw === '1',
  };
}

/**
 * Evaluates a feature flag with optional per-request QA/PM preview override
 * via the `X-Feature-Preview` HTTP header.
 */
export function isFeatureEnabled(
  flag: keyof FeatureFlagConfig,
  config: FeatureFlagConfig,
  ctx?: FeatureFlagContext,
): boolean {
  if (config[flag]) {
    return true;
  }

  const headerValue = Array.isArray(ctx?.previewHeader)
    ? ctx.previewHeader.join(',')
    : (ctx?.previewHeader ?? '');

  if (flag === 'loyaltyTierBonus') {
    const tokens = headerValue
      .split(',')
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    return tokens.includes('loyalty_tier_bonus');
  }

  return false;
}
