import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  CloudFrontClient,
  CreateKeyValueStoreCommand,
  CreateOriginAccessControlCommand,
  DescribeKeyValueStoreCommand as DescribeCfKvsCommand,
  GetDistributionConfigCommand,
  ListOriginAccessControlsCommand,
  UpdateDistributionCommand,
  DescribeFunctionCommand as DescribeCfFunctionCommand,
  CreateFunctionCommand as CreateCfFunctionCommand,
  GetFunctionCommand as GetCfFunctionCommand,
  UpdateFunctionCommand as UpdateCfFunctionCommand,
  PublishFunctionCommand as PublishCfFunctionCommand,
} from '@aws-sdk/client-cloudfront';
import {
  CloudFrontKeyValueStoreClient,
  DescribeKeyValueStoreCommand as DescribeKvsDataCommand,
  PutKeyCommand,
  DeleteKeyCommand,
} from '@aws-sdk/client-cloudfront-keyvaluestore';
import {
  LambdaClient,
  GetFunctionCommand,
  CreateFunctionCommand,
  GetFunctionUrlConfigCommand,
  CreateFunctionUrlConfigCommand,
  AddPermissionCommand,
} from '@aws-sdk/client-lambda';
import { IAMClient, GetRoleCommand } from '@aws-sdk/client-iam';
import { loadConfig } from './config.js';
import { Deployer } from './deployer.js';

describe('deployer (Direct AWS SDK)', () => {
  test('plan calculates specs and packaging without remote calls', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-plan-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  lambda: {
    FunctionName: 'test-sdk-app',
    Runtime: 'nodejs24.x',
    MemorySize: 1024,
    Timeout: 45,
    Environment: {
      Variables: {
        STAGE: 'production',
      },
    },
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      const pkgRes = await deployer.plan();

      assert.equal(pkgRes.fileCount, 1);
      assert.equal(pkgRes.sha256.length, 64);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('apply with dry-run simulates AWS SDK deployment', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-dry-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1', 'us-east-1'],
  lambda: {
    FunctionName: 'dryrun-test',
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      const res = await deployer.apply(true);

      assert.equal(res.isDryRun, true);
      assert.equal(res.functionName, 'dryrun-test');
      assert.equal(typeof res.endpoints['ap-northeast-1'], 'string');
      assert.equal(typeof res.endpoints['us-east-1'], 'string');
      assert.equal(typeof res.globalEndpoint, 'string');
      assert.equal(res.globalEndpoint?.includes('global.on.aws'), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('apply with cloudfront configuration simulates OAC setup', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-dry-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: {
    FunctionName: 'cf-dryrun-app',
  },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
    OAC: true,
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const config = await loadConfig(cfgPath);
      assert.equal(config.cloudfront?.oac, true);
      assert.equal(config.cloudfront?.OAC, true);
      assert.equal(config.cloudfront?.distributionArns.length, 1);
      assert.equal(config.cloudfront?.DistributionArns.length, 1);

      const deployer = new Deployer(config);
      const res = await deployer.apply(true);

      assert.equal(res.isDryRun, true);
      assert.equal(res.functionName, 'cf-dryrun-app');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('apply with subdomain routing displays preview url in dry run', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-sub-dry-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: {
    FunctionName: 'preview-pr-app',
  },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
    SubdomainRouting: {
      Domain: 'preview.example.com',
    },
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const config = await loadConfig(cfgPath, { subdomain: '99' });
      assert.equal(config.cloudfront?.subdomainRouting?.subdomain, '99');
      assert.equal(
        config.cloudfront?.subdomainRouting?.previewUrl,
        'https://99.preview.example.com'
      );

      const deployer = new Deployer(config);
      assert.equal(deployer.getRoleName(), 'preview-pr-app-execution-role-99');

      const res = await deployer.apply(true);

      assert.equal(res.isDryRun, true);
      assert.equal(res.functionName, 'preview-pr-app-99');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('uses user-specified IAM execution role when provided in lambda.Role', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-role-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  lambda: {
    FunctionName: 'custom-role-app',
    Role: 'arn:aws:iam::123456789012:role/MyPreCreatedRole',
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      const roleArn = await deployer.ensureExecutionRole();

      assert.equal(roleArn, 'arn:aws:iam::123456789012:role/MyPreCreatedRole');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('ensureCloudFrontOac reuses existing Lambda OAC across paginated ListOriginAccessControls results', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-oac-reuse-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(cfgPath, `export default { lambda: { FunctionName: 'oac-reuse-app' } };`, 'utf-8');
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const sentCommands: any[] = [];
      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        sentCommands.push(cmd);
        if (cmd instanceof ListOriginAccessControlsCommand) {
          if (!cmd.input.Marker) {
            return {
              OriginAccessControlList: {
                IsTruncated: true,
                NextMarker: 'page-2',
                Quantity: 1,
                Items: [
                  {
                    Id: 'ES3OAC',
                    Name: 'some-s3-oac',
                    OriginAccessControlOriginType: 's3',
                    SigningBehavior: 'always',
                    SigningProtocol: 'sigv4',
                  },
                ],
              },
            };
          }
          return {
            OriginAccessControlList: {
              IsTruncated: false,
              Quantity: 1,
              Items: [
                {
                  Id: 'EOACEXISTING999',
                  Name: 'lwf-lambda-oac',
                  OriginAccessControlOriginType: 'lambda',
                  SigningBehavior: 'always',
                  SigningProtocol: 'sigv4',
                },
              ],
            },
          };
        }
        throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      const oacId = await deployer.ensureCloudFrontOac();
      assert.equal(oacId, 'EOACEXISTING999');
      assert.equal(
        sentCommands.some((c) => c instanceof CreateOriginAccessControlCommand),
        false,
        'Should reuse existing OAC without calling CreateOriginAccessControlCommand'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('buildSubdomainRouterFunctionCode routes KVS hits via cf.updateRequestOrigin and falls back on miss', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-router-js-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(cfgPath, `export default { lambda: { FunctionName: 'router-js-app' } };`, 'utf-8');
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      const code = deployer.buildSubdomainRouterFunctionCode();

      assert.equal(code.startsWith("import cf from 'cloudfront';"), true);

      // Evaluate generated handler with a mocked CloudFront Functions 2.0 `cf` module
      const bodyWithoutImport = code.replace(/^import cf from 'cloudfront';\s*/, '');
      const createHandler = new Function('cf', `${bodyWithoutImport}\nreturn handler;`);

      const kvsData = new Map<string, string>([
        ['42', JSON.stringify({ domain: 'abc.lambda-url.ap-northeast-1.on.aws', oac: true, timeout: 30 })],
        ['no-oac', JSON.stringify({ domain: 'pub.lambda-url.ap-northeast-1.on.aws', oac: false, timeout: 15 })],
        ['plain', 'plain.lambda-url.ap-northeast-1.on.aws'],
      ]);

      let lastOriginUpdate: any = null;
      const mockCf = {
        kvs: () => ({
          get: async (key: string) => {
            if (!kvsData.has(key)) {
              const err: any = new Error('KeyNotFound');
              err.name = 'KeyNotFound';
              throw err;
            }
            return kvsData.get(key);
          },
        }),
        updateRequestOrigin: (opts: any) => {
          lastOriginUpdate = opts;
        },
      };

      const handler = createHandler(mockCf);

      // 1. OAC enabled JSON entry
      const req1 = { headers: { host: { value: '42.preview.example.com' } } };
      const res1 = await handler({ request: req1 });
      assert.equal(res1, req1);
      assert.deepEqual(lastOriginUpdate, {
        domainName: 'abc.lambda-url.ap-northeast-1.on.aws',
        customOriginConfig: {
          port: 443,
          protocol: 'https',
          sslProtocols: ['TLSv1.2'],
        },
        timeouts: {
          readTimeout: 30,
          keepAliveTimeout: 5,
        },
        customHeaders: {
          'x-lwf-routed-subdomain': '42',
        },
        originAccessControlConfig: {
          enabled: true,
          signingBehavior: 'always',
          signingProtocol: 'sigv4',
          originType: 'lambda',
        },
      });

      // 2. OAC disabled JSON entry
      lastOriginUpdate = null;
      const req2 = { headers: { host: { value: 'no-oac.preview.example.com' } } };
      await handler({ request: req2 });
      assert.equal(lastOriginUpdate?.domainName, 'pub.lambda-url.ap-northeast-1.on.aws');
      assert.deepEqual(lastOriginUpdate?.originAccessControlConfig, { enabled: false });
      assert.equal(lastOriginUpdate?.timeouts?.readTimeout, 15);

      // 3. Plain domain string entry (defaults OAC to enabled)
      lastOriginUpdate = null;
      const req3 = { headers: { host: { value: 'plain.preview.example.com' } } };
      await handler({ request: req3 });
      assert.equal(lastOriginUpdate?.domainName, 'plain.lambda-url.ap-northeast-1.on.aws');
      assert.equal(lastOriginUpdate?.originAccessControlConfig?.enabled, true);
      assert.equal(lastOriginUpdate?.originAccessControlConfig?.originType, 'lambda');

      // 4. KVS miss falls back to default origin without calling updateRequestOrigin
      lastOriginUpdate = null;
      const req4 = { headers: { host: { value: 'unknown.preview.example.com' } } };
      const res4 = await handler({ request: req4 });
      assert.equal(res4, req4);
      assert.equal(lastOriginUpdate, null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('syncCloudFrontSubdomainRouting auto-provisions KVS and router function without mutating Origins', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-kvs-first-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: {
    FunctionName: 'kvs-preview-app',
    Timeout: 45,
  },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
    SubdomainRouting: {
      Domain: 'preview.example.com',
    },
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const kvsArn = 'arn:aws:cloudfront::123456789012:key-value-store/kvs-first-id';
      const fnArn = 'arn:aws:cloudfront::123456789012:function/lwf-subdomain-router-e1pdk09eskhj';
      const originalOrigins = [{ Id: 'tf-s3-origin', DomainName: 'my-bucket.s3.amazonaws.com' }];

      const cfCommands: any[] = [];
      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        cfCommands.push(cmd);
        if (cmd instanceof DescribeCfKvsCommand) {
          const err: any = new Error('Not found');
          err.name = 'EntityNotFound';
          throw err;
        }
        if (cmd instanceof CreateKeyValueStoreCommand) {
          return {
            ETag: 'KVS-ETAG-1',
            KeyValueStore: { Name: cmd.input.Name, ARN: kvsArn, Status: 'READY' },
          };
        }
        if (cmd instanceof DescribeCfFunctionCommand) {
          const err: any = new Error('Not found');
          err.name = 'NoSuchFunctionExists';
          throw err;
        }
        if (cmd instanceof CreateCfFunctionCommand) {
          assert.equal(cmd.input.FunctionConfig?.Runtime, 'cloudfront-js-2.0');
          assert.deepEqual(cmd.input.FunctionConfig?.KeyValueStoreAssociations, {
            Quantity: 1,
            Items: [{ KeyValueStoreARN: kvsArn }],
          });
          return {
            ETag: 'FN-ETAG-1',
            FunctionSummary: { FunctionMetadata: { FunctionARN: fnArn } },
          };
        }
        if (cmd instanceof PublishCfFunctionCommand) {
          return {
            FunctionSummary: { FunctionMetadata: { FunctionARN: fnArn } },
          };
        }
        if (cmd instanceof GetDistributionConfigCommand) {
          return {
            ETag: 'DIST-ETAG-1',
            DistributionConfig: {
              Origins: { Quantity: 1, Items: originalOrigins.map((o) => ({ ...o })) },
              DefaultCacheBehavior: {
                FunctionAssociations: { Quantity: 0, Items: [] },
              },
            },
          };
        }
        if (cmd instanceof UpdateDistributionCommand) {
          return {};
        }
        throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
      });

      const kvsCommands: any[] = [];
      t.mock.method(CloudFrontKeyValueStoreClient.prototype, 'send', async (cmd: any) => {
        kvsCommands.push(cmd);
        if (cmd instanceof DescribeKvsDataCommand) {
          return { ETag: 'DATA-ETAG-1' };
        }
        if (cmd instanceof PutKeyCommand) {
          return { ETag: 'DATA-ETAG-2' };
        }
        throw new Error(`Unexpected KVS command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath, { subdomain: '42' });
      const deployer = new Deployer(config);
      await deployer.syncCloudFrontSubdomainRouting(
        'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
        'https://abc123.lambda-url.ap-northeast-1.on.aws/'
      );

      // Must NOT create OAC resources or mutate Origins
      assert.equal(cfCommands.some((c) => c instanceof CreateOriginAccessControlCommand), false);
      const updateDistCmd = cfCommands.find(
        (c) => c instanceof UpdateDistributionCommand
      ) as UpdateDistributionCommand | undefined;
      assert.ok(updateDistCmd, 'Expected UpdateDistributionCommand on first-time function attach');
      assert.deepEqual(updateDistCmd.input.DistributionConfig?.Origins?.Items, originalOrigins);
      assert.deepEqual(
        updateDistCmd.input.DistributionConfig?.DefaultCacheBehavior?.FunctionAssociations,
        {
          Quantity: 1,
          Items: [{ EventType: 'viewer-request', FunctionARN: fnArn }],
        }
      );

      // Must write route entry to KVS
      const putCmd = kvsCommands.find((c) => c instanceof PutKeyCommand) as PutKeyCommand | undefined;
      assert.ok(putCmd);
      assert.equal(putCmd.input.KvsARN, kvsArn);
      assert.equal(putCmd.input.Key, '42');
      assert.deepEqual(JSON.parse(putCmd.input.Value || '{}'), {
        domain: 'abc123.lambda-url.ap-northeast-1.on.aws',
        oac: true,
        timeout: 45,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('syncCloudFrontSubdomainRouting skips UpdateDistribution and UpdateFunction when already configured', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-kvs-idemp-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: { FunctionName: 'kvs-idemp-app' },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
    SubdomainRouting: { Domain: 'preview.example.com' },
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const config = await loadConfig(cfgPath, { subdomain: '43' });
      const deployer = new Deployer(config);
      const expectedCode = Buffer.from(deployer.buildSubdomainRouterFunctionCode());
      const kvsArn = 'arn:aws:cloudfront::123456789012:key-value-store/kvs-existing-id';
      const fnArn = 'arn:aws:cloudfront::123456789012:function/lwf-subdomain-router-e1pdk09eskhj';

      const cfCommands: any[] = [];
      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        cfCommands.push(cmd);
        if (cmd instanceof DescribeCfKvsCommand) {
          return { ETag: 'KVS-E1', KeyValueStore: { Name: cmd.input.Name, ARN: kvsArn, Status: 'READY' } };
        }
        if (cmd instanceof DescribeCfFunctionCommand) {
          return {
            ETag: 'FN-E1',
            FunctionSummary: {
              FunctionConfig: {
                Runtime: 'cloudfront-js-2.0',
                KeyValueStoreAssociations: { Quantity: 1, Items: [{ KeyValueStoreARN: kvsArn }] },
              },
              FunctionMetadata: { FunctionARN: fnArn },
            },
          };
        }
        if (cmd instanceof GetCfFunctionCommand) {
          return { FunctionCode: expectedCode };
        }
        if (cmd instanceof GetDistributionConfigCommand) {
          return {
            ETag: 'DIST-E1',
            DistributionConfig: {
              Origins: { Quantity: 1, Items: [{ Id: 'tf-origin', DomainName: 'example.com' }] },
              DefaultCacheBehavior: {
                FunctionAssociations: {
                  Quantity: 1,
                  Items: [{ EventType: 'viewer-request', FunctionARN: fnArn }],
                },
              },
            },
          };
        }
        throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
      });

      const kvsCommands: any[] = [];
      t.mock.method(CloudFrontKeyValueStoreClient.prototype, 'send', async (cmd: any) => {
        kvsCommands.push(cmd);
        if (cmd instanceof DescribeKvsDataCommand) return { ETag: 'D-E1' };
        if (cmd instanceof PutKeyCommand) return { ETag: 'D-E2' };
        throw new Error(`Unexpected KVS command: ${cmd.constructor.name}`);
      });

      await deployer.syncCloudFrontSubdomainRouting(
        'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
        'https://second.lambda-url.ap-northeast-1.on.aws/'
      );

      assert.equal(cfCommands.some((c) => c instanceof UpdateDistributionCommand), false);
      assert.equal(cfCommands.some((c) => c instanceof UpdateCfFunctionCommand), false);
      assert.equal(cfCommands.some((c) => c instanceof PublishCfFunctionCommand), false);
      assert.equal(kvsCommands.some((c) => c instanceof PutKeyCommand), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('syncCloudFrontSubdomainRouting rejects when a different viewer-request function is already attached', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-kvs-conflict-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: { FunctionName: 'kvs-conflict-app' },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
    SubdomainRouting: { Domain: 'preview.example.com' },
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const config = await loadConfig(cfgPath, { subdomain: '44' });
      const deployer = new Deployer(config);
      const expectedCode = Buffer.from(deployer.buildSubdomainRouterFunctionCode());
      const kvsArn = 'arn:aws:cloudfront::123456789012:key-value-store/kvs-c-id';
      const fnArn = 'arn:aws:cloudfront::123456789012:function/lwf-subdomain-router-e1pdk09eskhj';

      const cfCommands: any[] = [];
      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        cfCommands.push(cmd);
        if (cmd instanceof DescribeCfKvsCommand) {
          return { ETag: 'KVS-E1', KeyValueStore: { Name: cmd.input.Name, ARN: kvsArn, Status: 'READY' } };
        }
        if (cmd instanceof DescribeCfFunctionCommand) {
          return {
            ETag: 'FN-E1',
            FunctionSummary: {
              FunctionConfig: {
                Runtime: 'cloudfront-js-2.0',
                KeyValueStoreAssociations: { Quantity: 1, Items: [{ KeyValueStoreARN: kvsArn }] },
              },
              FunctionMetadata: { FunctionARN: fnArn },
            },
          };
        }
        if (cmd instanceof GetCfFunctionCommand) {
          return { FunctionCode: expectedCode };
        }
        if (cmd instanceof GetDistributionConfigCommand) {
          return {
            ETag: 'DIST-E1',
            DistributionConfig: {
              Origins: { Quantity: 1, Items: [{ Id: 'tf-origin', DomainName: 'example.com' }] },
              DefaultCacheBehavior: {
                FunctionAssociations: {
                  Quantity: 1,
                  Items: [
                    {
                      EventType: 'viewer-request',
                      FunctionARN: 'arn:aws:cloudfront::123456789012:function/existing-auth-fn',
                    },
                  ],
                },
              },
            },
          };
        }
        throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
      });

      await assert.rejects(
        async () =>
          await deployer.syncCloudFrontSubdomainRouting(
            'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
            'https://c.lambda-url.ap-northeast-1.on.aws/'
          ),
        /KeyValueStoreArn/
      );
      assert.equal(cfCommands.some((c) => c instanceof UpdateDistributionCommand), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('syncCloudFrontSubdomainRouting only updates KVS when KeyValueStoreArn is explicitly configured', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-kvs-explicit-'));
    try {
      const explicitKvsArn = 'arn:aws:cloudfront::123456789012:key-value-store/tf-managed-kvs';
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: { FunctionName: 'kvs-explicit-app' },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
    OAC: false,
    SubdomainRouting: {
      Domain: 'preview.example.com',
      KeyValueStoreArn: '${explicitKvsArn}',
    },
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        throw new Error(`CloudFront control plane should not be called, got: ${cmd.constructor.name}`);
      });

      const kvsCommands: any[] = [];
      t.mock.method(CloudFrontKeyValueStoreClient.prototype, 'send', async (cmd: any) => {
        kvsCommands.push(cmd);
        if (cmd instanceof DescribeKvsDataCommand) return { ETag: 'TF-ETAG-1' };
        if (cmd instanceof PutKeyCommand) return { ETag: 'TF-ETAG-2' };
        throw new Error(`Unexpected KVS command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath, { subdomain: 'feat-auth' });
      const deployer = new Deployer(config);
      await deployer.syncCloudFrontSubdomainRouting(
        'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
        'https://explicit.lambda-url.ap-northeast-1.on.aws/'
      );

      const putCmd = kvsCommands.find((c) => c instanceof PutKeyCommand) as PutKeyCommand | undefined;
      assert.ok(putCmd);
      assert.equal(putCmd.input.KvsARN, explicitKvsArn);
      assert.equal(putCmd.input.Key, 'feat-auth');
      assert.deepEqual(JSON.parse(putCmd.input.Value || '{}'), {
        domain: 'explicit.lambda-url.ap-northeast-1.on.aws',
        oac: false,
        timeout: 30,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('cleanupCloudFrontSubdomainRouting deletes KVS key without touching CloudFront Distribution', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-kvs-cleanup-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: { FunctionName: 'kvs-clean-app' },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
    SubdomainRouting: { Domain: 'preview.example.com' },
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const kvsArn = 'arn:aws:cloudfront::123456789012:key-value-store/kvs-clean-id';
      const cfCommands: any[] = [];
      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        cfCommands.push(cmd);
        if (cmd instanceof DescribeCfKvsCommand) {
          return { ETag: 'KVS-E', KeyValueStore: { Name: cmd.input.Name, ARN: kvsArn, Status: 'READY' } };
        }
        throw new Error(`Unexpected CloudFront command during cleanup: ${cmd.constructor.name}`);
      });

      const deletedKeys: string[] = [];
      t.mock.method(CloudFrontKeyValueStoreClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof DescribeKvsDataCommand) return { ETag: 'DEL-E1' };
        if (cmd instanceof DeleteKeyCommand) {
          deletedKeys.push(cmd.input.Key || '');
          return { ETag: 'DEL-E2' };
        }
        throw new Error(`Unexpected KVS command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath, { subdomain: '42' });
      const deployer = new Deployer(config);
      await deployer.cleanupCloudFrontSubdomainRouting(
        'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT'
      );

      assert.deepEqual(deletedKeys, ['42']);
      assert.equal(cfCommands.some((c) => c instanceof GetDistributionConfigCommand), false);
      assert.equal(cfCommands.some((c) => c instanceof UpdateDistributionCommand), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('cleanupCloudFrontSubdomainRouting succeeds gracefully when KVS does not exist', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-kvs-clean-missing-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: { FunctionName: 'kvs-missing-app' },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
    SubdomainRouting: { Domain: 'preview.example.com' },
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof DescribeCfKvsCommand) {
          const err: any = new Error('Entity not found');
          err.name = 'EntityNotFound';
          throw err;
        }
        throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath, { subdomain: '42' });
      const deployer = new Deployer(config);
      await deployer.cleanupCloudFrontSubdomainRouting(
        'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('apply attaches created OAC to matching distribution origin even without SubdomainRouting', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-oac-nosub-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: {
    FunctionName: 'cf-nosub-app',
  },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      t.mock.method(IAMClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof GetRoleCommand) {
          return { Role: { Arn: 'arn:aws:iam::123456789012:role/cf-nosub-app-execution-role' } };
        }
        throw new Error(`Unexpected IAM command: ${cmd.constructor.name}`);
      });

      t.mock.method(LambdaClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof GetFunctionCommand || cmd instanceof GetFunctionUrlConfigCommand) {
          const err: any = new Error('Not found');
          err.name = 'ResourceNotFoundException';
          throw err;
        }
        if (cmd instanceof CreateFunctionCommand) {
          return { RevisionId: 'rev-1' };
        }
        if (cmd instanceof CreateFunctionUrlConfigCommand) {
          return { FunctionUrl: 'https://fn123.lambda-url.ap-northeast-1.on.aws/' };
        }
        if (cmd instanceof AddPermissionCommand) {
          return {};
        }
        throw new Error(`Unexpected Lambda command: ${cmd.constructor.name}`);
      });

      const cfCommands: any[] = [];
      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        cfCommands.push(cmd);
        if (cmd instanceof ListOriginAccessControlsCommand) {
          return { OriginAccessControlList: { IsTruncated: false, Items: [], Quantity: 0 } };
        }
        if (cmd instanceof CreateOriginAccessControlCommand) {
          return {
            OriginAccessControl: {
              Id: 'EOACNOSUB456',
              OriginAccessControlConfig: cmd.input.OriginAccessControlConfig,
            },
          };
        }
        if (cmd instanceof GetDistributionConfigCommand) {
          return {
            ETag: 'ETAG-NOSUB',
            DistributionConfig: {
              Origins: {
                Quantity: 1,
                Items: [
                  {
                    Id: 'my-lambda-origin',
                    DomainName: 'fn123.lambda-url.ap-northeast-1.on.aws',
                    OriginAccessControlId: '',
                  },
                ],
              },
            },
          };
        }
        if (cmd instanceof UpdateDistributionCommand) {
          return {};
        }
        throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      await deployer.apply(false);

      const createOacCmd = cfCommands.find(
        (c) => c instanceof CreateOriginAccessControlCommand
      ) as CreateOriginAccessControlCommand | undefined;
      assert.ok(createOacCmd, 'Expected OAC to be created when CloudFront OAC is enabled');

      const updateDistCmd = cfCommands.find(
        (c) => c instanceof UpdateDistributionCommand
      ) as UpdateDistributionCommand | undefined;
      assert.ok(updateDistCmd, 'Expected distribution origin to be updated with OriginAccessControlId');
      assert.equal(
        updateDistCmd.input.DistributionConfig?.Origins?.Items?.[0]?.OriginAccessControlId,
        'EOACNOSUB456'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('deployToRegion grants public Function URL permission when CloudFront OAC is false and AuthType is NONE', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-oac-false-perm-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: {
    FunctionName: 'cf-public-url-app',
  },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
    OAC: false,
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const lambdaCommands: any[] = [];
      t.mock.method(LambdaClient.prototype, 'send', async (cmd: any) => {
        lambdaCommands.push(cmd);
        if (cmd instanceof GetFunctionCommand || cmd instanceof GetFunctionUrlConfigCommand) {
          const err: any = new Error('Not found');
          err.name = 'ResourceNotFoundException';
          throw err;
        }
        if (cmd instanceof CreateFunctionCommand) {
          return { RevisionId: 'rev-1' };
        }
        if (cmd instanceof CreateFunctionUrlConfigCommand) {
          return { FunctionUrl: 'https://pub.lambda-url.ap-northeast-1.on.aws/' };
        }
        if (cmd instanceof AddPermissionCommand) {
          return {};
        }
        throw new Error(`Unexpected Lambda command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      await deployer.deployToRegion(
        'ap-northeast-1',
        'arn:aws:iam::123456789012:role/test-role',
        Buffer.from('zip')
      );

      const urlCmd = lambdaCommands.find(
        (c) => c instanceof CreateFunctionUrlConfigCommand
      ) as CreateFunctionUrlConfigCommand | undefined;
      assert.equal(urlCmd?.input.AuthType, 'NONE');

      const permCmd = lambdaCommands.find(
        (c) => c instanceof AddPermissionCommand
      ) as AddPermissionCommand | undefined;
      assert.ok(permCmd, 'Expected AddPermissionCommand to be called');
      assert.equal(permCmd.input.Principal, '*');
      assert.equal(permCmd.input.FunctionUrlAuthType, 'NONE');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('ensureCloudFrontOac recovers from OriginAccessControlAlreadyExists race condition', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-oac-race-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `export default { lambda: { FunctionName: 'race-app' } };`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      let listCalls = 0;
      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof ListOriginAccessControlsCommand) {
          listCalls++;
          if (listCalls === 1) {
            return { OriginAccessControlList: { IsTruncated: false, Items: [], Quantity: 0 } };
          }
          return {
            OriginAccessControlList: {
              IsTruncated: false,
              Quantity: 1,
              Items: [
                {
                  Id: 'EOACRACED777',
                  Name: 'lwf-lambda-oac',
                  OriginAccessControlOriginType: 'lambda',
                  SigningBehavior: 'always',
                  SigningProtocol: 'sigv4',
                },
              ],
            },
          };
        }
        if (cmd instanceof CreateOriginAccessControlCommand) {
          const err: any = new Error('OAC already exists');
          err.name = 'OriginAccessControlAlreadyExists';
          throw err;
        }
        throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      const oacId = await deployer.ensureCloudFrontOac();
      assert.equal(oacId, 'EOACRACED777');
      assert.equal(listCalls, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('ensureCloudFrontOac rejects conflicting OAC with non-lambda origin type', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-oac-conflict-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `export default { lambda: { FunctionName: 'conflict-app' } };`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof ListOriginAccessControlsCommand) {
          return {
            OriginAccessControlList: {
              IsTruncated: false,
              Quantity: 1,
              Items: [
                {
                  Id: 'ES3CONFLICT',
                  Name: 'lwf-lambda-oac',
                  OriginAccessControlOriginType: 's3',
                  SigningBehavior: 'always',
                  SigningProtocol: 'sigv4',
                },
              ],
            },
          };
        }
        throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      await assert.rejects(
        async () => await deployer.ensureCloudFrontOac(),
        /instead of 'lambda'/
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('syncCloudFrontOac preserves existing OriginAccessControlId without updating distribution', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-oac-preserve-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  lambda: { FunctionName: 'preserve-oac-app' },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const cfCommands: any[] = [];
      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        cfCommands.push(cmd);
        if (cmd instanceof GetDistributionConfigCommand) {
          return {
            ETag: 'ETAG-PRESERVE',
            DistributionConfig: {
              Origins: {
                Quantity: 1,
                Items: [
                  {
                    Id: 'my-lambda-origin',
                    DomainName: 'fn999.lambda-url.ap-northeast-1.on.aws',
                    OriginAccessControlId: 'ECUSTOMOAC111',
                  },
                ],
              },
            },
          };
        }
        throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      await deployer.syncCloudFrontOac(
        'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
        ['https://fn999.lambda-url.ap-northeast-1.on.aws/'],
        'EOACDEFAULT222'
      );

      assert.equal(
        cfCommands.some((c) => c instanceof UpdateDistributionCommand),
        false,
        'Should not overwrite existing OriginAccessControlId'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('ensureCloudFrontKvs returns existing READY KVS ARN without creating a new store', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-kvs-existing-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(cfgPath, `export default { lambda: { FunctionName: 'kvs-exist' } };`, 'utf-8');
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const expectedArn = 'arn:aws:cloudfront::123456789012:key-value-store/existing-kvs-id';
      const cfCommands: any[] = [];
      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        cfCommands.push(cmd);
        if (cmd instanceof DescribeCfKvsCommand) {
          assert.equal(cmd.input.Name, 'lwf-routes-e1pdk09eskhj');
          return {
            ETag: 'ETAG-1',
            KeyValueStore: {
              Name: 'lwf-routes-e1pdk09eskhj',
              ARN: expectedArn,
              Status: 'READY',
            },
          };
        }
        throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      assert.equal(deployer.getKvsName('E1PDK09ESKHJWT'), 'lwf-routes-e1pdk09eskhj');
      const arn = await deployer.ensureCloudFrontKvs('E1PDK09ESKHJWT');
      assert.equal(arn, expectedArn);
      assert.equal(cfCommands.some((c) => c instanceof CreateKeyValueStoreCommand), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('ensureCloudFrontKvs creates KVS when missing and polls until READY', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-kvs-create-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(cfgPath, `export default { lambda: { FunctionName: 'kvs-create' } };`, 'utf-8');
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const expectedArn = 'arn:aws:cloudfront::123456789012:key-value-store/new-kvs-id';
      let describeCalls = 0;
      const cfCommands: any[] = [];
      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        cfCommands.push(cmd);
        if (cmd instanceof DescribeCfKvsCommand) {
          describeCalls++;
          if (describeCalls === 1) {
            const err: any = new Error('KVS not found');
            err.name = 'EntityNotFound';
            throw err;
          }
          if (describeCalls === 2) {
            return {
              ETag: 'ETAG-PROV',
              KeyValueStore: {
                Name: cmd.input.Name,
                ARN: expectedArn,
                Status: 'PROVISIONING',
              },
            };
          }
          return {
            ETag: 'ETAG-READY',
            KeyValueStore: {
              Name: cmd.input.Name,
              ARN: expectedArn,
              Status: 'READY',
            },
          };
        }
        if (cmd instanceof CreateKeyValueStoreCommand) {
          assert.equal(cmd.input.Name, 'lwf-routes-e1pdk09eskhj');
          return {
            ETag: 'ETAG-INIT',
            KeyValueStore: {
              Name: cmd.input.Name,
              ARN: expectedArn,
              Status: 'PROVISIONING',
            },
          };
        }
        throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      (deployer as any).sleep = async () => {};

      const arn = await deployer.ensureCloudFrontKvs('E1PDK09ESKHJWT');
      assert.equal(arn, expectedArn);
      assert.equal(describeCalls, 3);
      assert.equal(cfCommands.some((c) => c instanceof CreateKeyValueStoreCommand), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('ensureCloudFrontKvs recovers from EntityAlreadyExists race condition', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-kvs-race-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(cfgPath, `export default { lambda: { FunctionName: 'kvs-race' } };`, 'utf-8');
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const expectedArn = 'arn:aws:cloudfront::123456789012:key-value-store/raced-kvs-id';
      let describeCalls = 0;
      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof DescribeCfKvsCommand) {
          describeCalls++;
          if (describeCalls === 1) {
            const err: any = new Error('Not found');
            err.name = 'ResourceNotFoundException';
            throw err;
          }
          return {
            ETag: 'ETAG-RACED',
            KeyValueStore: {
              Name: cmd.input.Name,
              ARN: expectedArn,
              Status: 'READY',
            },
          };
        }
        if (cmd instanceof CreateKeyValueStoreCommand) {
          const err: any = new Error('Already exists');
          err.name = 'EntityAlreadyExists';
          throw err;
        }
        throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      const arn = await deployer.ensureCloudFrontKvs('E1PDK09ESKHJWT');
      assert.equal(arn, expectedArn);
      assert.equal(describeCalls, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('upsertSubdomainRouteInKvs writes route JSON and retries on ConflictException', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-kvs-put-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(cfgPath, `export default { lambda: { FunctionName: 'kvs-put' } };`, 'utf-8');
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const kvsArn = 'arn:aws:cloudfront::123456789012:key-value-store/kvs-put-id';
      let describeCalls = 0;
      let putCalls = 0;
      const putCommands: PutKeyCommand[] = [];

      t.mock.method(CloudFrontKeyValueStoreClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof DescribeKvsDataCommand) {
          describeCalls++;
          return { ETag: `ETAG-V${describeCalls}` };
        }
        if (cmd instanceof PutKeyCommand) {
          putCalls++;
          putCommands.push(cmd);
          if (putCalls === 1) {
            const err: any = new Error('ETag mismatch');
            err.name = 'ConflictException';
            throw err;
          }
          return { ETag: 'ETAG-V3' };
        }
        throw new Error(`Unexpected KVS command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      await deployer.upsertSubdomainRouteInKvs(kvsArn, '42', {
        domain: 'abc123.lambda-url.ap-northeast-1.on.aws',
        oac: true,
        timeout: 30,
      });

      assert.equal(describeCalls, 2);
      assert.equal(putCalls, 2);
      assert.equal(putCommands[0].input.IfMatch, 'ETAG-V1');
      assert.equal(putCommands[1].input.IfMatch, 'ETAG-V2');
      assert.equal(putCommands[1].input.KvsARN, kvsArn);
      assert.equal(putCommands[1].input.Key, '42');
      assert.deepEqual(JSON.parse(putCommands[1].input.Value || '{}'), {
        domain: 'abc123.lambda-url.ap-northeast-1.on.aws',
        oac: true,
        timeout: 30,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('deleteSubdomainRouteFromKvs retries on ConflictException and ignores ResourceNotFoundException', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-kvs-del-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(cfgPath, `export default { lambda: { FunctionName: 'kvs-del' } };`, 'utf-8');
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const kvsArn = 'arn:aws:cloudfront::123456789012:key-value-store/kvs-del-id';
      let describeCalls = 0;
      let deleteCalls = 0;

      t.mock.method(CloudFrontKeyValueStoreClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof DescribeKvsDataCommand) {
          describeCalls++;
          return { ETag: `ETAG-DEL-${describeCalls}` };
        }
        if (cmd instanceof DeleteKeyCommand) {
          deleteCalls++;
          if (deleteCalls === 1) {
            const err: any = new Error('Conflict');
            err.name = 'ConflictException';
            throw err;
          }
          if (deleteCalls === 2) {
            assert.equal(cmd.input.IfMatch, 'ETAG-DEL-2');
            assert.equal(cmd.input.Key, '42');
            const err: any = new Error('Key not found');
            err.name = 'ResourceNotFoundException';
            throw err;
          }
          return { ETag: 'ETAG-DEL-3' };
        }
        throw new Error(`Unexpected KVS command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      await deployer.deleteSubdomainRouteFromKvs(kvsArn, '42');

      assert.equal(describeCalls, 2);
      assert.equal(deleteCalls, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('buildSubdomainRouterFunctionCode strips incoming x-lwf-routed-subdomain header before updateRequestOrigin and on fallback', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-router-hdr-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(cfgPath, `export default { lambda: { FunctionName: 'router-hdr' } };`, 'utf-8');
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      const code = deployer.buildSubdomainRouterFunctionCode();
      const bodyWithoutImport = code.replace(/^import cf from 'cloudfront';\s*/, '');
      const createHandler = new Function('cf', `${bodyWithoutImport}\nreturn handler;`);

      const kvsData = new Map<string, string>([
        ['42', JSON.stringify({ domain: 'abc.lambda-url.ap-northeast-1.on.aws', oac: true, timeout: 30 })],
      ]);
      let headerPresentAtUpdateCall = false;
      let currentReq: any = null;
      const mockCf = {
        kvs: () => ({
          get: async (key: string) => {
            if (!kvsData.has(key)) throw new Error('KeyNotFound');
            return kvsData.get(key);
          },
        }),
        updateRequestOrigin: () => {
          headerPresentAtUpdateCall = 'x-lwf-routed-subdomain' in (currentReq?.headers || {});
        },
      };

      const handler = createHandler(mockCf);

      // Hit path: incoming header must be removed before cf.updateRequestOrigin is called
      currentReq = {
        headers: {
          host: { value: '42.preview.example.com' },
          'x-lwf-routed-subdomain': { value: 'spoofed' },
        },
      };
      await handler({ request: currentReq });
      assert.equal(headerPresentAtUpdateCall, false, 'Incoming header must be deleted before updateRequestOrigin');
      assert.equal('x-lwf-routed-subdomain' in currentReq.headers, false);

      // Fallback path: incoming spoofed header must also be stripped
      currentReq = {
        headers: {
          host: { value: 'unknown.preview.example.com' },
          'x-lwf-routed-subdomain': { value: 'spoofed' },
        },
      };
      await handler({ request: currentReq });
      assert.equal('x-lwf-routed-subdomain' in currentReq.headers, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('apply propagates syncCloudFrontSubdomainRouting errors instead of succeeding with a warning', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-apply-cf-err-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: { FunctionName: 'apply-cf-err' },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
    SubdomainRouting: {
      Domain: 'preview.example.com',
      KeyValueStoreArn: 'arn:aws:cloudfront::123456789012:key-value-store/11111111-2222-3333-4444-555555555555',
    },
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      t.mock.method(IAMClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof GetRoleCommand) {
          return { Role: { Arn: 'arn:aws:iam::123456789012:role/apply-cf-err-execution-role-42' } };
        }
        throw new Error(`Unexpected IAM command: ${cmd.constructor.name}`);
      });

      t.mock.method(LambdaClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof GetFunctionCommand || cmd instanceof GetFunctionUrlConfigCommand) {
          const err: any = new Error('Not found');
          err.name = 'ResourceNotFoundException';
          throw err;
        }
        if (cmd instanceof CreateFunctionCommand) return { RevisionId: 'rev-1' };
        if (cmd instanceof CreateFunctionUrlConfigCommand) {
          return { FunctionUrl: 'https://fn123.lambda-url.ap-northeast-1.on.aws/' };
        }
        if (cmd instanceof AddPermissionCommand) return {};
        throw new Error(`Unexpected Lambda command: ${cmd.constructor.name}`);
      });

      t.mock.method(CloudFrontKeyValueStoreClient.prototype, 'send', async () => {
        const err: any = new Error('AccessDenied');
        err.name = 'AccessDeniedException';
        throw err;
      });

      const config = await loadConfig(cfgPath, { subdomain: '42' });
      const deployer = new Deployer(config);
      await assert.rejects(async () => await deployer.apply(false), /AccessDenied/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('syncCloudFrontSubdomainRouting checks LIVE stage config and updates/publishes when LIVE KVS association is stale', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-live-stale-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: { FunctionName: 'live-stale-app' },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
    SubdomainRouting: { Domain: 'preview.example.com' },
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const config = await loadConfig(cfgPath, { subdomain: '55' });
      const deployer = new Deployer(config);
      const expectedCode = Buffer.from(deployer.buildSubdomainRouterFunctionCode());
      const kvsArn = 'arn:aws:cloudfront::123456789012:key-value-store/kvs-live-id';
      const fnArn = 'arn:aws:cloudfront::123456789012:function/lwf-subdomain-router-e1pdk09eskhj';

      const cfCommands: any[] = [];
      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        cfCommands.push(cmd);
        if (cmd instanceof DescribeCfKvsCommand) {
          return { ETag: 'KVS-E1', KeyValueStore: { Name: cmd.input.Name, ARN: kvsArn, Status: 'READY' } };
        }
        if (cmd instanceof DescribeCfFunctionCommand) {
          if (cmd.input.Stage === 'LIVE') {
            // LIVE stage is missing KVS association even though DEVELOPMENT has it!
            return {
              ETag: 'FN-LIVE-E1',
              FunctionSummary: {
                FunctionConfig: {
                  Runtime: 'cloudfront-js-2.0',
                  KeyValueStoreAssociations: { Quantity: 0, Items: [] },
                },
                FunctionMetadata: { FunctionARN: fnArn },
              },
            };
          }
          return {
            ETag: 'FN-DEV-E1',
            FunctionSummary: {
              FunctionConfig: {
                Runtime: 'cloudfront-js-2.0',
                KeyValueStoreAssociations: { Quantity: 1, Items: [{ KeyValueStoreARN: kvsArn }] },
              },
              FunctionMetadata: { FunctionARN: fnArn },
            },
          };
        }
        if (cmd instanceof GetCfFunctionCommand) {
          return { FunctionCode: expectedCode };
        }
        if (cmd instanceof UpdateCfFunctionCommand) {
          assert.equal(cmd.input.IfMatch, 'FN-DEV-E1');
          return {
            ETag: 'FN-DEV-E2',
            FunctionSummary: { FunctionMetadata: { FunctionARN: fnArn } },
          };
        }
        if (cmd instanceof PublishCfFunctionCommand) {
          assert.equal(cmd.input.IfMatch, 'FN-DEV-E2');
          return { FunctionSummary: { FunctionMetadata: { FunctionARN: fnArn } } };
        }
        if (cmd instanceof GetDistributionConfigCommand) {
          return {
            ETag: 'DIST-E1',
            DistributionConfig: {
              Origins: { Quantity: 1, Items: [{ Id: 'tf-origin', DomainName: 'example.com' }] },
              DefaultCacheBehavior: {
                FunctionAssociations: {
                  Quantity: 1,
                  Items: [{ EventType: 'viewer-request', FunctionARN: fnArn }],
                },
              },
            },
          };
        }
        throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
      });

      t.mock.method(CloudFrontKeyValueStoreClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof DescribeKvsDataCommand) return { ETag: 'D-E1' };
        if (cmd instanceof PutKeyCommand) return { ETag: 'D-E2' };
        throw new Error(`Unexpected KVS command: ${cmd.constructor.name}`);
      });

      await deployer.syncCloudFrontSubdomainRouting(
        'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
        'https://live-stale.lambda-url.ap-northeast-1.on.aws/'
      );

      assert.equal(
        cfCommands.some((c) => c instanceof UpdateCfFunctionCommand),
        true,
        'Should update function when LIVE stage KVS association is stale'
      );
      assert.equal(
        cfCommands.some((c) => c instanceof PublishCfFunctionCommand),
        true,
        'Should publish function when LIVE stage KVS association is stale'
      );
      assert.equal(cfCommands.some((c) => c instanceof UpdateDistributionCommand), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('syncCloudFrontSubdomainRouting recovers from FunctionAlreadyExists and UpdateDistribution PreconditionFailed races', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-races-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: { FunctionName: 'race-first-app' },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
    SubdomainRouting: { Domain: 'preview.example.com' },
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const config = await loadConfig(cfgPath, { subdomain: '60' });
      const deployer = new Deployer(config);
      const expectedCode = Buffer.from(deployer.buildSubdomainRouterFunctionCode());
      const kvsArn = 'arn:aws:cloudfront::123456789012:key-value-store/kvs-race2-id';
      const fnArn = 'arn:aws:cloudfront::123456789012:function/lwf-subdomain-router-e1pdk09eskhj';

      let describeFnCalls = 0;
      let getDistCalls = 0;
      let updateDistCalls = 0;

      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof DescribeCfKvsCommand) {
          return { ETag: 'KVS-E1', KeyValueStore: { Name: cmd.input.Name, ARN: kvsArn, Status: 'READY' } };
        }
        if (cmd instanceof DescribeCfFunctionCommand) {
          describeFnCalls++;
          if (describeFnCalls === 1) {
            const err: any = new Error('Not found');
            err.name = 'NoSuchFunctionExists';
            throw err;
          }
          return {
            ETag: 'FN-RACED-E1',
            FunctionSummary: {
              FunctionConfig: {
                Runtime: 'cloudfront-js-2.0',
                KeyValueStoreAssociations: { Quantity: 1, Items: [{ KeyValueStoreARN: kvsArn }] },
              },
              FunctionMetadata: { FunctionARN: fnArn },
            },
          };
        }
        if (cmd instanceof CreateCfFunctionCommand) {
          const err: any = new Error('Function already exists');
          err.name = 'FunctionAlreadyExists';
          throw err;
        }
        if (cmd instanceof GetCfFunctionCommand) {
          return { FunctionCode: expectedCode };
        }
        if (cmd instanceof GetDistributionConfigCommand) {
          getDistCalls++;
          if (getDistCalls === 1) {
            return {
              ETag: 'DIST-STALE-ETAG',
              DistributionConfig: {
                Origins: { Quantity: 1, Items: [{ Id: 'tf-origin', DomainName: 'example.com' }] },
                DefaultCacheBehavior: { FunctionAssociations: { Quantity: 0, Items: [] } },
              },
            };
          }
          // Second read shows peer already attached the lwf router function
          return {
            ETag: 'DIST-FRESH-ETAG',
            DistributionConfig: {
              Origins: { Quantity: 1, Items: [{ Id: 'tf-origin', DomainName: 'example.com' }] },
              DefaultCacheBehavior: {
                FunctionAssociations: {
                  Quantity: 1,
                  Items: [{ EventType: 'viewer-request', FunctionARN: fnArn }],
                },
              },
            },
          };
        }
        if (cmd instanceof UpdateDistributionCommand) {
          updateDistCalls++;
          const err: any = new Error('Precondition failed');
          err.name = 'PreconditionFailed';
          throw err;
        }
        throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
      });

      const putKeys: string[] = [];
      t.mock.method(CloudFrontKeyValueStoreClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof DescribeKvsDataCommand) return { ETag: 'D-E1' };
        if (cmd instanceof PutKeyCommand) {
          putKeys.push(cmd.input.Key || '');
          return { ETag: 'D-E2' };
        }
        throw new Error(`Unexpected KVS command: ${cmd.constructor.name}`);
      });

      await deployer.syncCloudFrontSubdomainRouting(
        'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
        'https://race60.lambda-url.ap-northeast-1.on.aws/'
      );

      assert.equal(updateDistCalls, 1);
      assert.equal(getDistCalls, 2);
      assert.deepEqual(putKeys, ['60']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('cleanupCloudFrontSubdomainRouting with explicit KeyValueStoreArn skips all CloudFront control-plane calls', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-clean-explicit-'));
    try {
      const explicitKvsArn = 'arn:aws:cloudfront::123456789012:key-value-store/99999999-aaaa-bbbb-cccc-dddddddddddd';
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: { FunctionName: 'clean-explicit-app' },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
    SubdomainRouting: {
      Domain: 'preview.example.com',
      KeyValueStoreArn: '${explicitKvsArn}',
    },
  },
};
`,
        'utf-8'
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        throw new Error(`CloudFront control plane should not be called, got: ${cmd.constructor.name}`);
      });

      const deleted: Array<{ kvsArn?: string; key?: string }> = [];
      t.mock.method(CloudFrontKeyValueStoreClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof DescribeKvsDataCommand) return { ETag: 'EX-E1' };
        if (cmd instanceof DeleteKeyCommand) {
          deleted.push({ kvsArn: cmd.input.KvsARN, key: cmd.input.Key });
          return { ETag: 'EX-E2' };
        }
        throw new Error(`Unexpected KVS command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath, { subdomain: 'pr-77' });
      const deployer = new Deployer(config);
      await deployer.cleanupCloudFrontSubdomainRouting(
        'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT'
      );

      assert.deepEqual(deleted, [{ kvsArn: explicitKvsArn, key: 'pr-77' }]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('upsertSubdomainRouteInKvs rethrows ConflictException after exhausting 3 attempts', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-kvs-exhaust-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(cfgPath, `export default { lambda: { FunctionName: 'kvs-exhaust' } };`, 'utf-8');
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      let attempts = 0;
      t.mock.method(CloudFrontKeyValueStoreClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof DescribeKvsDataCommand) return { ETag: `E-${attempts}` };
        if (cmd instanceof PutKeyCommand) {
          attempts++;
          const err: any = new Error('Persistent conflict');
          err.name = 'ConflictException';
          throw err;
        }
        throw new Error(`Unexpected KVS command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      await assert.rejects(
        async () =>
          await deployer.upsertSubdomainRouteInKvs(
            'arn:aws:cloudfront::123456789012:key-value-store/11111111-2222-3333-4444-555555555555',
            '42',
            { domain: 'a.lambda-url.ap-northeast-1.on.aws', oac: true, timeout: 30 }
          ),
        /Persistent conflict/
      );
      assert.equal(attempts, 3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
