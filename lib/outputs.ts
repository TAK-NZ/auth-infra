/**
 * Centralized outputs management for the Auth Infrastructure stack
 */
import * as cdk from 'aws-cdk-lib';

export interface OutputParams {
  stack: cdk.Stack;
  stackName: string;
  databaseEndpoint: string;
  databaseSecretArn: string;

  efsId: string;
  efsMediaAccessPointId: string;
  efsTemplatesAccessPointId: string;
  authentikSecretKeyArn: string;
  authentikAdminTokenArn: string;
  authentikLdapTokenArn: string;
  authentikLdapServiceUserArn: string;
  authentikTeamManagerTokenArn: string;
  authentikCloudTakTokenArn: string;
  authentikAiInfraTokenArn: string;
  authentikAlbDns: string;
  authentikUrl: string;
  ldapNlbDns: string;
  ldapsEndpoint: string;
  ldapBaseDn: string;
  ldapTokenRetrieverLambdaArn: string;
}

export function registerOutputs(params: OutputParams): void {
  const { stack, stackName } = params;
  
  // Internal-only outputs (no export)
  const internalOutputs = [
    { key: 'AuthentikSecretKeyArn', value: params.authentikSecretKeyArn, description: 'Authentik secret key ARN' },
    { key: 'AuthentikLdapTokenArn', value: params.authentikLdapTokenArn, description: 'Authentik LDAP token ARN' },
    { key: 'AuthentikAlbDns', value: params.authentikAlbDns, description: 'Authentik Application Load Balancer DNS name' },
    { key: 'DatabaseEndpoint', value: params.databaseEndpoint, description: 'RDS Aurora PostgreSQL cluster endpoint' },
    { key: 'DatabaseSecretArn', value: params.databaseSecretArn, description: 'RDS Aurora PostgreSQL master secret ARN' },

    { key: 'EfsId', value: params.efsId, description: 'EFS file system ID' },
    { key: 'EfsMediaAccessPoint', value: params.efsMediaAccessPointId, description: 'EFS media access point ID' },
    { key: 'EfsTemplatesAccessPoint', value: params.efsTemplatesAccessPointId, description: 'EFS templates access point ID' },
    { key: 'LdapNlbDns', value: params.ldapNlbDns, description: 'LDAP Network Load Balancer DNS name' },
    { key: 'LdapTokenRetrieverLambdaArn', value: params.ldapTokenRetrieverLambdaArn, description: 'ARN of the Lambda function that retrieves and updates LDAP tokens' },
  ];

  // Exported outputs (for cross-stack consumption)
  const exportedOutputs = [
    { key: 'AuthentikAdminTokenArn', value: params.authentikAdminTokenArn, description: 'Authentik admin token ARN' },
    { key: 'AuthentikLdapServiceUserArn', value: params.authentikLdapServiceUserArn, description: 'Authentik LDAP service user ARN' },
    { key: 'AuthentikTeamManagerTokenArn', value: params.authentikTeamManagerTokenArn, description: 'Authentik scoped API token ARN for TAKTeamManager (least-privilege service account)' },
    { key: 'AuthentikCloudTakTokenArn', value: params.authentikCloudTakTokenArn, description: 'Authentik scoped API token ARN for CloudTAK (least-privilege service account)' },
    { key: 'AuthentikAiInfraTokenArn', value: params.authentikAiInfraTokenArn, description: 'Authentik scoped API token ARN for the ai-infra bot provisioner (least-privilege service account)' },
    { key: 'AuthentikUrl', value: params.authentikUrl, description: 'Authentik application URL' },
    { key: 'LdapsEndpoint', value: params.ldapsEndpoint, description: 'LDAPS endpoint URL' },
    { key: 'LdapBaseDn', value: params.ldapBaseDn, description: 'LDAP base DN for directory structure' },
  ];

  // Create internal outputs without exports
  internalOutputs.forEach(({ key, value, description }) => {
    new cdk.CfnOutput(stack, `${key}Output`, {
      value,
      description,
    });
  });

  // Create exported outputs
  exportedOutputs.forEach(({ key, value, description }) => {
    new cdk.CfnOutput(stack, `${key}Output`, {
      value,
      description,
      exportName: `${stackName}-${key}`,
    });
  });
}
