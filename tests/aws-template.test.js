import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

test('standalone AWS scheduler supplies timestamp and rate to all billing modules', async () => {
  const template = await readFile(new URL('../deploy/aws/template.yaml', import.meta.url), 'utf8');
  assert.match(template, /CLOUDSIGHT_AWS_RATE: !Ref MetricScheduleRate/);
  assert.match(template, /AllowedValues: \['rate\(5 minutes\)'/);
  const metrics = ['lambda-summary','api-gateway-summary','ec2-ebs-summary',
    'dynamodb-summary','cloudfront-summary','rds-summary','queueing-summary'];
  for (const type of metrics) {
    assert.ok(template.includes(`InputTemplate: '{"metricType":"${type}","scheduledAt":<scheduled>}'`), type);
  }
  assert.equal((template.match(/scheduled: "\$\.time"/g) || []).length, metrics.length);
  assert.equal((template.match(/Type: AWS::Lambda::Permission/g) || []).length, metrics.length);
});
