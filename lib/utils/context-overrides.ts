/**
 * Dynamic context override utilities
 * Simplified flat parameter system for command-line context overrides
 */

import * as cdk from 'aws-cdk-lib';
import { ContextEnvironmentConfig } from '../stack-config';
import { resolveCpuArchitecture } from './cpu-architecture';

/**
 * Convert string context parameter to boolean
 */
function contextBoolean(app: cdk.App, key: string, defaultValue: boolean | undefined): boolean {
  const value = app.node.tryGetContext(key);
  if (value === undefined) return defaultValue ?? false;
  return value === 'true' || value === true;
}

/**
 * Tenant settings: `-c impersonation=false`, `-c impersonationRequireReason=true`, `-c eventRetentionDays=730`,
 * `-c gdprCompliance=false`, `-c avatars=none`. A setting that is neither in cdk.json nor overridden stays unset.
 */
function applyTenantSettingsOverrides(
  app: cdk.App,
  base: ContextEnvironmentConfig['authentik']['tenantSettings']
): ContextEnvironmentConfig['authentik']['tenantSettings'] {
  const bool = (key: string, current: boolean | undefined): boolean | undefined => {
    const value = app.node.tryGetContext(key);
    return value === undefined ? current : value === 'true' || value === true;
  };
  const days = app.node.tryGetContext('eventRetentionDays');
  const result = {
    impersonation: bool('impersonation', base?.impersonation),
    impersonationRequireReason: bool('impersonationRequireReason', base?.impersonationRequireReason),
    eventRetentionDays: days === undefined ? base?.eventRetentionDays : Number(days),
    gdprCompliance: bool('gdprCompliance', base?.gdprCompliance),
    avatars: app.node.tryGetContext('avatars') ?? base?.avatars
  };
  const set = Object.fromEntries(Object.entries(result).filter(([, v]) => v !== undefined));
  return Object.keys(set).length > 0 ? set : undefined;
}
export function applyContextOverrides(
  app: cdk.App, 
  baseConfig: ContextEnvironmentConfig
): ContextEnvironmentConfig {
  const topLevelOverrides = {
    stackName: app.node.tryGetContext('stackName'),
  };

  return {
    ...baseConfig,
    ...Object.fromEntries(Object.entries(topLevelOverrides).filter(([_, v]) => v !== undefined)),
    database: {
      ...baseConfig.database,
      instanceClass: app.node.tryGetContext('instanceClass') ?? baseConfig.database.instanceClass,
      instanceCount: Number(app.node.tryGetContext('instanceCount')) || baseConfig.database.instanceCount,
      engineVersion: app.node.tryGetContext('engineVersion') ?? baseConfig.database.engineVersion,
      allocatedStorage: Number(app.node.tryGetContext('allocatedStorage')) || baseConfig.database.allocatedStorage,
      maxAllocatedStorage: Number(app.node.tryGetContext('maxAllocatedStorage')) || baseConfig.database.maxAllocatedStorage,
      enablePerformanceInsights: contextBoolean(app, 'enablePerformanceInsights', baseConfig.database.enablePerformanceInsights),
      monitoringInterval: Number(app.node.tryGetContext('monitoringInterval')) || baseConfig.database.monitoringInterval,
      backupRetentionDays: Number(app.node.tryGetContext('backupRetentionDays')) || baseConfig.database.backupRetentionDays,
      deleteProtection: contextBoolean(app, 'deleteProtection', baseConfig.database.deleteProtection),
      enableCloudWatchLogs: contextBoolean(app, 'enableCloudWatchLogs', baseConfig.database.enableCloudWatchLogs),
      tlsMode: app.node.tryGetContext('databaseTlsMode') ?? baseConfig.database.tlsMode,
    },

    ecs: {
      ...baseConfig.ecs,
      server: {
        taskCpu: Number(app.node.tryGetContext('serverTaskCpu')) || baseConfig.ecs.server.taskCpu,
        taskMemory: Number(app.node.tryGetContext('serverTaskMemory')) || baseConfig.ecs.server.taskMemory,
      },
      worker: {
        taskCpu: Number(app.node.tryGetContext('workerTaskCpu')) || baseConfig.ecs.worker.taskCpu,
        taskMemory: Number(app.node.tryGetContext('workerTaskMemory')) || baseConfig.ecs.worker.taskMemory,
      },
      ldap: {
        taskCpu: Number(app.node.tryGetContext('ldapTaskCpu')) || baseConfig.ecs.ldap.taskCpu,
        taskMemory: Number(app.node.tryGetContext('ldapTaskMemory')) || baseConfig.ecs.ldap.taskMemory,
      },
      desiredCount: Number(app.node.tryGetContext('desiredCount')) || baseConfig.ecs.desiredCount,
      enableDetailedLogging: contextBoolean(app, 'enableDetailedLogging', baseConfig.ecs.enableDetailedLogging),
      enableEcsExec: contextBoolean(app, 'enableEcsExec', baseConfig.ecs.enableEcsExec),
      cpuArchitecture: resolveCpuArchitecture(app.node.tryGetContext('cpuArchitecture') ?? baseConfig.ecs.cpuArchitecture),
    },
    authentik: {
      ...baseConfig.authentik,
      hostname: app.node.tryGetContext('authentikHostname') ?? baseConfig.authentik.hostname,
      adminUserEmail: app.node.tryGetContext('adminUserEmail') ?? baseConfig.authentik.adminUserEmail,
      ldapHostname: app.node.tryGetContext('ldapHostname') ?? baseConfig.authentik.ldapHostname,
      ldapBaseDn: app.node.tryGetContext('ldapBaseDn') ?? baseConfig.authentik.ldapBaseDn,
      useS3AuthentikConfigFile: contextBoolean(app, 'useS3AuthentikConfigFile', baseConfig.authentik.useS3AuthentikConfigFile),
      enablePostgresReadReplicas: contextBoolean(app, 'enablePostgresReadReplicas', baseConfig.authentik.enablePostgresReadReplicas),
      branding: app.node.tryGetContext('branding') ?? baseConfig.authentik.branding,
      authentikVersion: app.node.tryGetContext('authentikVersion') ?? baseConfig.authentik.authentikVersion,
      buildRevision: Number(app.node.tryGetContext('buildRevision')) || baseConfig.authentik.buildRevision,
      outboundEmailServerPort: Number(app.node.tryGetContext('outboundEmailServerPort')) || baseConfig.authentik.outboundEmailServerPort,
      tenantSettings: applyTenantSettingsOverrides(app, baseConfig.authentik.tenantSettings),
    },
    ecr: {
      imageRetentionCount: Number(app.node.tryGetContext('imageRetentionCount')) || baseConfig.ecr.imageRetentionCount,
      scanOnPush: contextBoolean(app, 'scanOnPush', baseConfig.ecr.scanOnPush),
    },
    general: {
      ...baseConfig.general,
      removalPolicy: app.node.tryGetContext('removalPolicy') || baseConfig.general.removalPolicy,
      enableDetailedLogging: contextBoolean(app, 'enableDetailedLogging', baseConfig.general.enableDetailedLogging),
      enableContainerInsights: contextBoolean(app, 'enableContainerInsights', baseConfig.general.enableContainerInsights),
    },
    docker: {
      ...baseConfig.docker,
      authentikImageTag: app.node.tryGetContext('authentikImageTag') ?? baseConfig.docker?.authentikImageTag,
      ldapImageTag: app.node.tryGetContext('ldapImageTag') ?? baseConfig.docker?.ldapImageTag,
    },
  };
}
