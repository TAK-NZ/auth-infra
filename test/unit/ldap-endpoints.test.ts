/**
 * LDAP endpoints of the stack.
 *
 * The LDAP network load balancer offers LDAPS (636) only. There is no plaintext LDAP listener on 389: a bind sends the
 * password in clear, and nothing used the listener.
 */
import { synthStack } from '../__helpers__/cdk-test-utils';
import { MOCK_CONFIGS } from '../__fixtures__/mock-configs';

type Resource = { Type: string; Properties: Record<string, unknown> };

describe.each([
  ['dev-test', MOCK_CONFIGS.DEV_TEST],
  ['prod', MOCK_CONFIGS.PROD]
] as const)('LDAP endpoints (%s)', (environment, config) => {
  const { template } = synthStack(environment, config);
  const json = template.toJSON() as { Resources: Record<string, Resource>; Outputs?: Record<string, unknown> };
  const resources = Object.values(json.Resources);

  test('the LDAP load balancer has one listener, LDAPS on 636', () => {
    const nlbArns = Object.keys(json.Resources).filter(
      (id) => json.Resources[id].Type === 'AWS::ElasticLoadBalancingV2::LoadBalancer' && json.Resources[id].Properties.Type === 'network'
    );
    expect(nlbArns).toHaveLength(1);
    const listeners = resources.filter((r) => r.Type === 'AWS::ElasticLoadBalancingV2::Listener');
    const ldapListeners = listeners.filter((r) => JSON.stringify(r.Properties.LoadBalancerArn).includes(nlbArns[0]));
    expect(ldapListeners.map((r) => [r.Properties.Port, r.Properties.Protocol])).toEqual([[636, 'TLS']]);
  });

  test('the only target group of the LDAP load balancer is the LDAPS one on 6636', () => {
    const networkGroups = resources.filter(
      (r) => r.Type === 'AWS::ElasticLoadBalancingV2::TargetGroup' && ['TCP', 'TLS'].includes(String(r.Properties.Protocol))
    );
    expect(networkGroups.map((r) => r.Properties.Port)).toEqual([6636]);
  });

  test('no security group rule opens the plaintext LDAP ports 389 and 3389', () => {
    const plaintextPorts = (resource: Resource): boolean => {
      const props = resource.Properties;
      const ports = [props.FromPort, props.ToPort];
      return ports.some((p) => p === 389 || p === 3389);
    };
    const standalone = resources.filter((r) => /SecurityGroup(Ingress|Egress)$/.test(r.Type)).filter(plaintextPorts);
    const inline = resources
      .filter((r) => r.Type === 'AWS::EC2::SecurityGroup')
      .flatMap((r) => [...((r.Properties.SecurityGroupIngress as Resource['Properties'][]) ?? []), ...((r.Properties.SecurityGroupEgress as Resource['Properties'][]) ?? [])])
      .filter((rule) => [rule.FromPort, rule.ToPort].some((p) => p === 389 || p === 3389));
    expect(standalone).toHaveLength(0);
    expect(inline).toHaveLength(0);
  });

  test('there is no LdapEndpoint output or export, only LdapsEndpoint', () => {
    const outputs = Object.keys(json.Outputs ?? {});
    expect(outputs.filter((name) => /^LdapEndpoint/.test(name))).toHaveLength(0);
    expect(outputs.some((name) => /^LdapsEndpoint/.test(name))).toBe(true);
  });
});
