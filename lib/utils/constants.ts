/**
 * Constants and configuration definitions
 * Centralizes magic values and reusable configurations for the TAK-NZ authentication infrastructure
 */

/**
 * AWS Region constants
 * Predefined regions commonly used in TAK-NZ deployments
 */
export const AWS_REGIONS = {
  /** Asia Pacific (Sydney) - Primary region for TAK-NZ */
  AP_SOUTHEAST_2: 'ap-southeast-2' as const,
  /** US East (N. Virginia) - Global services region */
  US_EAST_1: 'us-east-1' as const,
} as const;

/**
 * Database configuration constants
 * PostgreSQL settings for Authentik backend storage
 */
export const DATABASE_CONSTANTS = {
  /** Standard PostgreSQL port */
  PORT: 5432,
  /** Generated password length for security */
  PASSWORD_LENGTH: 64,
  /** Default database name for Authentik */
  DEFAULT_DATABASE_NAME: 'authentik',
  /** Database username for Authentik service */
  USERNAME: 'authentik'
} as const;



/**
 * Authentik service port configuration
 * Network ports for Authentik server and LDAP services
 */
export const AUTHENTIK_CONSTANTS = {
  /** Authentik web server HTTPS port */
  SERVER_PORT: 9443,
  /** Secure LDAP port */
  LDAPS_PORT: 636,
  /**
   * Port the LDAP outpost container listens on for plain LDAP. The LDAPS listener of the load balancer terminates TLS and
   * forwards to this port (the target group's own port, 6636, is only used for the health check)
   */
  NLB_LDAP_PORT: 3389,
  /** Network Load Balancer LDAPS port */
  NLB_LDAPS_PORT: 6636
} as const;

/**
 * Elastic File System constants
 * Shared storage configuration for Authentik data persistence
 */
export const EFS_CONSTANTS = {
  /** Standard NFS port for EFS */
  PORT: 2049
} as const;

/**
 * Infrastructure default configuration values
 * These can be overridden via CDK context
 */
export const INFRASTRUCTURE_DEFAULTS = {
  /** Default AWS region for all deployments */
  DEFAULT_AWS_REGION: AWS_REGIONS.AP_SOUTHEAST_2
} as const;

// Export individual constants for backward compatibility
export const DEFAULT_AWS_REGION = INFRASTRUCTURE_DEFAULTS.DEFAULT_AWS_REGION;