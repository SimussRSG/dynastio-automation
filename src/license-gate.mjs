export const FEATURE_MACROS_UNLIMITED = 'macros.unlimited';
export const FEATURE_MACROS_SINGLE = 'macros.single';

export const FREE_TIER_LIMITS = Object.freeze({
  edition: 'free',
  max_macros: 1,
  max_actions_per_macro: 1,
  chains_allowed: false,
  feature: FEATURE_MACROS_SINGLE,
});

export const PREMIUM_TIER_LIMITS = Object.freeze({
  edition: 'premium',
  max_macros: null,
  max_actions_per_macro: null,
  chains_allowed: true,
  feature: FEATURE_MACROS_UNLIMITED,
});

export class LicenseGate {
  /**
   * @param {{
   *   licenseApiUrl?: string,
   *   licenseKey?: string,
   *   deviceId?: string,
   *   cacheTtlMs?: number,
   *   timeoutMs?: number,
   *   fetchImpl?: typeof fetch,
   * }} [options]
   */
  constructor(options = {}) {
    this.licenseApiUrl = (options.licenseApiUrl || '').trim().replace(/\/+$/, '');
    this.defaultLicenseKey = (options.licenseKey || '').trim();
    this.defaultDeviceId = (options.deviceId || 'dynastio-automation').trim();
    this.cacheTtlMs = Number.isFinite(options.cacheTtlMs) ? options.cacheTtlMs : 60000;
    this.timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 4000;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.cache = new Map();
  }

  /**
   * Resolves effective entitlement (free vs premium) by verifying against LICENSE_API_URL/api/v1/licenses/verify.
   * Always fails closed to Free tier if unconfigured, invalid, revoked, expired, or unreachable.
   * @param {{ licenseKey?: string, deviceId?: string, bypassCache?: boolean }} [params]
   */
  async getEntitlement(params = {}) {
    const key = (params.licenseKey ?? this.defaultLicenseKey ?? '').trim();
    const deviceId = (params.deviceId ?? this.defaultDeviceId ?? 'dynastio-automation').trim();

    if (!this.licenseApiUrl || !key) {
      return {
        ...FREE_TIER_LIMITS,
        verified: false,
        reason: !this.licenseApiUrl ? 'license_api_not_configured' : 'no_license_key',
      };
    }

    const cacheKey = `${key}::${deviceId}`;
    const now = Date.now();
    if (!params.bypassCache && this.cacheTtlMs > 0) {
      const cached = this.cache.get(cacheKey);
      if (cached && cached.expiresAt > now) {
        return cached.value;
      }
    }

    const url = `${this.licenseApiUrl}/api/v1/licenses/verify`;
    let entitlement;

    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          key,
          device_id: deviceId,
          feature: FEATURE_MACROS_UNLIMITED,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        entitlement = {
          ...FREE_TIER_LIMITS,
          verified: false,
          reason: `license_api_http_${response.status}`,
        };
      } else {
        const data = await response.json();
        const features = Array.isArray(data.features) ? data.features : [];
        const hasUnlimitedFeature = data.feature_allowed === true
          || features.includes(FEATURE_MACROS_UNLIMITED)
          || data.edition === 'premium';

        if (data.valid === true && !data.revoked && hasUnlimitedFeature) {
          entitlement = {
            ...PREMIUM_TIER_LIMITS,
            verified: true,
            expires_at: data.expires_at ?? null,
            features,
            reason: 'verified_premium',
          };
        } else {
          entitlement = {
            ...FREE_TIER_LIMITS,
            verified: Boolean(data.valid),
            expires_at: data.expires_at ?? null,
            features,
            reason: data.reason || (data.valid ? 'free_edition' : 'invalid_license'),
          };
        }
      }
    } catch (err) {
      entitlement = {
        ...FREE_TIER_LIMITS,
        verified: false,
        reason: err instanceof Error ? `license_api_unreachable: ${err.message}` : 'license_api_unreachable',
      };
    }

    if (this.cacheTtlMs > 0) {
      this.cache.set(cacheKey, {
        value: entitlement,
        expiresAt: now + this.cacheTtlMs,
      });
    }

    return entitlement;
  }

  /**
   * Enforces Free vs Premium macro creation limits.
   * Free tier: strictly 1 macro slot, strictly 1 action per macro (no chains).
   * @param {{
   *   currentMacroCount: number,
   *   actionsCount: number,
   *   licenseKey?: string,
   *   deviceId?: string,
   *   bypassCache?: boolean,
   * }} params
   */
  async checkMacroCreation(params) {
    const entitlement = await this.getEntitlement({
      licenseKey: params.licenseKey,
      deviceId: params.deviceId,
      bypassCache: params.bypassCache,
    });

    if (entitlement.edition === 'premium') {
      return { allowed: true, entitlement };
    }

    if (params.currentMacroCount >= entitlement.max_macros) {
      return {
        allowed: false,
        statusCode: 403,
        error: 'PRO_REQUIRED',
        message: 'Free tier is limited to 1 active macro slot (macros.single). Upgrade to Premium for unlimited macros.',
        entitlement,
      };
    }

    if (params.actionsCount > entitlement.max_actions_per_macro) {
      return {
        allowed: false,
        statusCode: 403,
        error: 'PRO_REQUIRED',
        message: 'Free tier allows only 1 action per macro (no multi-step action chains). Upgrade to Premium for action chains.',
        entitlement,
      };
    }

    return { allowed: true, entitlement };
  }

  clearCache() {
    this.cache.clear();
  }
}
