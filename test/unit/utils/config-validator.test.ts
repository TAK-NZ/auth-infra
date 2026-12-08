/**
 * Test suite for ConfigValidator utility class
 */
import { ConfigValidator } from '../../../lib/utils/config-validator';
import { MOCK_CONFIGS } from '../../__fixtures__/mock-configs';

describe('ConfigValidator', () => {
  describe('validateEnvironmentConfig', () => {
    test('validates valid dev-test configuration', () => {
      expect(() => {
        ConfigValidator.validateEnvironmentConfig(MOCK_CONFIGS.DEV_TEST, 'dev-test');
      }).not.toThrow();
    });

    test('validates valid prod configuration', () => {
      expect(() => {
        ConfigValidator.validateEnvironmentConfig(MOCK_CONFIGS.PROD, 'prod');
      }).not.toThrow();
    });

    test('throws error for missing stackName', () => {
      const invalidConfig = { ...MOCK_CONFIGS.DEV_TEST };
      delete (invalidConfig as any).stackName;
      
      expect(() => {
        ConfigValidator.validateEnvironmentConfig(invalidConfig, 'dev-test');
      }).toThrow('stackName is required');
    });

    test('throws error for missing admin email', () => {
      const invalidConfig = { 
        ...MOCK_CONFIGS.DEV_TEST,
        authentik: { ...MOCK_CONFIGS.DEV_TEST.authentik }
      };
      (invalidConfig.authentik as any).adminUserEmail = undefined;
      
      expect(() => {
        ConfigValidator.validateEnvironmentConfig(invalidConfig, 'dev-test');
      }).toThrow('authentik.adminUserEmail is required');
    });

    test('throws error for invalid email format', () => {
      const invalidConfig = { 
        ...MOCK_CONFIGS.DEV_TEST,
        authentik: { 
          ...MOCK_CONFIGS.DEV_TEST.authentik,
          adminUserEmail: 'invalid-email'
        }
      };
      
      expect(() => {
        ConfigValidator.validateEnvironmentConfig(invalidConfig, 'dev-test');
      }).toThrow('Invalid email format: invalid-email');
    });
  });

  describe('Database validation', () => {
    test('throws error for invalid database instance class', () => {
      const invalidConfig = { 
        ...MOCK_CONFIGS.DEV_TEST,
        database: { 
          ...MOCK_CONFIGS.DEV_TEST.database,
          instanceClass: 'db.invalid'
        }
      };
      
      expect(() => {
        ConfigValidator.validateEnvironmentConfig(invalidConfig, 'dev-test');
      }).toThrow('Invalid database instance class: db.invalid');
    });

    test('throws error for invalid instance count', () => {
      const invalidConfig = { 
        ...MOCK_CONFIGS.DEV_TEST,
        database: { 
          ...MOCK_CONFIGS.DEV_TEST.database,
          instanceCount: 0
        }
      };
      
      expect(() => {
        ConfigValidator.validateEnvironmentConfig(invalidConfig, 'dev-test');
      }).toThrow('Database instance count must be 1 or 2, got: 0');
    });

    test('throws error for instance count > 2', () => {
      const invalidConfig = { 
        ...MOCK_CONFIGS.DEV_TEST,
        database: { 
          ...MOCK_CONFIGS.DEV_TEST.database,
          instanceCount: 3
        }
      };
      
      expect(() => {
        ConfigValidator.validateEnvironmentConfig(invalidConfig, 'dev-test');
      }).toThrow('Database instance count must be 1 or 2, got: 3');
    });
  });



  describe('ECS validation', () => {
    test('throws error for invalid server CPU/Memory combination', () => {
      const invalidConfig = { 
        ...MOCK_CONFIGS.DEV_TEST,
        ecs: { 
          ...MOCK_CONFIGS.DEV_TEST.ecs,
          server: { taskCpu: 256, taskMemory: 4096 }  // Invalid combination
        }
      };
      
      expect(() => {
        ConfigValidator.validateEnvironmentConfig(invalidConfig, 'dev-test');
      }).toThrow('Invalid ECS CPU/Memory combination for server: 256/4096');
    });

    test('accepts valid CPU/Memory combinations', () => {
      const validCombinations = [
        { cpu: 256, memory: 512 },
        { cpu: 512, memory: 1024 },
        { cpu: 1024, memory: 2048 },
        { cpu: 2048, memory: 4096 }
      ];

      validCombinations.forEach(({ cpu, memory }) => {
        const config = { 
          ...MOCK_CONFIGS.DEV_TEST,
          ecs: { 
            ...MOCK_CONFIGS.DEV_TEST.ecs,
            server: { taskCpu: cpu, taskMemory: memory },
            worker: { taskCpu: cpu, taskMemory: memory },
            ldap: { taskCpu: cpu, taskMemory: memory }
          }
        };
        
        expect(() => {
          ConfigValidator.validateEnvironmentConfig(config, 'dev-test');
        }).not.toThrow();
      });
    });
  });

  describe('Authentik validation', () => {
    test('throws error for missing hostname', () => {
      const invalidConfig = { 
        ...MOCK_CONFIGS.DEV_TEST,
        authentik: { 
          ...MOCK_CONFIGS.DEV_TEST.authentik
        }
      };
      (invalidConfig.authentik as any).hostname = undefined;
      
      expect(() => {
        ConfigValidator.validateEnvironmentConfig(invalidConfig, 'dev-test');
      }).toThrow('authentik.hostname is required');
    });

    test('throws error for missing LDAP hostname', () => {
      const invalidConfig = { 
        ...MOCK_CONFIGS.DEV_TEST,
        authentik: { 
          ...MOCK_CONFIGS.DEV_TEST.authentik
        }
      };
      (invalidConfig.authentik as any).ldapHostname = undefined;
      
      expect(() => {
        ConfigValidator.validateEnvironmentConfig(invalidConfig, 'dev-test');
      }).toThrow('authentik.ldapHostname is required');
    });

    test('throws error for missing LDAP base DN', () => {
      const invalidConfig = { 
        ...MOCK_CONFIGS.DEV_TEST,
        authentik: { 
          ...MOCK_CONFIGS.DEV_TEST.authentik
        }
      };
      (invalidConfig.authentik as any).ldapBaseDn = undefined;
      
      expect(() => {
        ConfigValidator.validateEnvironmentConfig(invalidConfig, 'dev-test');
      }).toThrow('authentik.ldapBaseDn is required');
    });
  });

  describe('Environment constraints', () => {
    test('logs warning for prod with single database instance', () => {
      const consoleSpy = jest.spyOn(console, 'warn').mockImplementation();
      
      const config = { 
        ...MOCK_CONFIGS.PROD,
        database: { 
          ...MOCK_CONFIGS.PROD.database,
          instanceCount: 1
        }
      };
      
      ConfigValidator.validateEnvironmentConfig(config, 'prod');
      
      expect(consoleSpy).toHaveBeenCalledWith(
        'Production environment recommended to have at least 2 database instances for high availability'
      );
      
      consoleSpy.mockRestore();
    });


  });

  describe('IP lock validation', () => {
    const withIpLock = (ipLock: unknown) =>
      ({ ...MOCK_CONFIGS.DEV_TEST, authentik: { ...MOCK_CONFIGS.DEV_TEST.authentik, ipLock } }) as any;

    test('accepts no ipLock block, an empty one and a full one', () => {
      expect(() => ConfigValidator.validateEnvironmentConfig(withIpLock(undefined), 'dev-test')).not.toThrow();
      expect(() => ConfigValidator.validateEnvironmentConfig(withIpLock({ enabled: false }), 'dev-test')).not.toThrow();
      expect(() =>
        ConfigValidator.validateEnvironmentConfig(withIpLock({ enabled: true, threshold: -5, windowSeconds: 900 }), 'dev-test')
      ).not.toThrow();
    });

    test.each([
      [{ enabled: 'yes' }, 'authentik.ipLock.enabled'],
      [{ enabled: true, threshold: 0 }, 'authentik.ipLock.threshold'],
      [{ enabled: true, threshold: -101 }, 'authentik.ipLock.threshold'],
      [{ enabled: true, threshold: -2.5 }, 'authentik.ipLock.threshold'],
      [{ enabled: true, windowSeconds: 30 }, 'authentik.ipLock.windowSeconds'],
      [{ enabled: true, windowSeconds: 90000 }, 'authentik.ipLock.windowSeconds']
    ])('rejects %j', (ipLock, message) => {
      expect(() => ConfigValidator.validateEnvironmentConfig(withIpLock(ipLock), 'dev-test')).toThrow(message);
    });
  });
  describe('tenant settings validation', () => {
    const withTenant = (tenantSettings: unknown) =>
      ({ ...MOCK_CONFIGS.DEV_TEST, authentik: { ...MOCK_CONFIGS.DEV_TEST.authentik, tenantSettings } }) as any;
    test('accepts none, an empty block and a full one', () => {
      for (const value of [undefined, {}, { impersonation: false, impersonationRequireReason: true, eventRetentionDays: 730, gdprCompliance: true, avatars: 'attributes.avatar,initials' }, { avatars: 'none' }]) {
        expect(() => ConfigValidator.validateEnvironmentConfig(withTenant(value), 'dev-test')).not.toThrow();
      }
    });
    test.each([
      [{ impersonation: 'no' }, 'authentik.tenantSettings.impersonation'],
      [{ gdprCompliance: 1 }, 'authentik.tenantSettings.gdprCompliance'],
      [{ avatars: 'identicon' }, 'authentik.tenantSettings.avatars'],
      [{ avatars: 'gravatar,' }, 'authentik.tenantSettings.avatars'],
      [{ avatars: 'https://example.com/{email}' }, 'authentik.tenantSettings.avatars'],
      [{ eventRetentionDays: 0 }, 'authentik.tenantSettings.eventRetentionDays'],
      [{ eventRetentionDays: 36500 }, 'authentik.tenantSettings.eventRetentionDays'],
      [{ eventRetentionDays: 1.5 }, 'authentik.tenantSettings.eventRetentionDays']
    ])('rejects %j', (tenantSettings, message) => {
      expect(() => ConfigValidator.validateEnvironmentConfig(withTenant(tenantSettings), 'dev-test')).toThrow(message);
    });
  });
});
