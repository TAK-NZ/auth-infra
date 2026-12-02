/**
 * Test suite for the Authentik DNS records: A and AAAA alias records, or one CNAME (ap-southeast-6 default)
 */
import { App, Stack } from 'aws-cdk-lib';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { Route53Authentik, authentikRecordType, CNAME_REGIONS } from '../../../lib/constructs/route53-authentik';

describe('Route53Authentik', () => {
  const build = (recordType?: 'alias' | 'cname') => {
    const stack = new Stack(new App(), 'TestStack', { env: { account: '123456789012', region: 'ap-southeast-6' } });
    const vpc = new ec2.Vpc(stack, 'Vpc', { maxAzs: 2 });
    const alb = new elbv2.ApplicationLoadBalancer(stack, 'Alb', { vpc, internetFacing: true });
    const construct = new Route53Authentik(stack, 'Route53Authentik', {
      environment: 'dev-test',
      contextConfig: { stackName: 'Test' } as any,
      network: { hostedZoneId: 'Z123456789', hostedZoneName: 'test.com', hostname: 'account', sslCertificateArn: 'arn:aws:acm:x:1:certificate/y' } as any,
      authentikLoadBalancer: alb,
      recordType,
    });
    return { construct, template: Template.fromStack(stack) };
  };

  test('alias records (A and AAAA) are the default', () => {
    const { construct, template } = build();
    template.resourceCountIs('AWS::Route53::RecordSet', 2);
    template.hasResourceProperties('AWS::Route53::RecordSet', { Type: 'A', Name: 'account.test.com.', AliasTarget: Match.anyValue() });
    template.hasResourceProperties('AWS::Route53::RecordSet', { Type: 'AAAA', Name: 'account.test.com.' });
    expect(construct.records).toHaveLength(2);
    expect(construct.authentikCnameRecord).toBeUndefined();
  });

  test('cname: one CNAME record to the DNS name of the load balancer, no alias records', () => {
    const { construct, template } = build('cname');
    template.resourceCountIs('AWS::Route53::RecordSet', 1);
    template.hasResourceProperties('AWS::Route53::RecordSet', {
      Type: 'CNAME',
      Name: 'account.test.com.',
      TTL: '60',
      ResourceRecords: [{ 'Fn::GetAtt': [Match.stringLikeRegexp('^Alb'), 'DNSName'] }],
    });
    expect(construct.records).toEqual([construct.authentikCnameRecord]);
    expect(construct.authentikARecord).toBeUndefined();
    expect(construct.authentikAAAARecord).toBeUndefined();
  });

  describe('authentikRecordType', () => {
    test('ap-southeast-6 is a CNAME region, other regions keep the alias records', () => {
      expect(CNAME_REGIONS).toContain('ap-southeast-6');
      expect(authentikRecordType(undefined, 'ap-southeast-6')).toBe('cname');
      expect(authentikRecordType(undefined, 'ap-southeast-2')).toBe('alias');
      expect(authentikRecordType(undefined, 'us-west-2')).toBe('alias');
      expect(authentikRecordType('', 'us-west-2')).toBe('alias');
    });
    test('the setting wins in every region', () => {
      expect(authentikRecordType('alias', 'ap-southeast-6')).toBe('alias');
      expect(authentikRecordType('cname', 'us-west-2')).toBe('cname');
    });
    test('another value is refused', () => {
      expect(() => authentikRecordType('A', 'us-west-2')).toThrow(/alias.*cname/);
    });
  });
});
