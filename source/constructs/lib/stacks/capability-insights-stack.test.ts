import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { afterAll, describe, expect, test } from 'vitest';
import { CapabilityInsightsStack } from './capability-insights-stack';

let snapshotFailed = false;

test('CloudFormation template matches snapshot', () => {
  const app = new App();
  const stack = new CapabilityInsightsStack(app, 'TestStack');
  try {
    expect(Template.fromStack(stack).toJSON()).toMatchSnapshot();
  } catch (e) {
    snapshotFailed = true;
    throw e;
  }
});

describe('API Lambda role', () => {
  const app = new App();
  const stack = new CapabilityInsightsStack(app, 'TestStack-IAM');
  const template = Template.fromStack(stack);

  test('has Organizations read access policy', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      Policies: Match.arrayWith([
        Match.objectLike({
          PolicyName: 'OrganizationsReadAccess',
          PolicyDocument: {
            Statement: [
              {
                Effect: 'Allow',
                Action: ['organizations:ListAccounts', 'organizations:DescribeOrganization'],
                Resource: '*',
              },
            ],
          },
        }),
      ]),
    });
  });

  test('has Step Functions access policy with separate statements for state machine and execution ARNs', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      Policies: Match.arrayWith([
        Match.objectLike({
          PolicyName: 'StepFunctionsAccess',
          PolicyDocument: {
            Statement: [
              Match.objectLike({
                Effect: 'Allow',
                Action: ['states:StartExecution', 'states:ListExecutions'],
              }),
              Match.objectLike({
                Effect: 'Allow',
                Action: ['states:DescribeExecution'],
              }),
            ],
          },
        }),
      ]),
    });
  });

  const apiRole = template.findResources('AWS::IAM::Role').CapabilityInsightsApiLambdaRole;
  const inlinePolicy = (name: string) =>
    apiRole.Properties.Policies.find((p: { PolicyName: string }) => p.PolicyName === name);

  test('has no AWS managed policies', () => {
    expect(apiRole.Properties.ManagedPolicyArns).toBeUndefined();
  });

  test('has the EC2 network interface actions from AWSLambdaVPCAccessExecutionRole', () => {
    expect(inlinePolicy('LambdaVpcAccess').PolicyDocument.Statement).toEqual([
      {
        Effect: 'Allow',
        Action: [
          'ec2:CreateNetworkInterface',
          'ec2:DescribeNetworkInterfaces',
          'ec2:DescribeSubnets',
          'ec2:DeleteNetworkInterface',
          'ec2:AssignPrivateIpAddresses',
          'ec2:UnassignPrivateIpAddresses',
        ],
        Resource: '*',
      },
    ]);
  });

  test('scopes logging to its own log group, with CreateLogGroup on both log group ARN forms', () => {
    const logGroupArn = (suffix: string) => ({
      'Fn::Sub': [
        'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:/aws/lambda/${FunctionName}' + suffix,
        { FunctionName: 'CapabilityInsightsApiLambda' },
      ],
    });
    expect(inlinePolicy('LambdaLogging').PolicyDocument.Statement).toEqual([
      { Effect: 'Allow', Action: ['logs:CreateLogStream', 'logs:PutLogEvents'], Resource: logGroupArn(':*') },
      { Effect: 'Allow', Action: ['logs:CreateLogGroup'], Resource: [logGroupArn(''), logGroupArn(':*')] },
    ]);
  });
});

describe('CloudWatch Logs IAM resources', () => {
  // CloudWatch Logs is moving its older log-group actions, such as
  // CreateLogGroup, DescribeLogStreams and PutRetentionPolicy, to authorize
  // only on the log group ARN without :* (scheduled for 2027-04-26). The
  // log-stream actions below keep matching log-group:NAME:*. This check reads
  // the ARNs written in the template; it doesn't resolve Fn::GetAtt or Ref.
  const logStreamActions = ['logs:CreateLogStream', 'logs:PutLogEvents', 'logs:GetLogEvents', 'logs:DeleteLogStream'];

  test('statements with other logs actions on a log-group:NAME:* ARN also list the ARN without :*', () => {
    const template = Template.fromStack(new CapabilityInsightsStack(new App(), 'TestStack-Logs'));
    const documents = [
      ...Object.values(template.findResources('AWS::IAM::Role')).flatMap(r =>
        (r.Properties.Policies ?? []).map((p: { PolicyDocument: unknown }) => p.PolicyDocument),
      ),
      ...Object.values(template.findResources('AWS::IAM::Policy')).map(p => p.Properties.PolicyDocument),
      ...Object.values(template.findResources('AWS::IAM::ManagedPolicy')).map(p => p.Properties.PolicyDocument),
    ];
    const offenders: string[] = [];
    for (const document of documents) {
      for (const statement of document.Statement) {
        const actions: string[] = [statement.Action].flat();
        if (!actions.some(a => a.startsWith('logs:') && !logStreamActions.includes(a))) continue;
        const resources = [statement.Resource].flat().map(r => JSON.stringify(r));
        for (const resource of resources) {
          // log-group:* on its own already matches both forms.
          const streamsForm =
            resource.includes(':log-group:') && resource.includes(':*"') && !resource.includes(':log-group:*"');
          if (streamsForm && !resources.includes(resource.replace(':*"', '"'))) offenders.push(resource);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

afterAll(() => {
  if (snapshotFailed) {
    console.error(
      '\n📸 Snapshot mismatch! If this change is intentional, update with:\n' +
        '   npm run test:update-snapshot --workspace=source/constructs\n',
    );
  }
});
