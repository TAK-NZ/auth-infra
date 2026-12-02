/**
 * CPU architecture of the Fargate tasks and of the container images they run.
 *
 * ARM64 (Graviton) is the default. X86_64 stays available as a rollback: set
 * `ecs.cpuArchitecture` in cdk.json or pass `--context cpuArchitecture=X86_64`.
 * The image build workflows read the same cdk.json value (see
 * scripts/github/resolve-arch.sh), so the image and the task definition agree.
 */
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets';

export type CpuArchitecture = 'ARM64' | 'X86_64';

export const DEFAULT_CPU_ARCHITECTURE: CpuArchitecture = 'ARM64';

/** Resolve a configured value (undefined means the default) and reject anything else. */
export function resolveCpuArchitecture(value?: string): CpuArchitecture {
  if (value === undefined || value === null || value === '') {
    return DEFAULT_CPU_ARCHITECTURE;
  }
  if (value === 'ARM64' || value === 'X86_64') {
    return value;
  }
  throw new Error(`Invalid cpuArchitecture: ${value}. Use ARM64 or X86_64`);
}

/** Runtime platform for a Fargate task definition. */
export function toRuntimePlatform(arch: CpuArchitecture): ecs.RuntimePlatform {
  return {
    cpuArchitecture: arch === 'ARM64' ? ecs.CpuArchitecture.ARM64 : ecs.CpuArchitecture.X86_64,
    operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
  };
}

/** Platform for a DockerImageAsset built by CDK (used only without pre-built images). */
export function toAssetPlatform(arch: CpuArchitecture): ecrAssets.Platform {
  return arch === 'ARM64' ? ecrAssets.Platform.LINUX_ARM64 : ecrAssets.Platform.LINUX_AMD64;
}

/**
 * Suffix appended to the pre-built image tags. X86_64 keeps the tags that existed before
 * ARM64 support, so the existing x86 images in ECR remain usable for a rollback. The
 * image build skips a tag that already exists, so an ARM64 image must never share a tag
 * with an x86 one.
 */
export function imageTagSuffix(arch: CpuArchitecture): string {
  return arch === 'ARM64' ? '-arm64' : '';
}
