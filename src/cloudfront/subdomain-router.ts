/**
 * CloudFront Subdomain Routing module using CloudFront KeyValueStore (KVS)
 * and CloudFront Functions 2.0 (`cf.updateRequestOrigin()`).
 *
 * Keeps DistributionConfig.Origins untouched so Terraform-managed distributions
 * experience zero origin drift while supporting concurrent multi-subdomain previews.
 */

import {
  type CloudFrontClient,
  GetDistributionConfigCommand,
  UpdateDistributionCommand,
  CreateFunctionCommand as CreateCfFunctionCommand,
  DescribeFunctionCommand as DescribeCfFunctionCommand,
  GetFunctionCommand as GetCfFunctionCommand,
  UpdateFunctionCommand as UpdateCfFunctionCommand,
  PublishFunctionCommand as PublishCfFunctionCommand,
  CreateKeyValueStoreCommand,
  DescribeKeyValueStoreCommand as DescribeCfKvsCommand,
} from '@aws-sdk/client-cloudfront';
import {
  type CloudFrontKeyValueStoreClient,
  DescribeKeyValueStoreCommand as DescribeKvsDataCommand,
  PutKeyCommand,
  DeleteKeyCommand,
} from '@aws-sdk/client-cloudfront-keyvaluestore';
import * as ui from '../ui.js';
import {
  type CloudFrontClientBundle,
  createCloudFrontClient,
  createCloudFrontKvsClient,
} from './client.js';

export interface SubdomainRouteEntry {
  domain: string;
  oac: boolean;
  timeout: number;
}

export interface SyncCloudFrontSubdomainRoutingOptions {
  distArn: string;
  endpointUrl: string;
  subdomain: string;
  oac: boolean;
  timeout: number;
  keyValueStoreArn?: string;
}

export interface CleanupCloudFrontSubdomainRoutingOptions {
  distArn: string;
  subdomain: string;
  keyValueStoreArn?: string;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Get CloudFront KeyValueStore name for subdomain routing on a distribution.
 */
export function getKvsName(distId: string): string {
  return `lwf-routes-${distId.slice(0, 12).toLowerCase()}`;
}

/**
 * Get CloudFront Function name for subdomain routing on a distribution.
 */
export function getSubdomainRouterFunctionName(distId: string): string {
  return `lwf-subdomain-router-${distId.slice(0, 12).toLowerCase()}`;
}

/**
 * Build static CloudFront Functions 2.0 router code using KeyValueStore and cf.updateRequestOrigin().
 */
export function buildSubdomainRouterFunctionCode(): string {
  return `import cf from 'cloudfront';

const kvsHandle = cf.kvs();

async function handler(event) {
  var request = event.request;
  if (request.headers['x-lwf-routed-subdomain']) {
    delete request.headers['x-lwf-routed-subdomain'];
  }
  var host = request.headers.host ? request.headers.host.value : '';
  var sub = host.split('.')[0];
  if (!sub) {
    return request;
  }

  var raw;
  try {
    raw = await kvsHandle.get(sub);
  } catch (e) {
    return request;
  }
  if (!raw) {
    return request;
  }

  var domain = '';
  var oac = true;
  var timeout = 30;
  try {
    var parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.domain) {
      domain = parsed.domain;
      if (typeof parsed.oac === 'boolean') {
        oac = parsed.oac;
      }
      if (typeof parsed.timeout === 'number' && parsed.timeout >= 1 && parsed.timeout <= 120) {
        timeout = parsed.timeout;
      }
    } else if (typeof parsed === 'string') {
      domain = parsed;
    }
  } catch (e) {
    domain = raw;
  }

  if (!domain) {
    return request;
  }

  cf.updateRequestOrigin({
    domainName: domain,
    customOriginConfig: {
      port: 443,
      protocol: 'https',
      sslProtocols: ['TLSv1.2'],
    },
    timeouts: {
      readTimeout: timeout,
      keepAliveTimeout: 5,
    },
    customHeaders: {
      'x-lwf-routed-subdomain': sub,
    },
    originAccessControlConfig: oac
      ? {
          enabled: true,
          signingBehavior: 'always',
          signingProtocol: 'sigv4',
          originType: 'lambda',
        }
      : {
          enabled: false,
        },
  });

  return request;
}`;
}

/**
 * Ensure the CloudFront KeyValueStore for subdomain routing exists and is READY.
 */
export async function ensureCloudFrontKvs(
  distId: string,
  options?: {
    cfClient?: CloudFrontClient;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<string> {
  const cf = options?.cfClient ?? createCloudFrontClient();
  const sleep = options?.sleep ?? defaultSleep;
  const kvsName = getKvsName(distId);

  const waitUntilReady = async (initialArn?: string, initialStatus?: string): Promise<string> => {
    let arn = initialArn;
    let status = initialStatus;
    for (let attempt = 0; attempt < 15; attempt++) {
      if (arn && (!status || status === 'READY')) {
        return arn;
      }
      if (status === 'FAILED') {
        throw new Error(`CloudFront KeyValueStore '${kvsName}' entered FAILED state.`);
      }
      await sleep(2000);
      const desc = await cf.send(new DescribeCfKvsCommand({ Name: kvsName }));
      arn = desc.KeyValueStore?.ARN || arn;
      status = desc.KeyValueStore?.Status;
    }
    if (arn && (!status || status === 'READY')) {
      return arn;
    }
    throw new Error(
      `Timed out waiting for CloudFront KeyValueStore '${kvsName}' to become READY (status: ${status || 'unknown'}).`,
    );
  };

  try {
    const existing = await cf.send(new DescribeCfKvsCommand({ Name: kvsName }));
    if (existing.KeyValueStore?.ARN) {
      return await waitUntilReady(existing.KeyValueStore.ARN, existing.KeyValueStore.Status);
    }
  } catch (err: any) {
    if (err.name !== 'EntityNotFound' && err.name !== 'ResourceNotFoundException') {
      throw err;
    }
  }

  ui.info(`Creating CloudFront KeyValueStore: ${ui.colors.bold(kvsName)}...`);
  try {
    const created = await cf.send(
      new CreateKeyValueStoreCommand({
        Name: kvsName,
        Comment: 'Dynamic Subdomain Routing table managed by lwf',
      }),
    );
    const arn = await waitUntilReady(created.KeyValueStore?.ARN, created.KeyValueStore?.Status);
    ui.success(`CloudFront KeyValueStore ready: ${ui.colors.dim(arn)}`);
    return arn;
  } catch (err: any) {
    if (err.name === 'EntityAlreadyExists') {
      const raced = await cf.send(new DescribeCfKvsCommand({ Name: kvsName }));
      if (raced.KeyValueStore?.ARN) {
        return await waitUntilReady(raced.KeyValueStore.ARN, raced.KeyValueStore.Status);
      }
    }
    throw err;
  }
}

/**
 * Upsert a subdomain route entry into CloudFront KeyValueStore with ETag conflict retries.
 */
export async function upsertSubdomainRouteInKvs(
  kvsArn: string,
  subdomain: string,
  entry: SubdomainRouteEntry,
  kvsClient?: CloudFrontKeyValueStoreClient,
): Promise<void> {
  const kvs = kvsClient ?? createCloudFrontKvsClient();
  const value = JSON.stringify(entry);
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const desc = await kvs.send(new DescribeKvsDataCommand({ KvsARN: kvsArn }));
    if (!desc.ETag) {
      throw new Error(`Failed to retrieve ETag for CloudFront KeyValueStore '${kvsArn}'.`);
    }
    try {
      await kvs.send(
        new PutKeyCommand({
          KvsARN: kvsArn,
          Key: subdomain,
          Value: value,
          IfMatch: desc.ETag,
        }),
      );
      return;
    } catch (err: any) {
      if (err.name === 'ConflictException' && attempt < maxAttempts) {
        continue;
      }
      throw err;
    }
  }
}

/**
 * Delete a subdomain route entry from CloudFront KeyValueStore with ETag conflict retries.
 */
export async function deleteSubdomainRouteFromKvs(
  kvsArn: string,
  subdomain: string,
  kvsClient?: CloudFrontKeyValueStoreClient,
): Promise<void> {
  const kvs = kvsClient ?? createCloudFrontKvsClient();
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let desc: { ETag?: string };
    try {
      desc = await kvs.send(new DescribeKvsDataCommand({ KvsARN: kvsArn }));
    } catch (err: any) {
      if (err.name === 'ResourceNotFoundException') {
        return;
      }
      throw err;
    }
    if (!desc.ETag) {
      throw new Error(`Failed to retrieve ETag for CloudFront KeyValueStore '${kvsArn}'.`);
    }
    try {
      await kvs.send(
        new DeleteKeyCommand({
          KvsARN: kvsArn,
          Key: subdomain,
          IfMatch: desc.ETag,
        }),
      );
      return;
    } catch (err: any) {
      if (err.name === 'ResourceNotFoundException') {
        return;
      }
      if (err.name === 'ConflictException' && attempt < maxAttempts) {
        continue;
      }
      throw err;
    }
  }
}

/**
 * Ensure the static subdomain router CloudFront Function exists in LIVE stage and is linked to KVS.
 */
export async function ensureLiveSubdomainRouterFunction(
  distId: string,
  kvsArn: string,
  cfClient?: CloudFrontClient,
): Promise<string> {
  const cf = cfClient ?? createCloudFrontClient();
  const fnName = getSubdomainRouterFunctionName(distId);
  const fnCodeStr = buildSubdomainRouterFunctionCode();
  const fnCode = Buffer.from(fnCodeStr);
  const desiredFnConfig = {
    Comment: 'Dynamic Subdomain Routing managed by lwf (KVS + updateRequestOrigin)',
    Runtime: 'cloudfront-js-2.0' as const,
    KeyValueStoreAssociations: {
      Quantity: 1,
      Items: [{ KeyValueStoreARN: kvsArn }],
    },
  };

  const checkLiveMatches = async (): Promise<{ matched: boolean; arn: string } | null> => {
    try {
      const liveDesc = await cf.send(
        new DescribeCfFunctionCommand({ Name: fnName, Stage: 'LIVE' }),
      );
      const liveArn = liveDesc.FunctionSummary?.FunctionMetadata?.FunctionARN || '';
      const liveConfig = liveDesc.FunctionSummary?.FunctionConfig;
      const runtimeMatches = liveConfig?.Runtime === 'cloudfront-js-2.0';
      const kvsMatches = (liveConfig?.KeyValueStoreAssociations?.Items || []).some(
        (a) => a.KeyValueStoreARN === kvsArn,
      );

      let codeMatches = false;
      if (runtimeMatches && kvsMatches) {
        try {
          const liveFn = await cf.send(new GetCfFunctionCommand({ Name: fnName, Stage: 'LIVE' }));
          if (liveFn.FunctionCode) {
            codeMatches = Buffer.from(liveFn.FunctionCode).toString('utf-8') === fnCodeStr;
          }
        } catch {
          codeMatches = false;
        }
      }
      return { matched: runtimeMatches && kvsMatches && codeMatches, arn: liveArn };
    } catch (err: any) {
      if (err.name === 'NoSuchFunctionExists') {
        return null;
      }
      throw err;
    }
  };

  const updateAndPublishExisting = async (): Promise<string> => {
    const devDesc = await cf.send(
      new DescribeCfFunctionCommand({ Name: fnName, Stage: 'DEVELOPMENT' }),
    );
    const existingArn = devDesc.FunctionSummary?.FunctionMetadata?.FunctionARN || '';
    const updateRes = await cf.send(
      new UpdateCfFunctionCommand({
        Name: fnName,
        IfMatch: devDesc.ETag,
        FunctionConfig: desiredFnConfig,
        FunctionCode: fnCode,
      }),
    );
    const pub = await cf.send(
      new PublishCfFunctionCommand({ Name: fnName, IfMatch: updateRes.ETag }),
    );
    return (
      pub.FunctionSummary?.FunctionMetadata?.FunctionARN ||
      updateRes.FunctionSummary?.FunctionMetadata?.FunctionARN ||
      existingArn
    );
  };

  const liveCheck = await checkLiveMatches();
  if (liveCheck?.matched) {
    return liveCheck.arn;
  }

  if (liveCheck !== null) {
    return await updateAndPublishExisting();
  }

  try {
    const createRes = await cf.send(
      new CreateCfFunctionCommand({
        Name: fnName,
        FunctionConfig: desiredFnConfig,
        FunctionCode: fnCode,
      }),
    );
    const pub = await cf.send(
      new PublishCfFunctionCommand({ Name: fnName, IfMatch: createRes.ETag }),
    );
    return (
      pub.FunctionSummary?.FunctionMetadata?.FunctionARN ||
      createRes.FunctionSummary?.FunctionMetadata?.FunctionARN ||
      ''
    );
  } catch (err: any) {
    if (err.name === 'FunctionAlreadyExists') {
      const racedLive = await checkLiveMatches();
      if (racedLive?.matched) {
        return racedLive.arn;
      }
      return await updateAndPublishExisting();
    }
    throw err;
  }
}

/**
 * Attach the static router function to DefaultCacheBehavior viewer-request if not already attached.
 * Never mutates DistributionConfig.Origins.
 */
export async function attachSubdomainRouterFunctionToDistribution(
  distId: string,
  fnName: string,
  functionArn: string,
  cfClient?: CloudFrontClient,
): Promise<void> {
  const cf = cfClient ?? createCloudFrontClient();

  for (let attempt = 1; attempt <= 2; attempt++) {
    const { DistributionConfig, ETag } = await cf.send(
      new GetDistributionConfigCommand({ Id: distId }),
    );

    if (!DistributionConfig) {
      throw new Error(`Failed to retrieve configuration for CloudFront distribution ${distId}`);
    }

    if (!DistributionConfig.DefaultCacheBehavior) {
      return;
    }

    const currentAssoc = DistributionConfig.DefaultCacheBehavior.FunctionAssociations?.Items || [];
    const hasLwfAssoc = currentAssoc.some(
      (a) => a.EventType === 'viewer-request' && a.FunctionARN?.includes(fnName),
    );

    if (hasLwfAssoc) {
      return;
    }

    const conflictingAssoc = currentAssoc.find((a) => a.EventType === 'viewer-request');
    if (conflictingAssoc) {
      throw new Error(
        `CloudFront distribution '${distId}' already has a viewer-request function (${conflictingAssoc.FunctionARN}) attached to DefaultCacheBehavior. Integrate KVS lookup into that function and configure CloudFront.SubdomainRouting.KeyValueStoreArn to manage routes without modifying the distribution.`,
      );
    }

    ui.info(
      `Attaching CloudFront router function '${ui.colors.bold(fnName)}' to distribution ${ui.colors.bold(distId)}...`,
    );
    const nextAssoc = [
      ...currentAssoc,
      {
        EventType: 'viewer-request' as const,
        FunctionARN: functionArn,
      },
    ];
    DistributionConfig.DefaultCacheBehavior.FunctionAssociations = {
      Quantity: nextAssoc.length,
      Items: nextAssoc,
    };

    try {
      await cf.send(
        new UpdateDistributionCommand({
          Id: distId,
          DistributionConfig,
          IfMatch: ETag,
        }),
      );
      return;
    } catch (err: any) {
      if (
        (err.name === 'PreconditionFailed' || err.name === 'InvalidIfMatchVersion') &&
        attempt < 2
      ) {
        continue;
      }
      throw err;
    }
  }
}

/**
 * Sync CloudFront Subdomain Routing using KeyValueStore + cf.updateRequestOrigin().
 * Never mutates DistributionConfig.Origins.
 */
export async function syncCloudFrontSubdomainRouting(
  options: SyncCloudFrontSubdomainRoutingOptions,
  deps?: {
    cfClient?: CloudFrontClient;
    kvsClient?: CloudFrontKeyValueStoreClient;
    clients?: CloudFrontClientBundle;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<void> {
  const distId = options.distArn.split('/').pop() || options.distArn;
  const domainName = options.endpointUrl.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const timeout = Math.min(options.timeout, 60);
  const resolveKvsClient = () => deps?.kvsClient ?? deps?.clients?.getKvsClient();

  if (options.keyValueStoreArn) {
    ui.info(
      `Updating CloudFront KeyValueStore route for ${ui.colors.cyan(options.subdomain)} -> ${ui.colors.dim(domainName)}...`,
    );
    await upsertSubdomainRouteInKvs(
      options.keyValueStoreArn,
      options.subdomain,
      { domain: domainName, oac: options.oac, timeout },
      resolveKvsClient(),
    );
    ui.success(
      `CloudFront KeyValueStore updated with routing for ${ui.colors.cyan(options.subdomain)}!`,
    );
    return;
  }

  const cf = deps?.cfClient ?? deps?.clients?.getCloudFrontClient() ?? createCloudFrontClient();
  const fnName = getSubdomainRouterFunctionName(distId);

  const kvsArn = await ensureCloudFrontKvs(distId, { cfClient: cf, sleep: deps?.sleep });
  const functionArn = await ensureLiveSubdomainRouterFunction(distId, kvsArn, cf);

  if (functionArn) {
    await attachSubdomainRouterFunctionToDistribution(distId, fnName, functionArn, cf);
  }

  await upsertSubdomainRouteInKvs(
    kvsArn,
    options.subdomain,
    { domain: domainName, oac: options.oac, timeout },
    resolveKvsClient(),
  );
  ui.success(
    `CloudFront distribution ${ui.colors.bold(distId)} updated with KVS routing for ${ui.colors.cyan(
      options.subdomain,
    )}!`,
  );
}

/**
 * Remove Subdomain Routing entry from CloudFront KeyValueStore on destroy.
 * Never mutates DistributionConfig.
 */
export async function cleanupCloudFrontSubdomainRouting(
  options: CleanupCloudFrontSubdomainRoutingOptions,
  deps?: {
    cfClient?: CloudFrontClient;
    kvsClient?: CloudFrontKeyValueStoreClient;
    clients?: CloudFrontClientBundle;
  },
): Promise<void> {
  const distId = options.distArn.split('/').pop() || options.distArn;

  try {
    let kvsArn = options.keyValueStoreArn;
    if (!kvsArn) {
      const cf = deps?.cfClient ?? deps?.clients?.getCloudFrontClient() ?? createCloudFrontClient();
      const kvsName = getKvsName(distId);
      try {
        const desc = await cf.send(new DescribeCfKvsCommand({ Name: kvsName }));
        kvsArn = desc.KeyValueStore?.ARN;
      } catch (err: any) {
        if (err.name === 'EntityNotFound' || err.name === 'ResourceNotFoundException') {
          return;
        }
        throw err;
      }
    }

    if (!kvsArn) {
      return;
    }

    await deleteSubdomainRouteFromKvs(
      kvsArn,
      options.subdomain,
      deps?.kvsClient ?? deps?.clients?.getKvsClient(),
    );
    ui.success(
      `Removed subdomain route '${options.subdomain}' from CloudFront KeyValueStore for distribution ${distId}.`,
    );
  } catch (err: any) {
    ui.warn(`Could not clean up CloudFront subdomain route: ${err.message}`);
  }
}
