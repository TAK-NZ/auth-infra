import * as fs from 'fs';
import * as path from 'path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AuthInfraStack } from '../../lib/auth-infra-stack';
import { MOCK_CONFIGS } from '../__fixtures__/mock-configs';
import { ConfigValidator } from '../../lib/utils/config-validator';
import { applyContextOverrides } from '../../lib/utils/context-overrides';
import { RDS_CA_BUNDLE_PATH, databaseTlsEnvironment } from '../../lib/utils/database-tls';

// Authentik checks the database certificate against the RDS CA bundle that the server image carries.
function synth(database: Record<string, unknown> = {}): Template {
  const app = new App();
  const stack = new AuthInfraStack(app, `DbTls${Math.random().toString(36).slice(2, 8)}`, {
    environment: 'dev-test',
    envConfig: { ...MOCK_CONFIGS.DEV_TEST, database: { ...MOCK_CONFIGS.DEV_TEST.database, ...database } },
    env: { account: '123456789012', region: 'ap-southeast-6' }
  });
  return Template.fromStack(stack);
}
// The Authentik server and worker tasks (not the LDAP outpost, which has no database)
function authentikEnvironments(template: Template): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  for (const def of Object.values(template.findResources('AWS::ECS::TaskDefinition'))) {
    for (const container of (def as any).Properties.ContainerDefinitions ?? []) {
      const env = Object.fromEntries((container.Environment ?? []).map((e: any) => [e.Name, e.Value]));
      if ('AUTHENTIK_POSTGRESQL__HOST' in env) result.push(env);
    }
  }
  return result;
}

describe('database TLS of the Authentik server and worker', () => {
  test('verify-full with the RDS CA bundle, on both, by default', () => {
    const envs = authentikEnvironments(synth());
    expect(envs).toHaveLength(2);
    for (const env of envs) {
      expect(env.AUTHENTIK_POSTGRESQL__SSLMODE).toBe('verify-full');
      expect(env.AUTHENTIK_POSTGRESQL__SSLROOTCERT).toBe(RDS_CA_BUNDLE_PATH);
    }
  });
  test('database.tlsMode require is the rollback: encrypts only and names no root certificate', () => {
    for (const env of authentikEnvironments(synth({ tlsMode: 'require' }))) {
      expect(env.AUTHENTIK_POSTGRESQL__SSLMODE).toBe('require');
      expect(env.AUTHENTIK_POSTGRESQL__SSLROOTCERT).toBeUndefined();
    }
  });
  test('the read replica takes the main connection options, so no second pair of variables is needed', () => {
    expect(Object.keys(databaseTlsEnvironment(undefined))).toEqual([
      'AUTHENTIK_POSTGRESQL__SSLMODE',
      'AUTHENTIK_POSTGRESQL__SSLROOTCERT'
    ]);
  });
  test('the validator accepts verify-full and require only, and -c databaseTlsMode overrides', () => {
    const withMode = (tlsMode: unknown) =>
      ({ ...MOCK_CONFIGS.DEV_TEST, database: { ...MOCK_CONFIGS.DEV_TEST.database, tlsMode } }) as any;
    for (const ok of [undefined, 'verify-full', 'require']) {
      expect(() => ConfigValidator.validateEnvironmentConfig(withMode(ok), 'dev-test')).not.toThrow();
    }
    for (const bad of ['disable', 'verify-ca', 'prefer']) {
      expect(() => ConfigValidator.validateEnvironmentConfig(withMode(bad), 'dev-test')).toThrow('database.tlsMode');
    }
    const result = applyContextOverrides(new App({ context: { databaseTlsMode: 'require' } }), MOCK_CONFIGS.DEV_TEST);
    expect(result.database.tlsMode).toBe('require');
    expect(applyContextOverrides(new App(), MOCK_CONFIGS.DEV_TEST).database.tlsMode).toBeUndefined();
  });
  test.each(['Dockerfile.generic', 'Dockerfile.tak-nz'])('%s puts the bundle where the variable points, and stops on a bad download', (name) => {
    const text = fs.readFileSync(path.join(__dirname, '../../docker/authentik-server', name), 'utf8');
    expect(text).toContain('truststore.pki.rds.amazonaws.com/global/global-bundle.pem');
    expect(text).toContain('FROM --platform=$BUILDPLATFORM ghcr.io/goauthentik/server:${AUTHENTIK_VERSION} AS rds-ca');
    // The workflows build arm64 on an x86 runner without emulation: EVERY RUN step, not just the RDS CA download's,
    // must run on the build platform, never on the (possibly emulated) target platform. Tak-nz may add further
    // stages (e.g. patches/) with their own RUN steps; each such stage's nearest preceding FROM must itself carry
    // --platform=$BUILDPLATFORM, the same guarantee the RDS CA stage already has.
    const lines = text.split('\n');
    let currentStageIsBuildPlatform: boolean | null = null;
    const runLinesOutsideBuildPlatform: string[] = [];
    for (const line of lines) {
      const fromMatch = line.match(/^FROM\s+(\S+)/);
      if (fromMatch) {
        currentStageIsBuildPlatform = line.includes('--platform=$BUILDPLATFORM');
        continue;
      }
      if (/^RUN /.test(line)) {
        if (currentStageIsBuildPlatform !== true) {
          runLinesOutsideBuildPlatform.push(line);
        }
      }
    }
    // Anti-vacuity: the file actually has at least one RUN step to check.
    expect(text.match(/^RUN /gm)?.length ?? 0).toBeGreaterThan(0);
    expect(runLinesOutsideBuildPlatform).toEqual([]);
    expect(text).toContain(`COPY --from=rds-ca /tmp/rds-global-bundle.pem ${RDS_CA_BUNDLE_PATH}`);
    // a download that is not a bundle must fail the build instead of shipping an image that cannot connect
    expect(text).toContain("sys.exit('RDS CA bundle looks wrong");
  });
});
