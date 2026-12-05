import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  CloudFrontClient,
  CreateOriginAccessControlCommand,
  GetDistributionConfigCommand,
  ListOriginAccessControlsCommand,
  UpdateDistributionCommand,
  DescribeFunctionCommand as DescribeCfFunctionCommand,
  UpdateFunctionCommand as UpdateCfFunctionCommand,
  PublishFunctionCommand as PublishCfFunctionCommand,
} from '@aws-sdk/client-cloudfront';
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
        'utf-8',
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
        'utf-8',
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
        'utf-8',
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
        'utf-8',
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const config = await loadConfig(cfgPath, { subdomain: '99' });
      assert.equal(config.cloudfront?.subdomainRouting?.subdomain, '99');
      assert.equal(
        config.cloudfront?.subdomainRouting?.previewUrl,
        'https://99.preview.example.com',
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
        'utf-8',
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

  test('syncCloudFrontSubdomainRouting creates Lambda OAC and attaches OriginAccessControlId when OAC is enabled by default', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-oac-create-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: {
    FunctionName: 'oac-preview-app',
  },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
    SubdomainRouting: {
      Domain: 'preview.example.com',
    },
  },
};
`,
        'utf-8',
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const sentCommands: any[] = [];
      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        sentCommands.push(cmd);
        if (cmd instanceof ListOriginAccessControlsCommand) {
          return {
            OriginAccessControlList: {
              IsTruncated: false,
              Items: [],
              Quantity: 0,
            },
          };
        }
        if (cmd instanceof CreateOriginAccessControlCommand) {
          return {
            OriginAccessControl: {
              Id: 'EOACCREATED123',
              OriginAccessControlConfig: cmd.input.OriginAccessControlConfig,
            },
          };
        }
        if (cmd instanceof GetDistributionConfigCommand) {
          return {
            ETag: 'ETAG-1',
            DistributionConfig: {
              Origins: { Quantity: 0, Items: [] },
              DefaultCacheBehavior: {
                FunctionAssociations: { Quantity: 0, Items: [] },
              },
            },
          };
        }
        if (cmd instanceof DescribeCfFunctionCommand) {
          return {
            ETag: 'FN-ETAG-1',
            FunctionSummary: {
              FunctionMetadata: {
                FunctionARN:
                  'arn:aws:cloudfront::123456789012:function/lwf-subdomain-router-e1pdk09eskhj',
              },
            },
          };
        }
        if (cmd instanceof UpdateCfFunctionCommand) {
          return {
            ETag: 'FN-ETAG-2',
            FunctionSummary: {
              FunctionMetadata: {
                FunctionARN:
                  'arn:aws:cloudfront::123456789012:function/lwf-subdomain-router-e1pdk09eskhj',
              },
            },
          };
        }
        if (cmd instanceof PublishCfFunctionCommand) {
          return {};
        }
        if (cmd instanceof UpdateDistributionCommand) {
          return {};
        }
        throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath, { subdomain: '42' });
      const deployer = new Deployer(config);
      await deployer.syncCloudFrontSubdomainRouting(
        'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
        'https://abc123.lambda-url.ap-northeast-1.on.aws/',
      );

      const createOacCmd = sentCommands.find(
        (c) => c instanceof CreateOriginAccessControlCommand,
      ) as CreateOriginAccessControlCommand | undefined;
      assert.ok(createOacCmd, 'Expected CreateOriginAccessControlCommand to be called');
      assert.equal(createOacCmd.input.OriginAccessControlConfig?.Name, 'lwf-lambda-oac');
      assert.equal(
        createOacCmd.input.OriginAccessControlConfig?.OriginAccessControlOriginType,
        'lambda',
      );
      assert.equal(createOacCmd.input.OriginAccessControlConfig?.SigningBehavior, 'always');
      assert.equal(createOacCmd.input.OriginAccessControlConfig?.SigningProtocol, 'sigv4');

      const updateDistCmd = sentCommands.find((c) => c instanceof UpdateDistributionCommand) as
        | UpdateDistributionCommand
        | undefined;
      assert.ok(updateDistCmd, 'Expected UpdateDistributionCommand to be called');
      const origin = updateDistCmd.input.DistributionConfig?.Origins?.Items?.find(
        (o) => o.Id === 'lwf-origin-oac-preview-app-42',
      );
      assert.ok(origin, 'Expected origin to be added to distribution');
      assert.equal(origin.OriginAccessControlId, 'EOACCREATED123');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('syncCloudFrontSubdomainRouting reuses existing Lambda OAC across paginated ListOriginAccessControls results', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-oac-reuse-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: {
    FunctionName: 'oac-reuse-app',
  },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
    SubdomainRouting: {
      Domain: 'preview.example.com',
    },
  },
};
`,
        'utf-8',
      );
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
        if (cmd instanceof GetDistributionConfigCommand) {
          return {
            ETag: 'ETAG-1',
            DistributionConfig: {
              Origins: { Quantity: 0, Items: [] },
              DefaultCacheBehavior: {
                FunctionAssociations: { Quantity: 0, Items: [] },
              },
            },
          };
        }
        if (cmd instanceof DescribeCfFunctionCommand) {
          return {
            ETag: 'FN-ETAG-1',
            FunctionSummary: {
              FunctionMetadata: {
                FunctionARN:
                  'arn:aws:cloudfront::123456789012:function/lwf-subdomain-router-e1pdk09eskhj',
              },
            },
          };
        }
        if (cmd instanceof UpdateCfFunctionCommand) {
          return {
            ETag: 'FN-ETAG-2',
            FunctionSummary: {
              FunctionMetadata: {
                FunctionARN:
                  'arn:aws:cloudfront::123456789012:function/lwf-subdomain-router-e1pdk09eskhj',
              },
            },
          };
        }
        if (cmd instanceof PublishCfFunctionCommand || cmd instanceof UpdateDistributionCommand) {
          return {};
        }
        throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath, { subdomain: '7' });
      const deployer = new Deployer(config);
      await deployer.syncCloudFrontSubdomainRouting(
        'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
        'https://xyz789.lambda-url.ap-northeast-1.on.aws/',
      );

      assert.equal(
        sentCommands.some((c) => c instanceof CreateOriginAccessControlCommand),
        false,
        'Should reuse existing OAC without calling CreateOriginAccessControlCommand',
      );

      const updateDistCmd = sentCommands.find((c) => c instanceof UpdateDistributionCommand) as
        | UpdateDistributionCommand
        | undefined;
      assert.ok(updateDistCmd);
      const origin = updateDistCmd.input.DistributionConfig?.Origins?.Items?.find(
        (o) => o.Id === 'lwf-origin-oac-reuse-app-7',
      );
      assert.equal(origin?.OriginAccessControlId, 'EOACEXISTING999');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('syncCloudFrontSubdomainRouting does not attach OAC when OAC is false', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-no-oac-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: {
    FunctionName: 'no-oac-app',
  },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
    OAC: false,
    SubdomainRouting: {
      Domain: 'preview.example.com',
    },
  },
};
`,
        'utf-8',
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const sentCommands: any[] = [];
      t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
        sentCommands.push(cmd);
        if (cmd instanceof GetDistributionConfigCommand) {
          return {
            ETag: 'ETAG-1',
            DistributionConfig: {
              Origins: { Quantity: 0, Items: [] },
              DefaultCacheBehavior: {
                FunctionAssociations: { Quantity: 0, Items: [] },
              },
            },
          };
        }
        if (cmd instanceof DescribeCfFunctionCommand) {
          return {
            ETag: 'FN-ETAG-1',
            FunctionSummary: {
              FunctionMetadata: {
                FunctionARN:
                  'arn:aws:cloudfront::123456789012:function/lwf-subdomain-router-e1pdk09eskhj',
              },
            },
          };
        }
        if (cmd instanceof UpdateCfFunctionCommand) {
          return {
            ETag: 'FN-ETAG-2',
            FunctionSummary: {
              FunctionMetadata: {
                FunctionARN:
                  'arn:aws:cloudfront::123456789012:function/lwf-subdomain-router-e1pdk09eskhj',
              },
            },
          };
        }
        if (cmd instanceof PublishCfFunctionCommand || cmd instanceof UpdateDistributionCommand) {
          return {};
        }
        throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath, { subdomain: '3' });
      const deployer = new Deployer(config);
      await deployer.syncCloudFrontSubdomainRouting(
        'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
        'https://public.lambda-url.ap-northeast-1.on.aws/',
      );

      assert.equal(
        sentCommands.some((c) => c instanceof ListOriginAccessControlsCommand),
        false,
      );
      assert.equal(
        sentCommands.some((c) => c instanceof CreateOriginAccessControlCommand),
        false,
      );
      const updateDistCmd = sentCommands.find((c) => c instanceof UpdateDistributionCommand) as
        | UpdateDistributionCommand
        | undefined;
      assert.ok(updateDistCmd);
      const origin = updateDistCmd.input.DistributionConfig?.Origins?.Items?.find(
        (o) => o.Id === 'lwf-origin-no-oac-app-3',
      );
      assert.equal(origin?.OriginAccessControlId, '');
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
        'utf-8',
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

      const createOacCmd = cfCommands.find((c) => c instanceof CreateOriginAccessControlCommand) as
        | CreateOriginAccessControlCommand
        | undefined;
      assert.ok(createOacCmd, 'Expected OAC to be created when CloudFront OAC is enabled');

      const updateDistCmd = cfCommands.find((c) => c instanceof UpdateDistributionCommand) as
        | UpdateDistributionCommand
        | undefined;
      assert.ok(
        updateDistCmd,
        'Expected distribution origin to be updated with OriginAccessControlId',
      );
      assert.equal(
        updateDistCmd.input.DistributionConfig?.Origins?.Items?.[0]?.OriginAccessControlId,
        'EOACNOSUB456',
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
        'utf-8',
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
        Buffer.from('zip'),
      );

      const urlCmd = lambdaCommands.find((c) => c instanceof CreateFunctionUrlConfigCommand) as
        | CreateFunctionUrlConfigCommand
        | undefined;
      assert.equal(urlCmd?.input.AuthType, 'NONE');

      const permCmd = lambdaCommands.find((c) => c instanceof AddPermissionCommand) as
        | AddPermissionCommand
        | undefined;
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
        'utf-8',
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
        'utf-8',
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
      await assert.rejects(async () => await deployer.ensureCloudFrontOac(), /instead of 'lambda'/);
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
        'utf-8',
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
        'EOACDEFAULT222',
      );

      assert.equal(
        cfCommands.some((c) => c instanceof UpdateDistributionCommand),
        false,
        'Should not overwrite existing OriginAccessControlId',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
