/**
 * Maps the `authentik.tenantSettings` block of cdk.json to the body of Authentik's admin settings API
 * (PATCH /api/v3/admin/settings/). Settings that are not configured are left out, so they are not touched.
 */
import type { ContextEnvironmentConfig } from '../stack-config';

export function authentikTenantSettings(
  config: ContextEnvironmentConfig['authentik']['tenantSettings']
): Record<string, boolean | string> | undefined {
  if (!config) return undefined;
  const body: Record<string, boolean | string> = {};
  if (config.impersonation !== undefined) body.impersonation = config.impersonation;
  if (config.impersonationRequireReason !== undefined) body.impersonation_require_reason = config.impersonationRequireReason;
  if (config.eventRetentionDays !== undefined) body.event_retention = `days=${config.eventRetentionDays}`;
  if (config.gdprCompliance !== undefined) body.gdpr_compliance = config.gdprCompliance;
  if (config.avatars !== undefined) body.avatars = config.avatars;
  return Object.keys(body).length > 0 ? body : undefined;
}
