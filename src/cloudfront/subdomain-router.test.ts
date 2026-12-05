import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  CloudFrontClient,
  CreateKeyValueStoreCommand,
  CreateOriginAccessControlCommand,
  DescribeKeyValueStoreCommand as DescribeCfKvsCommand,
  GetDistributionConfigCommand,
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
  getKvsName,
  getSubdomainRouterFunctionName,
  buildSubdomainRouterFunctionCode,
  ensureCloudFrontKvs,
  upsertSubdomainRouteInKvs,
  deleteSubdomainRouteFromKvs,
  syncCloudFrontSubdomainRouting,
  cleanupCloudFrontSubdomainRouting,
} from './subdomain-router.js';

describe('cloudfront-subdomain-router (KVS + cf.updateRequestOrigin)', () => {
  test('getKvsName and getSubdomainRouterFunctionName derive normalized names from distribution ID', () => {
    assert.equal(getKvsName('E1PDK09ESKHJWT'), 'lwf-routes-e1pdk09eskhj');
    assert.equal(
      getSubdomainRouterFunctionName('E1PDK09ESKHJWT'),
      'lwf-subdomain-router-e1pdk09eskhj',
    );
  });

  test('buildSubdomainRouterFunctionCode routes KVS hits via cf.updateRequestOrigin and falls back on miss', async () => {
    const code = buildSubdomainRouterFunctionCode();
    assert.equal(code.startsWith("import cf from 'cloudfront';"), true);

    const bodyWithoutImport = code.replace(/^import cf from 'cloudfront';\s*/, '');
    const createHandler = new Function('cf', `${bodyWithoutImport}\nreturn handler;`);

    const kvsData = new Map<string, string>([
      [
        '42',
        JSON.stringify({ domain: 'abc.lambda-url.ap-northeast-1.on.aws', oac: true, timeout: 30 }),
      ],
      [
        'no-oac',
        JSON.stringify({ domain: 'pub.lambda-url.ap-northeast-1.on.aws', oac: false, timeout: 15 }),
      ],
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

    lastOriginUpdate = null;
    const req2 = { headers: { host: { value: 'no-oac.preview.example.com' } } };
    await handler({ request: req2 });
    assert.equal(lastOriginUpdate?.domainName, 'pub.lambda-url.ap-northeast-1.on.aws');
    assert.deepEqual(lastOriginUpdate?.originAccessControlConfig, { enabled: false });
    assert.equal(lastOriginUpdate?.timeouts?.readTimeout, 15);

    lastOriginUpdate = null;
    const req3 = { headers: { host: { value: 'plain.preview.example.com' } } };
    await handler({ request: req3 });
    assert.equal(lastOriginUpdate?.domainName, 'plain.lambda-url.ap-northeast-1.on.aws');
    assert.equal(lastOriginUpdate?.originAccessControlConfig?.enabled, true);
    assert.equal(lastOriginUpdate?.originAccessControlConfig?.originType, 'lambda');

    lastOriginUpdate = null;
    const req4 = { headers: { host: { value: 'unknown.preview.example.com' } } };
    const res4 = await handler({ request: req4 });
    assert.equal(res4, req4);
    assert.equal(lastOriginUpdate, null);
  });

  test('buildSubdomainRouterFunctionCode strips incoming x-lwf-routed-subdomain header before updateRequestOrigin and on fallback', async () => {
    const code = buildSubdomainRouterFunctionCode();
    const bodyWithoutImport = code.replace(/^import cf from 'cloudfront';\s*/, '');
    const createHandler = new Function('cf', `${bodyWithoutImport}\nreturn handler;`);

    const kvsData = new Map<string, string>([
      [
        '42',
        JSON.stringify({ domain: 'abc.lambda-url.ap-northeast-1.on.aws', oac: true, timeout: 30 }),
      ],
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

    currentReq = {
      headers: {
        host: { value: '42.preview.example.com' },
        'x-lwf-routed-subdomain': { value: 'spoofed' },
      },
    };
    await handler({ request: currentReq });
    assert.equal(
      headerPresentAtUpdateCall,
      false,
      'Incoming header must be deleted before updateRequestOrigin',
    );
    assert.equal('x-lwf-routed-subdomain' in currentReq.headers, false);

    currentReq = {
      headers: {
        host: { value: 'unknown.preview.example.com' },
        'x-lwf-routed-subdomain': { value: 'spoofed' },
      },
    };
    await handler({ request: currentReq });
    assert.equal('x-lwf-routed-subdomain' in currentReq.headers, false);
  });

  test('ensureCloudFrontKvs returns existing READY KVS ARN without creating a new store', async (t) => {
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

    const arn = await ensureCloudFrontKvs('E1PDK09ESKHJWT');
    assert.equal(arn, expectedArn);
    assert.equal(
      cfCommands.some((c) => c instanceof CreateKeyValueStoreCommand),
      false,
    );
  });

  test('ensureCloudFrontKvs creates KVS when missing and polls until READY', async (t) => {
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
            KeyValueStore: { Name: cmd.input.Name, ARN: expectedArn, Status: 'PROVISIONING' },
          };
        }
        return {
          ETag: 'ETAG-READY',
          KeyValueStore: { Name: cmd.input.Name, ARN: expectedArn, Status: 'READY' },
        };
      }
      if (cmd instanceof CreateKeyValueStoreCommand) {
        assert.equal(cmd.input.Name, 'lwf-routes-e1pdk09eskhj');
        return {
          ETag: 'ETAG-INIT',
          KeyValueStore: { Name: cmd.input.Name, ARN: expectedArn, Status: 'PROVISIONING' },
        };
      }
      throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
    });

    const arn = await ensureCloudFrontKvs('E1PDK09ESKHJWT', { sleep: async () => {} });
    assert.equal(arn, expectedArn);
    assert.equal(describeCalls, 3);
    assert.equal(
      cfCommands.some((c) => c instanceof CreateKeyValueStoreCommand),
      true,
    );
  });

  test('ensureCloudFrontKvs recovers from EntityAlreadyExists race condition', async (t) => {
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
          KeyValueStore: { Name: cmd.input.Name, ARN: expectedArn, Status: 'READY' },
        };
      }
      if (cmd instanceof CreateKeyValueStoreCommand) {
        const err: any = new Error('Already exists');
        err.name = 'EntityAlreadyExists';
        throw err;
      }
      throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
    });

    const arn = await ensureCloudFrontKvs('E1PDK09ESKHJWT');
    assert.equal(arn, expectedArn);
    assert.equal(describeCalls, 2);
  });

  test('upsertSubdomainRouteInKvs writes route JSON and retries on ConflictException', async (t) => {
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

    await upsertSubdomainRouteInKvs(kvsArn, '42', {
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
  });

  test('upsertSubdomainRouteInKvs rethrows ConflictException after exhausting 3 attempts', async (t) => {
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

    await assert.rejects(
      async () =>
        await upsertSubdomainRouteInKvs(
          'arn:aws:cloudfront::123456789012:key-value-store/11111111-2222-3333-4444-555555555555',
          '42',
          { domain: 'a.lambda-url.ap-northeast-1.on.aws', oac: true, timeout: 30 },
        ),
      /Persistent conflict/,
    );
    assert.equal(attempts, 3);
  });

  test('deleteSubdomainRouteFromKvs retries on ConflictException and ignores ResourceNotFoundException', async (t) => {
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

    await deleteSubdomainRouteFromKvs(kvsArn, '42');
    assert.equal(describeCalls, 2);
    assert.equal(deleteCalls, 2);
  });

  test('syncCloudFrontSubdomainRouting auto-provisions KVS and router function without mutating Origins', async (t) => {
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
        return { FunctionSummary: { FunctionMetadata: { FunctionARN: fnArn } } };
      }
      if (cmd instanceof GetDistributionConfigCommand) {
        return {
          ETag: 'DIST-ETAG-1',
          DistributionConfig: {
            Origins: { Quantity: 1, Items: originalOrigins.map((o) => ({ ...o })) },
            DefaultCacheBehavior: { FunctionAssociations: { Quantity: 0, Items: [] } },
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
      if (cmd instanceof DescribeKvsDataCommand) return { ETag: 'DATA-ETAG-1' };
      if (cmd instanceof PutKeyCommand) return { ETag: 'DATA-ETAG-2' };
      throw new Error(`Unexpected KVS command: ${cmd.constructor.name}`);
    });

    await syncCloudFrontSubdomainRouting({
      distArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
      endpointUrl: 'https://abc123.lambda-url.ap-northeast-1.on.aws/',
      subdomain: '42',
      oac: true,
      timeout: 45,
    });

    assert.equal(
      cfCommands.some((c) => c instanceof CreateOriginAccessControlCommand),
      false,
    );
    const updateDistCmd = cfCommands.find((c) => c instanceof UpdateDistributionCommand) as
      | UpdateDistributionCommand
      | undefined;
    assert.ok(updateDistCmd, 'Expected UpdateDistributionCommand on first-time function attach');
    assert.deepEqual(updateDistCmd.input.DistributionConfig?.Origins?.Items, originalOrigins);
    assert.deepEqual(
      updateDistCmd.input.DistributionConfig?.DefaultCacheBehavior?.FunctionAssociations,
      {
        Quantity: 1,
        Items: [{ EventType: 'viewer-request', FunctionARN: fnArn }],
      },
    );

    const putCmd = kvsCommands.find((c) => c instanceof PutKeyCommand) as PutKeyCommand | undefined;
    assert.ok(putCmd);
    assert.equal(putCmd.input.KvsARN, kvsArn);
    assert.equal(putCmd.input.Key, '42');
    assert.deepEqual(JSON.parse(putCmd.input.Value || '{}'), {
      domain: 'abc123.lambda-url.ap-northeast-1.on.aws',
      oac: true,
      timeout: 45,
    });
  });

  test('syncCloudFrontSubdomainRouting skips UpdateDistribution and UpdateFunction when already configured', async (t) => {
    const expectedCode = Buffer.from(buildSubdomainRouterFunctionCode());
    const kvsArn = 'arn:aws:cloudfront::123456789012:key-value-store/kvs-existing-id';
    const fnArn = 'arn:aws:cloudfront::123456789012:function/lwf-subdomain-router-e1pdk09eskhj';

    const cfCommands: any[] = [];
    t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
      cfCommands.push(cmd);
      if (cmd instanceof DescribeCfKvsCommand) {
        return {
          ETag: 'KVS-E1',
          KeyValueStore: { Name: cmd.input.Name, ARN: kvsArn, Status: 'READY' },
        };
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

    await syncCloudFrontSubdomainRouting({
      distArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
      endpointUrl: 'https://second.lambda-url.ap-northeast-1.on.aws/',
      subdomain: '43',
      oac: true,
      timeout: 30,
    });

    assert.equal(
      cfCommands.some((c) => c instanceof UpdateDistributionCommand),
      false,
    );
    assert.equal(
      cfCommands.some((c) => c instanceof UpdateCfFunctionCommand),
      false,
    );
    assert.equal(
      cfCommands.some((c) => c instanceof PublishCfFunctionCommand),
      false,
    );
    assert.equal(
      kvsCommands.some((c) => c instanceof PutKeyCommand),
      true,
    );
  });

  test('syncCloudFrontSubdomainRouting checks LIVE stage config and updates/publishes when LIVE KVS association is stale', async (t) => {
    const expectedCode = Buffer.from(buildSubdomainRouterFunctionCode());
    const kvsArn = 'arn:aws:cloudfront::123456789012:key-value-store/kvs-live-id';
    const fnArn = 'arn:aws:cloudfront::123456789012:function/lwf-subdomain-router-e1pdk09eskhj';

    const cfCommands: any[] = [];
    t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
      cfCommands.push(cmd);
      if (cmd instanceof DescribeCfKvsCommand) {
        return {
          ETag: 'KVS-E1',
          KeyValueStore: { Name: cmd.input.Name, ARN: kvsArn, Status: 'READY' },
        };
      }
      if (cmd instanceof DescribeCfFunctionCommand) {
        if (cmd.input.Stage === 'LIVE') {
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

    await syncCloudFrontSubdomainRouting({
      distArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
      endpointUrl: 'https://live-stale.lambda-url.ap-northeast-1.on.aws/',
      subdomain: '55',
      oac: true,
      timeout: 30,
    });

    assert.equal(
      cfCommands.some((c) => c instanceof UpdateCfFunctionCommand),
      true,
    );
    assert.equal(
      cfCommands.some((c) => c instanceof PublishCfFunctionCommand),
      true,
    );
    assert.equal(
      cfCommands.some((c) => c instanceof UpdateDistributionCommand),
      false,
    );
  });

  test('syncCloudFrontSubdomainRouting recovers from FunctionAlreadyExists and UpdateDistribution PreconditionFailed races', async (t) => {
    const expectedCode = Buffer.from(buildSubdomainRouterFunctionCode());
    const kvsArn = 'arn:aws:cloudfront::123456789012:key-value-store/kvs-race2-id';
    const fnArn = 'arn:aws:cloudfront::123456789012:function/lwf-subdomain-router-e1pdk09eskhj';

    let describeFnCalls = 0;
    let getDistCalls = 0;
    let updateDistCalls = 0;

    t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
      if (cmd instanceof DescribeCfKvsCommand) {
        return {
          ETag: 'KVS-E1',
          KeyValueStore: { Name: cmd.input.Name, ARN: kvsArn, Status: 'READY' },
        };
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

    await syncCloudFrontSubdomainRouting({
      distArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
      endpointUrl: 'https://race60.lambda-url.ap-northeast-1.on.aws/',
      subdomain: '60',
      oac: true,
      timeout: 30,
    });

    assert.equal(updateDistCalls, 1);
    assert.equal(getDistCalls, 2);
    assert.deepEqual(putKeys, ['60']);
  });

  test('syncCloudFrontSubdomainRouting rejects when a different viewer-request function is already attached', async (t) => {
    const expectedCode = Buffer.from(buildSubdomainRouterFunctionCode());
    const kvsArn = 'arn:aws:cloudfront::123456789012:key-value-store/kvs-c-id';
    const fnArn = 'arn:aws:cloudfront::123456789012:function/lwf-subdomain-router-e1pdk09eskhj';

    const cfCommands: any[] = [];
    t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
      cfCommands.push(cmd);
      if (cmd instanceof DescribeCfKvsCommand) {
        return {
          ETag: 'KVS-E1',
          KeyValueStore: { Name: cmd.input.Name, ARN: kvsArn, Status: 'READY' },
        };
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
        await syncCloudFrontSubdomainRouting({
          distArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
          endpointUrl: 'https://c.lambda-url.ap-northeast-1.on.aws/',
          subdomain: '44',
          oac: true,
          timeout: 30,
        }),
      /KeyValueStoreArn/,
    );
    assert.equal(
      cfCommands.some((c) => c instanceof UpdateDistributionCommand),
      false,
    );
  });

  test('syncCloudFrontSubdomainRouting only updates KVS when KeyValueStoreArn is explicitly configured', async (t) => {
    const explicitKvsArn = 'arn:aws:cloudfront::123456789012:key-value-store/tf-managed-kvs';

    t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
      throw new Error(
        `CloudFront control plane should not be called, got: ${cmd.constructor.name}`,
      );
    });

    const kvsCommands: any[] = [];
    t.mock.method(CloudFrontKeyValueStoreClient.prototype, 'send', async (cmd: any) => {
      kvsCommands.push(cmd);
      if (cmd instanceof DescribeKvsDataCommand) return { ETag: 'TF-ETAG-1' };
      if (cmd instanceof PutKeyCommand) return { ETag: 'TF-ETAG-2' };
      throw new Error(`Unexpected KVS command: ${cmd.constructor.name}`);
    });

    await syncCloudFrontSubdomainRouting({
      distArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
      endpointUrl: 'https://explicit.lambda-url.ap-northeast-1.on.aws/',
      subdomain: 'feat-auth',
      oac: false,
      timeout: 30,
      keyValueStoreArn: explicitKvsArn,
    });

    const putCmd = kvsCommands.find((c) => c instanceof PutKeyCommand) as PutKeyCommand | undefined;
    assert.ok(putCmd);
    assert.equal(putCmd.input.KvsARN, explicitKvsArn);
    assert.equal(putCmd.input.Key, 'feat-auth');
    assert.deepEqual(JSON.parse(putCmd.input.Value || '{}'), {
      domain: 'explicit.lambda-url.ap-northeast-1.on.aws',
      oac: false,
      timeout: 30,
    });
  });

  test('cleanupCloudFrontSubdomainRouting deletes KVS key without touching CloudFront Distribution', async (t) => {
    const kvsArn = 'arn:aws:cloudfront::123456789012:key-value-store/kvs-clean-id';
    const cfCommands: any[] = [];
    t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
      cfCommands.push(cmd);
      if (cmd instanceof DescribeCfKvsCommand) {
        return {
          ETag: 'KVS-E',
          KeyValueStore: { Name: cmd.input.Name, ARN: kvsArn, Status: 'READY' },
        };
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

    await cleanupCloudFrontSubdomainRouting({
      distArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
      subdomain: '42',
    });

    assert.deepEqual(deletedKeys, ['42']);
    assert.equal(
      cfCommands.some((c) => c instanceof GetDistributionConfigCommand),
      false,
    );
    assert.equal(
      cfCommands.some((c) => c instanceof UpdateDistributionCommand),
      false,
    );
  });

  test('cleanupCloudFrontSubdomainRouting with explicit KeyValueStoreArn skips all CloudFront control-plane calls', async (t) => {
    const explicitKvsArn =
      'arn:aws:cloudfront::123456789012:key-value-store/99999999-aaaa-bbbb-cccc-dddddddddddd';

    t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
      throw new Error(
        `CloudFront control plane should not be called, got: ${cmd.constructor.name}`,
      );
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

    await cleanupCloudFrontSubdomainRouting({
      distArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
      subdomain: 'pr-77',
      keyValueStoreArn: explicitKvsArn,
    });

    assert.deepEqual(deleted, [{ kvsArn: explicitKvsArn, key: 'pr-77' }]);
  });

  test('cleanupCloudFrontSubdomainRouting succeeds gracefully when KVS does not exist', async (t) => {
    t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
      if (cmd instanceof DescribeCfKvsCommand) {
        const err: any = new Error('Entity not found');
        err.name = 'EntityNotFound';
        throw err;
      }
      throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
    });

    await cleanupCloudFrontSubdomainRouting({
      distArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
      subdomain: '42',
    });
  });
});
