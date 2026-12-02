import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AuthInfraStack } from '../../lib/auth-infra-stack';
import { applyContextOverrides } from '../../lib/utils/context-overrides';
import { ConfigValidator } from '../../lib/utils/config-validator';
import { resolveCpuArchitecture, imageTagSuffix } from '../../lib/utils/cpu-architecture';
import { MOCK_CONFIGS } from '../__fixtures__/mock-configs';

// ARM64 (Graviton) is the default for the Fargate tasks. X86_64 is the rollback, and
// the pre-built image tag has to follow the architecture so an arm64 task never pulls an x86 image.

function synth(cpuArchitecture?: string, context: Record<string, unknown> = {}): Template {
  const app = new App({ context });
  const base = MOCK_CONFIGS.DEV_TEST;
  const stack = new AuthInfraStack(app, `Arch${Math.random().toString(36).slice(2, 8)}`, {
    environment: 'dev-test',
    envConfig: { ...base, ecs: { ...base.ecs, cpuArchitecture: cpuArchitecture as any } },
    env: { account: '123456789012', region: 'ap-southeast-6' }
  });
  return Template.fromStack(stack);
}

function runtimePlatforms(template: Template): Array<{ CpuArchitecture: string; OperatingSystemFamily: string }> {
  return Object.values(template.findResources('AWS::ECS::TaskDefinition')).map(
    (def: any) => def.Properties.RuntimePlatform
  );
}

function imageStrings(template: Template): string[] {
  const images: string[] = [];
  for (const def of Object.values(template.findResources('AWS::ECS::TaskDefinition'))) {
    for (const c of (def as any).Properties.ContainerDefinitions ?? []) {
      images.push(JSON.stringify(c.Image));
    }
  }
  return images;
}

describe('resolveCpuArchitecture', () => {
  test('defaults to ARM64 when unset or empty', () => {
    expect(resolveCpuArchitecture(undefined)).toBe('ARM64');
    expect(resolveCpuArchitecture('')).toBe('ARM64');
  });

  test('accepts both architectures', () => {
    expect(resolveCpuArchitecture('ARM64')).toBe('ARM64');
    expect(resolveCpuArchitecture('X86_64')).toBe('X86_64');
  });

  test('rejects anything else, including other casings', () => {
    expect(() => resolveCpuArchitecture('arm64')).toThrow(/Invalid cpuArchitecture/);
    expect(() => resolveCpuArchitecture('amd64')).toThrow(/Invalid cpuArchitecture/);
  });

  test('only ARM64 images get a tag suffix, so existing x86 tags stay valid for rollback', () => {
    expect(imageTagSuffix('ARM64')).toBe('-arm64');
    expect(imageTagSuffix('X86_64')).toBe('');
  });
});

describe('cpuArchitecture configuration', () => {
  test('context override wins over the cdk.json value', () => {
    const app = new App({ context: { cpuArchitecture: 'X86_64' } });
    const result = applyContextOverrides(app, { ...MOCK_CONFIGS.DEV_TEST, ecs: { ...MOCK_CONFIGS.DEV_TEST.ecs, cpuArchitecture: 'ARM64' } });
    expect(result.ecs.cpuArchitecture).toBe('X86_64');
  });

  test('unset everywhere resolves to ARM64', () => {
    const result = applyContextOverrides(new App(), MOCK_CONFIGS.DEV_TEST);
    expect(result.ecs.cpuArchitecture).toBe('ARM64');
  });

  test('an invalid override fails fast', () => {
    const app = new App({ context: { cpuArchitecture: 'sparc' } });
    expect(() => applyContextOverrides(app, MOCK_CONFIGS.DEV_TEST)).toThrow(/Invalid cpuArchitecture/);
  });

  test('the validator rejects an invalid architecture in the config', () => {
    const config = { ...MOCK_CONFIGS.DEV_TEST, ecs: { ...MOCK_CONFIGS.DEV_TEST.ecs, cpuArchitecture: 'sparc' as any } };
    expect(() => ConfigValidator.validateEnvironmentConfig(config, 'dev-test')).toThrow(/Invalid cpuArchitecture/);
  });
});

describe('Fargate task definitions', () => {
  test('server, worker and LDAP run on ARM64 by default', () => {
    const platforms = runtimePlatforms(synth());
    expect(platforms).toHaveLength(3);
    for (const p of platforms) {
      expect(p).toEqual({ CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' });
    }
  });

  test('X86_64 switches all three task definitions back', () => {
    const platforms = runtimePlatforms(synth('X86_64'));
    expect(platforms).toHaveLength(3);
    for (const p of platforms) {
      expect(p).toEqual({ CpuArchitecture: 'X86_64', OperatingSystemFamily: 'LINUX' });
    }
  });
});

describe('pre-built image tags', () => {
  test('ARM64 tags carry the -arm64 suffix', () => {
    const images = imageStrings(synth(undefined, { usePreBuiltImages: true }));
    expect(images.length).toBeGreaterThan(0);
    for (const image of images) {
      expect(image).toMatch(/-r\d+-arm64/);
    }
  });

  test('X86_64 keeps the original tags', () => {
    const images = imageStrings(synth('X86_64', { usePreBuiltImages: true }));
    expect(images.length).toBeGreaterThan(0);
    for (const image of images) {
      expect(image).toMatch(/-r\d+"/);
      expect(image).not.toContain('-arm64');
    }
  });

  test('an explicit image tag context is used unchanged', () => {
    const images = imageStrings(
      synth(undefined, { usePreBuiltImages: true, authentikImageTag: 'custom-tag', ldapImageTag: 'custom-ldap' })
    );
    expect(images.some(i => i.includes(':custom-tag'))).toBe(true);
    expect(images.some(i => i.includes(':custom-ldap'))).toBe(true);
  });
});
