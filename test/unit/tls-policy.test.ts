/**
 * TLS policy of the load balancer listeners.
 *
 * A listener created without `sslPolicy` gets `ELBSecurityPolicy-2016-08`, which still allows TLS 1.0 and 1.1 and CBC
 * suites. Every HTTPS and TLS listener of the stack must name a policy that allows TLS 1.2 (restricted suites) and 1.3 only.
 */
import { synthStack } from '../__helpers__/cdk-test-utils';
import { MOCK_CONFIGS } from '../__fixtures__/mock-configs';
const TLS_POLICY = 'ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09';
describe.each([
  ['dev-test', MOCK_CONFIGS.DEV_TEST],
  ['prod', MOCK_CONFIGS.PROD]
] as const)('listener TLS policy (%s)', (environment, config) => {
  const { template } = synthStack(environment, config);
  const listeners = Object.entries(template.findResources('AWS::ElasticLoadBalancingV2::Listener'))
    .filter(([, resource]) => ['HTTPS', 'TLS'].includes((resource as { Properties: { Protocol: string } }).Properties.Protocol));
  test('the stack has its HTTPS listener (Authentik) and its TLS listener (LDAPS)', () => {
    const protocols = listeners.map(([, resource]) => (resource as { Properties: { Protocol: string } }).Properties.Protocol).sort();
    expect(protocols).toEqual(['HTTPS', 'TLS']);
  });
  test.each(listeners.map(([id]) => [id]))('%s names the TLS 1.2 and 1.3 policy with hybrid post-quantum key exchange', (id) => {
    const resource = listeners.find(([listenerId]) => listenerId === id)?.[1] as { Properties: { SslPolicy?: string } };
    expect(resource.Properties.SslPolicy).toBe(TLS_POLICY);
  });
});
