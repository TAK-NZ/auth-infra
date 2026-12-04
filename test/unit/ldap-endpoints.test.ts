/**
 * LDAP endpoints of the stack.
 *
 * The LDAP network load balancer offers LDAPS (636) only. There is no plaintext LDAP listener on 389: a bind sends the
 * password in clear, and nothing used the listener. The container port 3389 stays open from the load balancer, because
 * the LDAPS listener forwards plain LDAP there after ending TLS.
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

  // Every security group rule, standalone or inline, with its direction
  const rules = [
    ...resources
      .filter((r) => /SecurityGroup(Ingress|Egress)$/.test(r.Type))
      .map((r) => ({ direction: r.Type.endsWith('Ingress') ? 'ingress' : 'egress', props: r.Properties })),
    ...resources
      .filter((r) => r.Type === 'AWS::EC2::SecurityGroup')
      .flatMap((r) => [
        ...((r.Properties.SecurityGroupIngress as Resource['Properties'][]) ?? []).map((props) => ({ direction: 'ingress', props })),
        ...((r.Properties.SecurityGroupEgress as Resource['Properties'][]) ?? []).map((props) => ({ direction: 'egress', props }))
      ])
  ];
  const onPort = (port: number, direction: string) =>
    rules.filter((rule) => rule.direction === direction && [rule.props.FromPort, rule.props.ToPort].includes(port));

  test('no security group rule opens the plaintext LDAP port 389', () => {
    expect(onPort(389, 'ingress')).toHaveLength(0);
    expect(onPort(389, 'egress')).toHaveLength(0);
  });

  // The LDAPS listener ends TLS at the load balancer and forwards plain LDAP to the container port 3389. The target
  // group's own port (6636) is only the health check. Dropping the 3389 rules breaks every bind through the load balancer.
  test('the LDAPS listener has a path to the container port 3389: service registration and security group rules', () => {
    const service = resources.find((r) => r.Type === 'AWS::ECS::Service' && JSON.stringify(r.Properties).includes('LdapsTargetGroup'));
    expect(service).toBeDefined();
    const registrations = (service!.Properties.LoadBalancers as { ContainerPort: number }[]).map((lb) => lb.ContainerPort);
    expect(registrations).toEqual([3389]);
    expect(onPort(3389, 'ingress').length).toBeGreaterThanOrEqual(1);
    expect(onPort(3389, 'egress').length).toBeGreaterThanOrEqual(2);
  });

  test('there is no LdapEndpoint output or export, only LdapsEndpoint', () => {
    const outputs = Object.keys(json.Outputs ?? {});
    expect(outputs.filter((name) => /^LdapEndpoint/.test(name))).toHaveLength(0);
    expect(outputs.some((name) => /^LdapsEndpoint/.test(name))).toBe(true);
  });
});
