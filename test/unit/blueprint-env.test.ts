import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AuthInfraStack } from '../../lib/auth-infra-stack';
import { MOCK_CONFIGS } from '../__fixtures__/mock-configs';

// authentik/blueprints/tak-flows.yaml builds the enrollment redirect from TAK_TEAM_MANAGER_URL.
// Blueprints are applied by the worker, and also by the server when applied through the API, so both
// containers need it. Without it the blueprint skips the request-access stage rather than guessing a URL.
function synth(authentik: Record<string, unknown> = {}): Template {
  const app = new App();
  const stack = new AuthInfraStack(app, `BlueprintEnv${Math.random().toString(36).slice(2, 8)}`, {
    environment: 'dev-test',
    envConfig: { ...MOCK_CONFIGS.DEV_TEST, authentik: { ...MOCK_CONFIGS.DEV_TEST.authentik, ...authentik } },
    env: { account: '123456789012', region: 'ap-southeast-6' }
  });
  return Template.fromStack(stack);
}

// The Authentik server and worker tasks (not the LDAP outpost)
function authentikContainerEnvironments(template: Template): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  for (const def of Object.values(template.findResources('AWS::ECS::TaskDefinition'))) {
    for (const container of (def as any).Properties.ContainerDefinitions ?? []) {
      const env = Object.fromEntries((container.Environment ?? []).map((e: any) => [e.Name, e.Value]));
      if ('AUTHENTIK_POSTGRESQL__HOST' in env) result.push(env);
    }
  }
  return result;
}

describe('TAK_TEAM_MANAGER_URL for blueprints', () => {
  test('server and worker both get https://team.<zone> by default', () => {
    const envs = authentikContainerEnvironments(synth());
    expect(envs).toHaveLength(2);
    for (const env of envs) {
      expect(JSON.stringify(env.TAK_TEAM_MANAGER_URL)).toContain("https://team.");
    }
  });

  test('authentik.teamManagerHostname overrides the hostname', () => {
    const envs = authentikContainerEnvironments(synth({ teamManagerHostname: 'crew' }));
    for (const env of envs) {
      expect(JSON.stringify(env.TAK_TEAM_MANAGER_URL)).toContain("https://crew.");
    }
  });
});

// The IP lock in tak-flows.yaml reads TAK_IP_LOCK_THRESHOLD, and Authentik reads AUTHENTIK_REPUTATION__EXPIRY.
describe('IP lock environment', () => {
  const ipLockEnvs = (authentik: Record<string, unknown>) =>
    authentikContainerEnvironments(synth(authentik)).map((env) => ({
      threshold: env.TAK_IP_LOCK_THRESHOLD,
      expiry: env.AUTHENTIK_REPUTATION__EXPIRY
    }));

  test('without an ipLock block neither variable is set, so the lock stays off', () => {
    expect(ipLockEnvs({})).toEqual([
      { threshold: undefined, expiry: undefined },
      { threshold: undefined, expiry: undefined }
    ]);
  });

  test('a disabled lock still shortens how long a failure counts, but sets no threshold', () => {
    expect(ipLockEnvs({ ipLock: { enabled: false } })).toEqual([
      { threshold: undefined, expiry: '900' },
      { threshold: undefined, expiry: '900' }
    ]);
  });

  test('an enabled lock sets the default threshold -5 and window 900 s on the server and the worker', () => {
    expect(ipLockEnvs({ ipLock: { enabled: true } })).toEqual([
      { threshold: '-5', expiry: '900' },
      { threshold: '-5', expiry: '900' }
    ]);
  });

  test('threshold and window come from the configuration', () => {
    expect(ipLockEnvs({ ipLock: { enabled: true, threshold: -20, windowSeconds: 1800 } })).toEqual([
      { threshold: '-20', expiry: '1800' },
      { threshold: '-20', expiry: '1800' }
    ]);
  });
});


// authentik/blueprints/tak-aiinfra-setup.yaml reads AUTHENTIK_BOOTSTRAP_AIINFRA_TOKEN, and ai-infra's
// provisioner imports the secret through the AuthentikAiInfraTokenArn export.
describe('AI Infra scoped token', () => {
  const template = synth();
  test('a 64 character secret is generated and encrypted, with the same layout as the other scoped tokens', () => {
    const secrets = Object.values(template.findResources('AWS::SecretsManager::Secret')) as any[];
    const secret = secrets.find((s) => String(s.Properties.Name).endsWith('/Authentik/AiInfra-API-Token'));
    expect(secret).toBeDefined();
    expect(secret.Properties.GenerateSecretString).toMatchObject({ ExcludePunctuation: true, PasswordLength: 64 });
    expect(secret.Properties.KmsKeyId).toBeDefined();
  });
  test('the worker gets it as AUTHENTIK_BOOTSTRAP_AIINFRA_TOKEN, the server does not', () => {
    const withToken: string[] = [];
    for (const def of Object.values(template.findResources('AWS::ECS::TaskDefinition')) as any[]) {
      for (const container of def.Properties.ContainerDefinitions ?? []) {
        const names = (container.Secrets ?? []).map((s: any) => s.Name);
        if (names.includes('AUTHENTIK_BOOTSTRAP_AIINFRA_TOKEN')) withToken.push(names.includes('AUTHENTIK_BOOTSTRAP_TEAMMANAGER_TOKEN') ? 'with the other scoped tokens' : 'alone');
      }
    }
    expect(withToken).toEqual(['with the other scoped tokens']);
  });
  test('the secret ARN is exported as AuthentikAiInfraTokenArn', () => {
    const outputs = template.toJSON().Outputs as Record<string, any>;
    const output = Object.values(outputs).find((o) => JSON.stringify(o.Export?.Name ?? '').includes('-AuthentikAiInfraTokenArn'));
    expect(output).toBeDefined();
  });
});

// No proxy provider runs on this instance, so the embedded outpost in the server is switched off.
describe('embedded outpost', () => {
  test('is disabled on the server and the worker', () => {
    const envs = authentikContainerEnvironments(synth());
    expect(envs).toHaveLength(2);
    for (const env of envs) {
      expect(env.AUTHENTIK_OUTPOSTS__DISABLE_EMBEDDED_OUTPOST).toBe('true');
    }
  });
});
// Tenant settings cannot be set by a blueprint, so the deploy Lambda gets them as one JSON string.
describe('tenant settings given to the deploy Lambda', () => {
  const tenantSettings = (authentik: Record<string, unknown>) => {
    const resources = Object.values(synth(authentik).findResources('AWS::CloudFormation::CustomResource')) as any[];
    const custom = resources.find((r) => 'TenantSettings' in r.Properties);
    return JSON.parse(custom.Properties.TenantSettings);
  };
  test('nothing is sent when none are configured', () => {
    expect(tenantSettings({ tenantSettings: undefined })).toEqual({});
  });
  test('the shipped configuration for both profiles: impersonation off, 12 months of events, events kept after a user is deleted, avatars drawn by Authentik', () => {
    const cdk = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '../../cdk.json'), 'utf8'));
    for (const profile of ['dev-test', 'prod']) {
      expect(cdk.context[profile].authentik.tenantSettings).toEqual({
        impersonation: false,
        eventRetentionDays: 365,
        gdprCompliance: false,
        avatars: 'initials'
      });
    }
  });
  test('the configured values use the names of the settings API', () => {
    expect(
      tenantSettings({
        tenantSettings: { impersonation: false, impersonationRequireReason: true, eventRetentionDays: 730, gdprCompliance: false, avatars: 'none' }
      })
    ).toEqual({
      impersonation: false,
      impersonation_require_reason: true,
      event_retention: 'days=730',
      gdpr_compliance: false,
      avatars: 'none'
    });
  });
  test('a value that is not set stays out of the request, so Authentik keeps its own', () => {
    expect(tenantSettings({ tenantSettings: { eventRetentionDays: 90 } })).toEqual({ event_retention: 'days=90' });
  });
});
