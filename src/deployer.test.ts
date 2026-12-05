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
  DeleteFunctionCommand,
  GetFunctionUrlConfigCommand,
  CreateFunctionUrlConfigCommand,
  AddPermissionCommand,
} from '@aws-sdk/client-lambda';
import {
  IAMClient,
  GetRoleCommand,
  CreateRoleCommand,
  DetachRolePolicyCommand,
  DeleteRoleCommand,
} from '@aws-sdk/client-iam';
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
      const res = await deployer.apply(true);

      assert.equal(res.isDryRun, true);
      assert.equal(res.functionName, 'preview-pr-app-99');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('apply uses user-specified IAM execution role when provided in lambda.Role without calling IAM', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-role-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: {
    FunctionName: 'custom-role-app',
    Role: 'arn:aws:iam::123456789012:role/MyPreCreatedRole',
  },
};
`,
        'utf-8',
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      t.mock.method(IAMClient.prototype, 'send', async (cmd: any) => {
        throw new Error(
          `IAM should not be called when lambda.Role is set, got: ${cmd.constructor.name}`,
        );
      });

      const createdRoles: string[] = [];
      t.mock.method(LambdaClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof GetFunctionCommand || cmd instanceof GetFunctionUrlConfigCommand) {
          const err: any = new Error('Not found');
          err.name = 'ResourceNotFoundException';
          throw err;
        }
        if (cmd instanceof CreateFunctionCommand) {
          createdRoles.push(cmd.input.Role || '');
          return { RevisionId: 'rev-1' };
        }
        if (cmd instanceof CreateFunctionUrlConfigCommand) {
          return { FunctionUrl: 'https://role.lambda-url.ap-northeast-1.on.aws/' };
        }
        if (cmd instanceof AddPermissionCommand) return {};
        throw new Error(`Unexpected Lambda command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      await deployer.apply(false);

      assert.deepEqual(createdRoles, ['arn:aws:iam::123456789012:role/MyPreCreatedRole']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('apply propagates IAM role lookup errors instead of reporting deployment success', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-role-lookup-err-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: {
    FunctionName: 'iam-lookup-err-app',
  },
};
`,
        'utf-8',
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      t.mock.method(IAMClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof GetRoleCommand) {
          const err: any = new Error('User is not authorized to perform: iam:GetRole');
          err.name = 'AccessDenied';
          throw err;
        }
        throw new Error(`Unexpected IAM command: ${cmd.constructor.name}`);
      });

      t.mock.method(LambdaClient.prototype, 'send', async (cmd: any) => {
        throw new Error(`Lambda should not be called when IAM fails, got: ${cmd.constructor.name}`);
      });

      const logs: string[] = [];
      t.mock.method(console, 'log', (...args: unknown[]) => {
        logs.push(args.map(String).join(' '));
      });

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      await assert.rejects(
        async () => await deployer.apply(false),
        /not authorized to perform: iam:GetRole/,
      );
      assert.equal(
        logs.some((line) => line.includes('DEPLOYMENT SUCCESSFUL')),
        false,
        'DEPLOYMENT SUCCESSFUL must not be printed on IAM lookup failure',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('apply propagates IAM role creation errors instead of reporting deployment success', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-role-create-err-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: {
    FunctionName: 'iam-create-err-app',
  },
};
`,
        'utf-8',
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      t.mock.method(IAMClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof GetRoleCommand) {
          const err: any = new Error('Role not found');
          err.name = 'NoSuchEntityException';
          throw err;
        }
        if (cmd instanceof CreateRoleCommand) {
          const err: any = new Error('User is not authorized to perform: iam:CreateRole');
          err.name = 'AccessDenied';
          throw err;
        }
        throw new Error(`Unexpected IAM command: ${cmd.constructor.name}`);
      });

      t.mock.method(LambdaClient.prototype, 'send', async (cmd: any) => {
        throw new Error(`Lambda should not be called when IAM fails, got: ${cmd.constructor.name}`);
      });

      const logs: string[] = [];
      t.mock.method(console, 'log', (...args: unknown[]) => {
        logs.push(args.map(String).join(' '));
      });

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      await assert.rejects(
        async () => await deployer.apply(false),
        /not authorized to perform: iam:CreateRole/,
      );
      assert.equal(
        logs.some((line) => line.includes('DEPLOYMENT SUCCESSFUL')),
        false,
        'DEPLOYMENT SUCCESSFUL must not be printed on IAM creation failure',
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

  test('apply grants public Function URL permission when CloudFront OAC is false and AuthType is NONE', async (t) => {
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
    Role: 'arn:aws:iam::123456789012:role/test-role',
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
      await deployer.apply(false);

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

  test('apply and destroy sync and clean up KVS subdomain routing with subdomain-scoped role', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-delegate-router-'));
    try {
      const kvsArn =
        'arn:aws:cloudfront::123456789012:key-value-store/11111111-2222-3333-4444-555555555555';
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: { FunctionName: 'delegate-app', Timeout: 40 },
  cloudfront: {
    DistributionArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
    SubdomainRouting: {
      Domain: 'preview.example.com',
      KeyValueStoreArn: '${kvsArn}',
    },
  },
};
`,
        'utf-8',
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      const roleNamesLookedUp: string[] = [];
      t.mock.method(IAMClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof GetRoleCommand) {
          roleNamesLookedUp.push(cmd.input.RoleName || '');
          return { Role: { Arn: `arn:aws:iam::123456789012:role/${cmd.input.RoleName}` } };
        }
        if (cmd instanceof DetachRolePolicyCommand || cmd instanceof DeleteRoleCommand) {
          return {};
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
          return { FunctionUrl: 'https://del.lambda-url.ap-northeast-1.on.aws/' };
        }
        if (cmd instanceof AddPermissionCommand || cmd instanceof DeleteFunctionCommand) return {};
        throw new Error(`Unexpected Lambda command: ${cmd.constructor.name}`);
      });

      const puts: PutKeyCommand[] = [];
      const deletes: DeleteKeyCommand[] = [];
      t.mock.method(CloudFrontKeyValueStoreClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof DescribeKvsDataCommand) return { ETag: 'ETAG-1' };
        if (cmd instanceof PutKeyCommand) {
          puts.push(cmd);
          return { ETag: 'ETAG-2' };
        }
        if (cmd instanceof DeleteKeyCommand) {
          deletes.push(cmd);
          return { ETag: 'ETAG-3' };
        }
        throw new Error(`Unexpected KVS command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath, { subdomain: 'pr-5' });
      const deployer = new Deployer(config);
      await deployer.apply(false);
      await deployer.destroy(true);

      assert.deepEqual(roleNamesLookedUp, ['delegate-app-execution-role-pr-5']);
      assert.equal(puts.length, 1);
      assert.equal(puts[0].input.Key, 'pr-5');
      assert.deepEqual(JSON.parse(puts[0].input.Value || '{}'), {
        domain: 'del.lambda-url.ap-northeast-1.on.aws',
        oac: true,
        timeout: 40,
      });
      assert.equal(deletes.length, 1);
      assert.equal(deletes[0].input.Key, 'pr-5');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('apply propagates subdomain routing errors instead of succeeding with a warning', async (t) => {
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
        'utf-8',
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

  test('apply reuses a single CloudFrontClient across OAC creation and multiple distributions', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-reuse-oac-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: {
    FunctionName: 'cf-reuse-oac',
    Role: 'arn:aws:iam::123456789012:role/test-role',
  },
  cloudfront: {
    DistributionArns: [
      'arn:aws:cloudfront::123456789012:distribution/E1DISTONE11111',
      'arn:aws:cloudfront::123456789012:distribution/E2DISTTWO22222',
    ],
  },
};
`,
        'utf-8',
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      t.mock.method(LambdaClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof GetFunctionCommand || cmd instanceof GetFunctionUrlConfigCommand) {
          const err: any = new Error('Not found');
          err.name = 'ResourceNotFoundException';
          throw err;
        }
        if (cmd instanceof CreateFunctionCommand) return { RevisionId: 'rev-1' };
        if (cmd instanceof CreateFunctionUrlConfigCommand) {
          return { FunctionUrl: 'https://fn.lambda-url.ap-northeast-1.on.aws/' };
        }
        if (cmd instanceof AddPermissionCommand) return {};
        throw new Error(`Unexpected Lambda command: ${cmd.constructor.name}`);
      });

      const seenCfClients = new Set<unknown>();
      t.mock.method(CloudFrontClient.prototype, 'send', async function (this: unknown, cmd: any) {
        seenCfClients.add(this);
        if (cmd instanceof ListOriginAccessControlsCommand) {
          return {
            OriginAccessControlList: {
              IsTruncated: false,
              Quantity: 1,
              Items: [
                {
                  Id: 'EOACSHARED1',
                  Name: 'lwf-lambda-oac',
                  OriginAccessControlOriginType: 'lambda',
                },
              ],
            },
          };
        }
        if (cmd instanceof GetDistributionConfigCommand) {
          return {
            ETag: 'ETAG-1',
            DistributionConfig: {
              Origins: {
                Quantity: 1,
                Items: [
                  {
                    Id: 'origin-1',
                    DomainName: 'fn.lambda-url.ap-northeast-1.on.aws',
                    OriginAccessControlId: 'EOACSHARED1',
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
      await deployer.apply(false);

      assert.equal(seenCfClients.size, 1, 'Expected a single reused CloudFrontClient instance');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('apply and destroy reuse a single CloudFrontKeyValueStoreClient across multiple distributions', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-cf-reuse-kvs-'));
    try {
      const kvsArn =
        'arn:aws:cloudfront::123456789012:key-value-store/11111111-2222-3333-4444-555555555555';
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: {
    FunctionName: 'cf-reuse-kvs',
    Role: 'arn:aws:iam::123456789012:role/test-role',
  },
  cloudfront: {
    DistributionArns: [
      'arn:aws:cloudfront::123456789012:distribution/E1DISTONE11111',
      'arn:aws:cloudfront::123456789012:distribution/E2DISTTWO22222',
    ],
    SubdomainRouting: {
      Domain: 'preview.example.com',
      KeyValueStoreArn: '${kvsArn}',
    },
  },
};
`,
        'utf-8',
      );
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'export default {};', 'utf-8');

      t.mock.method(IAMClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof DetachRolePolicyCommand || cmd instanceof DeleteRoleCommand) return {};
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
          return { FunctionUrl: 'https://fn.lambda-url.ap-northeast-1.on.aws/' };
        }
        if (cmd instanceof AddPermissionCommand || cmd instanceof DeleteFunctionCommand) return {};
        throw new Error(`Unexpected Lambda command: ${cmd.constructor.name}`);
      });

      const seenKvsClients = new Set<unknown>();
      t.mock.method(
        CloudFrontKeyValueStoreClient.prototype,
        'send',
        async function (this: unknown, cmd: any) {
          seenKvsClients.add(this);
          if (cmd instanceof DescribeKvsDataCommand) return { ETag: 'ETAG-1' };
          if (cmd instanceof PutKeyCommand) return { ETag: 'ETAG-2' };
          if (cmd instanceof DeleteKeyCommand) return { ETag: 'ETAG-3' };
          throw new Error(`Unexpected KVS command: ${cmd.constructor.name}`);
        },
      );

      const config = await loadConfig(cfgPath, { subdomain: '10' });
      const deployer = new Deployer(config);
      await deployer.apply(false);
      await deployer.destroy(true);

      assert.equal(
        seenKvsClients.size,
        1,
        'Expected a single reused CloudFrontKeyValueStoreClient instance',
      );
      assert.equal(
        fs.existsSync(path.join(tmpDir, '.lwf', 'state.json')),
        false,
        'Expected apply() not to write a local .lwf/state.json file',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('status queries live AWS Lambda configuration and Function URL across regions without state file', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-status-live-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1', 'us-east-1'],
  lambda: {
    FunctionName: 'status-live-app',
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

      let getFunctionCalls = 0;
      t.mock.method(LambdaClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof GetFunctionCommand) {
          getFunctionCalls++;
          assert.equal(cmd.input.FunctionName, 'status-live-app-pr-7');
          if (getFunctionCalls === 1) {
            return {
              Configuration: {
                State: 'Active',
                Runtime: 'nodejs24.x',
                LastModified: '2026-12-05T10:00:00.000+0000',
                CodeSha256: 'abc123def4567890abc123def4567890',
                RevisionId: 'rev-live-1',
              },
            };
          }
          const err: any = new Error('Function not found');
          err.name = 'ResourceNotFoundException';
          throw err;
        }
        if (cmd instanceof GetFunctionUrlConfigCommand) {
          return {
            FunctionUrl: 'https://live.lambda-url.ap-northeast-1.on.aws/',
            AuthType: 'AWS_IAM',
          };
        }
        throw new Error(`Unexpected Lambda command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath, { subdomain: 'pr-7' });
      const deployer = new Deployer(config);
      const res = await deployer.status();

      assert.equal(res.functionName, 'status-live-app-pr-7');
      assert.equal(res.previewUrl, 'https://pr-7.preview.example.com');
      assert.equal(res.regions.length, 2);
      assert.deepEqual(res.regions[0], {
        region: 'ap-northeast-1',
        deployed: true,
        state: 'Active',
        runtime: 'nodejs24.x',
        lastModified: '2026-12-05T10:00:00.000+0000',
        codeSha256: 'abc123def4567890abc123def4567890',
        revisionId: 'rev-live-1',
        endpointUrl: 'https://live.lambda-url.ap-northeast-1.on.aws/',
        authType: 'AWS_IAM',
      });
      assert.deepEqual(res.regions[1], {
        region: 'us-east-1',
        deployed: false,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('status handles undeployed functions and missing Function URL gracefully', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-status-missing-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: {
    FunctionName: 'status-missing-app',
  },
};
`,
        'utf-8',
      );

      // Case 1: Function does not exist at all
      t.mock.method(LambdaClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof GetFunctionCommand) {
          const err: any = new Error('Not found');
          err.name = 'ResourceNotFoundException';
          throw err;
        }
        throw new Error(`Unexpected Lambda command: ${cmd.constructor.name}`);
      });

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      const notDeployed = await deployer.status();
      assert.deepEqual(notDeployed.regions, [{ region: 'ap-northeast-1', deployed: false }]);

      // Case 2: Function exists, but Function URL config does not exist
      t.mock.method(LambdaClient.prototype, 'send', async (cmd: any) => {
        if (cmd instanceof GetFunctionCommand) {
          return {
            Configuration: {
              State: 'Active',
              Runtime: 'nodejs24.x',
            },
          };
        }
        if (cmd instanceof GetFunctionUrlConfigCommand) {
          const err: any = new Error('URL not found');
          err.name = 'ResourceNotFoundException';
          throw err;
        }
        throw new Error(`Unexpected Lambda command: ${cmd.constructor.name}`);
      });

      const withoutUrl = await deployer.status();
      assert.equal(withoutUrl.regions[0].deployed, true);
      assert.equal(withoutUrl.regions[0].endpointUrl, undefined);
      assert.equal(withoutUrl.regions[0].authType, undefined);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('status propagates unexpected AWS errors', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-status-err-'));
    try {
      const cfgPath = path.join(tmpDir, 'lwf.config.ts');
      fs.writeFileSync(
        cfgPath,
        `
export default {
  regions: ['ap-northeast-1'],
  lambda: {
    FunctionName: 'status-err-app',
  },
};
`,
        'utf-8',
      );

      t.mock.method(LambdaClient.prototype, 'send', async () => {
        const err: any = new Error('AccessDenied');
        err.name = 'AccessDeniedException';
        throw err;
      });

      const config = await loadConfig(cfgPath);
      const deployer = new Deployer(config);
      await assert.rejects(async () => await deployer.status(), /AccessDenied/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
