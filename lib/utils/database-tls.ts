/**
 * TLS settings of Authentik's database connection.
 *
 * The server image carries the RDS CA bundle (docker/authentik-server/Dockerfile.*, COPY --from=rds-ca), which has
 * the root CAs of every AWS region. With `verify-full` libpq checks the certificate chain against it and the host
 * name against the certificate. The cluster and reader endpoints are in the certificate of an Aurora instance.
 */
export const RDS_CA_BUNDLE_PATH = '/etc/rds/global-bundle.pem';

export type DatabaseTlsMode = 'verify-full' | 'require';

export function databaseTlsEnvironment(mode: DatabaseTlsMode | undefined): Record<string, string> {
  const effective = mode ?? 'verify-full';
  return {
    AUTHENTIK_POSTGRESQL__SSLMODE: effective,
    // read replicas copy the main connection options, so one pair covers them
    ...(effective === 'verify-full' && { AUTHENTIK_POSTGRESQL__SSLROOTCERT: RDS_CA_BUNDLE_PATH })
  };
}
