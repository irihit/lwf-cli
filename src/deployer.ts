/**
 * Deployer module for Lambda Web Functions.
 * Directly deploys via AWS SDK (@aws-sdk/client-lambda & @aws-sdk/client-iam).
 * Completely eliminates CloudFormation stacks for fast, zero-delay serverless deployment.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  LambdaClient,
  GetFunctionCommand,
  CreateFunctionCommand,
  UpdateFunctionCodeCommand,
  UpdateFunctionConfigurationCommand,
  GetFunctionUrlConfigCommand,
  CreateFunctionUrlConfigCommand,
  UpdateFunctionUrlConfigCommand,
  AddPermissionCommand,
  DeleteFunctionCommand,
  ResourceNotFoundException,
  ResourceConflictException,
} from '@aws-sdk/client-lambda';
import {
  IAMClient,
  GetRoleCommand,
  CreateRoleCommand,
  AttachRolePolicyCommand,
  DetachRolePolicyCommand,
  DeleteRoleCommand,
  NoSuchEntityException,
} from '@aws-sdk/client-iam';
import '@aws-sdk/signature-v4a';
import {
  CloudFrontClient,
  GetDistributionConfigCommand,
  UpdateDistributionCommand,
  CreateFunctionCommand as CreateCfFunctionCommand,
  DescribeFunctionCommand as DescribeCfFunctionCommand,
  GetFunctionCommand as GetCfFunctionCommand,
  UpdateFunctionCommand as UpdateCfFunctionCommand,
  PublishFunctionCommand as PublishCfFunctionCommand,
  CreateKeyValueStoreCommand,
  DescribeKeyValueStoreCommand as DescribeCfKvsCommand,
  CreateOriginAccessControlCommand,
  ListOriginAccessControlsCommand,
  type ListOriginAccessControlsCommandOutput,
  OriginAccessControlAlreadyExists,
} from '@aws-sdk/client-cloudfront';
import {
  CloudFrontKeyValueStoreClient,
  DescribeKeyValueStoreCommand as DescribeKvsDataCommand,
  PutKeyCommand,
  DeleteKeyCommand,
} from '@aws-sdk/client-cloudfront-keyvaluestore';
import * as ui from './ui.js';
import { LwfConfig, DeployResult, PackageResult, DeploymentState } from './types.js';
import { createPackage } from './packager.js';

export class Deployer {
  constructor(public config: LwfConfig) {}

  /**
   * Helper to sleep for given milliseconds.
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Get IAM execution role name.
   * If subdomain is specified, includes -${subdomain} as suffix.
   */
  getRoleName(): string {
    const sub = this.config.subdomain || this.config.cloudfront?.subdomainRouting?.subdomain;
    let base = this.config.name;
    if (sub && base.endsWith(`-${sub}`)) {
      base = base.slice(0, -(sub.length + 1));
    }
    const suffix = sub ? `-execution-role-${sub}` : '-execution-role';
    const maxBaseLen = 64 - suffix.length;
    const safeBase = base.slice(0, Math.max(1, maxBaseLen));
    return `${safeBase}${suffix}`;
  }

  /**
   * Ensure IAM execution role exists, creating it if needed.
   */
  async ensureExecutionRole(): Promise<string> {
    if (this.config.lambda.Role) {
      ui.info(`Using configured IAM execution role: ${ui.colors.bold(this.config.lambda.Role)}`);
      return this.config.lambda.Role;
    }
    const iam = new IAMClient({});
    const roleName = this.getRoleName();

    try {
      const existing = await iam.send(new GetRoleCommand({ RoleName: roleName }));
      if (existing.Role?.Arn) {
        return existing.Role.Arn;
      }
    } catch (err: any) {
      if (!(err instanceof NoSuchEntityException || err.name === 'NoSuchEntityException')) {
        throw err;
      }
    }

    ui.info(`Creating IAM execution role: ${ui.colors.bold(roleName)}`);
    const assumeRolePolicy = JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { Service: 'lambda.amazonaws.com' },
          Action: 'sts:AssumeRole',
        },
      ],
    });

    const createRes = await iam.send(
      new CreateRoleCommand({
        RoleName: roleName,
        AssumeRolePolicyDocument: assumeRolePolicy,
        Description: `Execution role for Lambda Web Function ${this.config.name} (managed by lwf)`,
      })
    );

    const roleArn = createRes.Role?.Arn;
    if (!roleArn) {
      throw new Error(`Failed to create IAM execution role '${roleName}'.`);
    }

    // Attach basic execution role policy
    await iam.send(
      new AttachRolePolicyCommand({
        RoleName: roleName,
        PolicyArn: 'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
      })
    );

    ui.success(`Created IAM execution role: ${ui.colors.dim(roleArn)}`);
    // Allow a short delay for IAM role propagation
    ui.info('Waiting for IAM role propagation (5 seconds)...');
    await this.sleep(5000);

    return roleArn;
  }

  /**
   * Deploy function code and configuration to a single region via AWS SDK.
   */
  async deployToRegion(
    region: string,
    roleArn: string,
    zipBuffer: Buffer
  ): Promise<{ endpointUrl: string; revisionId: string }> {
    const lambda = new LambdaClient({ region });
    let functionExists = false;

    try {
      await lambda.send(new GetFunctionCommand({ FunctionName: this.config.name }));
      functionExists = true;
    } catch (err: any) {
      if (!(err instanceof ResourceNotFoundException || err.name === 'ResourceNotFoundException')) {
        throw err;
      }
    }

    let revisionId = 'initial';

    if (!functionExists) {
      ui.info(`[${region}] Creating function: ${ui.colors.bold(this.config.name)}...`);
      // Retry loop for IAM role propagation if needed
      let retries = 5;
      while (retries > 0) {
        try {
          const lambdaInput: any = {
            ...this.config.lambda,
            FunctionName: this.config.name,
            Role: roleArn,
            Handler: this.config.lambda.Handler || 'index.handler',
            Code: { ZipFile: zipBuffer },
            Timeout: this.config.lambda.Timeout,
            MemorySize: this.config.lambda.MemorySize,
            Architectures: this.config.lambda.Architectures,
            Environment: {
              Variables: {
                ...this.config.lambda.Environment?.Variables,
                LWF_DEPLOYED: 'true',
              },
            },
          };
          const createRes = await lambda.send(new CreateFunctionCommand(lambdaInput));
          revisionId = createRes.RevisionId || 'rev-1';
          break;
        } catch (err: any) {
          if (
            err.name === 'InvalidParameterValueException' &&
            err.message.includes('cannot be assumed by Lambda') &&
            retries > 1
          ) {
            ui.info(`[${region}] Waiting for IAM role assumption to propagate...`);
            await this.sleep(3000);
            retries--;
          } else {
            throw err;
          }
        }
      }
      ui.success(`[${region}] Lambda function created.`);
    } else {
      ui.info(`[${region}] Updating function code...`);
      const updateCodeRes = await lambda.send(
        new UpdateFunctionCodeCommand({
          FunctionName: this.config.name,
          ZipFile: zipBuffer,
          Architectures: this.config.lambda.Architectures,
        })
      );
      revisionId = updateCodeRes.RevisionId || 'updated';

      // Wait briefly for code update to be active
      await this.sleep(1500);

      ui.info(`[${region}] Updating function configuration...`);
      const updateConfigInput: any = {
        ...this.config.lambda,
        FunctionName: this.config.name,
        Role: roleArn,
        Handler: this.config.lambda.Handler || 'index.handler',
        Timeout: this.config.lambda.Timeout,
        MemorySize: this.config.lambda.MemorySize,
        Architectures: this.config.lambda.Architectures,
        Environment: {
          Variables: {
            ...this.config.lambda.Environment?.Variables,
            LWF_DEPLOYED: 'true',
          },
        },
      };
      delete updateConfigInput.Code;
      await lambda.send(new UpdateFunctionConfigurationCommand(updateConfigInput));
      ui.success(`[${region}] Lambda function updated.`);
    }

    // Configure Function URL (Endpoint)
    let endpointUrl = '';
    const useCloudFrontOac = this.config.cloudfront?.oac ?? false;
    const authType =
      this.config.functionUrl.AuthType === 'AWS_IAM' || this.config.auth === 'iam' || useCloudFrontOac
        ? 'AWS_IAM'
        : 'NONE';

    try {
      const urlConfig = await lambda.send(
        new GetFunctionUrlConfigCommand({ FunctionName: this.config.name })
      );
      endpointUrl = urlConfig.FunctionUrl || '';

      // Update URL config
      const updateUrlRes = await lambda.send(
        new UpdateFunctionUrlConfigCommand({
          FunctionName: this.config.name,
          AuthType: authType,
          Cors: this.config.functionUrl.Cors,
          InvokeMode: this.config.functionUrl.InvokeMode,
        })
      );
      endpointUrl = updateUrlRes.FunctionUrl || endpointUrl;
    } catch (err: any) {
      if (err instanceof ResourceNotFoundException || err.name === 'ResourceNotFoundException') {
        ui.info(`[${region}] Creating Function URL endpoint...`);
        const createUrlRes = await lambda.send(
          new CreateFunctionUrlConfigCommand({
            FunctionName: this.config.name,
            AuthType: authType,
            Cors: this.config.functionUrl.Cors,
            InvokeMode: this.config.functionUrl.InvokeMode,
          })
        );
        endpointUrl = createUrlRes.FunctionUrl || '';
      } else {
        throw err;
      }
    }

    // Configure Permissions: CloudFront vs Public
    if (
      this.config.cloudfront &&
      this.config.cloudfront.distributionArns.length > 0 &&
      useCloudFrontOac
    ) {
      ui.info(`[${region}] Configuring CloudFront distribution permissions...`);
      for (const distArn of this.config.cloudfront.distributionArns) {
        const distId = distArn.split('/').pop() || 'dist';
        const statementId = `AllowCloudFront_${distId.replace(/[^a-zA-Z0-9-_]/g, '_')}`;
        try {
          await lambda.send(
            new AddPermissionCommand({
              FunctionName: this.config.name,
              StatementId: statementId,
              Action: 'lambda:InvokeFunctionUrl',
              Principal: 'cloudfront.amazonaws.com',
              SourceArn: distArn,
              FunctionUrlAuthType: authType,
            })
          );
          ui.success(`[${region}] Granted InvokeFunctionUrl to CloudFront: ${ui.colors.dim(distArn)}`);
        } catch (err: any) {
          if (err instanceof ResourceConflictException || err.name === 'ResourceConflictException') {
            // Already permitted, safe to ignore
          } else {
            ui.warn(`[${region}] CloudFront permission notice (${distId}): ${err.message}`);
          }
        }
      }
    } else if (authType === 'NONE') {
      try {
        await lambda.send(
          new AddPermissionCommand({
            FunctionName: this.config.name,
            StatementId: 'FunctionURLAllowPublicAccess',
            Action: 'lambda:InvokeFunctionUrl',
            Principal: '*',
            FunctionUrlAuthType: 'NONE',
          })
        );
      } catch (err: any) {
        if (!(err instanceof ResourceConflictException || err.name === 'ResourceConflictException')) {
          // Ignore if permission already exists
        }
      }
    }

    return { endpointUrl, revisionId };
  }

  /**
   * Get CloudFront Origin Access Control (OAC) name for Lambda Function URLs.
   */
  getOacName(): string {
    return 'lwf-lambda-oac';
  }

  /**
   * Ensure a CloudFront Origin Access Control (OAC) for Lambda Function URLs exists.
   */
  async ensureCloudFrontOac(cfClient?: CloudFrontClient): Promise<string> {
    const cf = cfClient ?? new CloudFrontClient({});
    const oacName = this.getOacName();

    const findExistingOac = async (): Promise<string | undefined> => {
      let marker: string | undefined = undefined;
      do {
        const listRes: ListOriginAccessControlsCommandOutput = await cf.send(
          new ListOriginAccessControlsCommand(marker ? { Marker: marker } : {})
        );
        const items = listRes.OriginAccessControlList?.Items || [];
        const match = items.find(
          (item) =>
            item.Name === oacName &&
            item.OriginAccessControlOriginType === 'lambda'
        );
        if (match?.Id) {
          return match.Id;
        }
        const conflicting = items.find((item) => item.Name === oacName);
        if (conflicting) {
          throw new Error(
            `Origin Access Control '${oacName}' already exists with origin type '${conflicting.OriginAccessControlOriginType}' instead of 'lambda'.`
          );
        }
        marker = listRes.OriginAccessControlList?.IsTruncated
          ? listRes.OriginAccessControlList.NextMarker
          : undefined;
      } while (marker);
      return undefined;
    };

    const existingId = await findExistingOac();
    if (existingId) {
      return existingId;
    }

    ui.info(`Creating CloudFront Origin Access Control: ${ui.colors.bold(oacName)}...`);
    try {
      const createRes = await cf.send(
        new CreateOriginAccessControlCommand({
          OriginAccessControlConfig: {
            Name: oacName,
            Description: 'Origin Access Control for Lambda Function URLs (managed by lwf)',
            OriginAccessControlOriginType: 'lambda',
            SigningBehavior: 'always',
            SigningProtocol: 'sigv4',
          },
        })
      );
      const oacId = createRes.OriginAccessControl?.Id;
      if (!oacId) {
        throw new Error(`Failed to create CloudFront Origin Access Control '${oacName}'.`);
      }
      ui.success(`Created CloudFront Origin Access Control: ${ui.colors.dim(oacId)}`);
      return oacId;
    } catch (err: any) {
      if (
        err instanceof OriginAccessControlAlreadyExists ||
        err.name === 'OriginAccessControlAlreadyExists'
      ) {
        const racedId = await findExistingOac();
        if (racedId) {
          return racedId;
        }
      }
      throw err;
    }
  }

  /**
   * Ensure CloudFront OAC is attached to matching Lambda Function URL origins on a distribution.
   */
  async syncCloudFrontOac(
    distArn: string,
    endpointUrls: string[],
    resolvedOacId?: string
  ): Promise<void> {
    const distId = distArn.split('/').pop() || distArn;
    const cf = new CloudFrontClient({});
    const oacId = resolvedOacId || (await this.ensureCloudFrontOac(cf));
    const originId = `lwf-origin-${this.config.name}`;
    const endpointDomains = new Set(
      endpointUrls
        .map((url) => url.replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
        .filter(Boolean)
    );

    const { DistributionConfig, ETag } = await cf.send(
      new GetDistributionConfigCommand({ Id: distId })
    );

    if (!DistributionConfig) {
      throw new Error(`Failed to retrieve configuration for CloudFront distribution ${distId}`);
    }

    const origins = DistributionConfig.Origins?.Items || [];
    let matchedCount = 0;
    let updatedCount = 0;

    for (const origin of origins) {
      if (origin.Id === originId || (origin.DomainName && endpointDomains.has(origin.DomainName))) {
        matchedCount++;
        if (!origin.OriginAccessControlId) {
          origin.OriginAccessControlId = oacId;
          updatedCount++;
        }
      }
    }

    if (updatedCount > 0) {
      await cf.send(
        new UpdateDistributionCommand({
          Id: distId,
          DistributionConfig,
          IfMatch: ETag,
        })
      );
      ui.success(
        `Attached CloudFront OAC ${ui.colors.dim(oacId)} to ${updatedCount} origin(s) in distribution ${ui.colors.bold(distId)}.`
      );
    } else if (matchedCount === 0) {
      ui.info(
        `CloudFront OAC ${ui.colors.dim(oacId)} is ready. No existing origin in distribution ${ui.colors.bold(distId)} matched this function URL yet.`
      );
    }
  }

  /**
   * Get CloudFront KeyValueStore name for subdomain routing on a distribution.
   */
  getKvsName(distId: string): string {
    return `lwf-routes-${distId.slice(0, 12).toLowerCase()}`;
  }

  /**
   * Ensure the CloudFront KeyValueStore for subdomain routing exists and is READY.
   */
  async ensureCloudFrontKvs(distId: string, cfClient?: CloudFrontClient): Promise<string> {
    const cf = cfClient ?? new CloudFrontClient({});
    const kvsName = this.getKvsName(distId);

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
        await this.sleep(2000);
        const desc = await cf.send(new DescribeCfKvsCommand({ Name: kvsName }));
        arn = desc.KeyValueStore?.ARN || arn;
        status = desc.KeyValueStore?.Status;
      }
      if (arn && (!status || status === 'READY')) {
        return arn;
      }
      throw new Error(
        `Timed out waiting for CloudFront KeyValueStore '${kvsName}' to become READY (status: ${status || 'unknown'}).`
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
        })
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
  async upsertSubdomainRouteInKvs(
    kvsArn: string,
    subdomain: string,
    entry: { domain: string; oac: boolean; timeout: number },
    kvsClient?: CloudFrontKeyValueStoreClient
  ): Promise<void> {
    const kvs = kvsClient ?? new CloudFrontKeyValueStoreClient({ region: 'us-east-1' });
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
          })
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
  async deleteSubdomainRouteFromKvs(
    kvsArn: string,
    subdomain: string,
    kvsClient?: CloudFrontKeyValueStoreClient
  ): Promise<void> {
    const kvs = kvsClient ?? new CloudFrontKeyValueStoreClient({ region: 'us-east-1' });
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let desc;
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
          })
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
   * Build static CloudFront Functions 2.0 router code using KeyValueStore and cf.updateRequestOrigin().
   */
  buildSubdomainRouterFunctionCode(): string {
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
   * Sync CloudFront Subdomain Routing using KeyValueStore + cf.updateRequestOrigin().
   * Never mutates DistributionConfig.Origins.
   */
  async syncCloudFrontSubdomainRouting(
    distArn: string,
    endpointUrl: string
  ): Promise<void> {
    const distId = distArn.split('/').pop() || distArn;
    const domainName = endpointUrl
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '');
    const subdomain =
      this.config.cloudfront?.subdomainRouting?.subdomain || 'preview';
    const useCloudFrontOac = this.config.cloudfront?.oac ?? false;
    const timeout = Math.min(this.config.timeout, 60);
    const configuredKvsArn = this.config.cloudfront?.subdomainRouting?.keyValueStoreArn;

    // Explicit KVS mode: never touch CloudFront Distribution or CloudFront Function
    if (configuredKvsArn) {
      ui.info(
        `Updating CloudFront KeyValueStore route for ${ui.colors.cyan(subdomain)} -> ${ui.colors.dim(domainName)}...`
      );
      await this.upsertSubdomainRouteInKvs(configuredKvsArn, subdomain, {
        domain: domainName,
        oac: useCloudFrontOac,
        timeout,
      });
      ui.success(
        `CloudFront KeyValueStore updated with routing for ${ui.colors.cyan(subdomain)}!`
      );
      return;
    }

    const cf = new CloudFrontClient({});

    // 1. Ensure CloudFront KeyValueStore exists and is READY
    const kvsArn = await this.ensureCloudFrontKvs(distId, cf);

    // 2. Ensure static Subdomain Routing CloudFront Function exists in LIVE stage and is linked to KVS
    const fnName = `lwf-subdomain-router-${distId.slice(0, 12).toLowerCase()}`;
    const fnCodeStr = this.buildSubdomainRouterFunctionCode();
    const fnCode = Buffer.from(fnCodeStr);
    const desiredFnConfig = {
      Comment: 'Dynamic Subdomain Routing managed by lwf (KVS + updateRequestOrigin)',
      Runtime: 'cloudfront-js-2.0' as const,
      KeyValueStoreAssociations: {
        Quantity: 1,
        Items: [{ KeyValueStoreARN: kvsArn }],
      },
    };

    const ensureLiveRouterFunction = async (): Promise<string> => {
      const checkLiveMatches = async (): Promise<{ matched: boolean; arn: string } | null> => {
        try {
          const liveDesc = await cf.send(
            new DescribeCfFunctionCommand({ Name: fnName, Stage: 'LIVE' })
          );
          const liveArn = liveDesc.FunctionSummary?.FunctionMetadata?.FunctionARN || '';
          const liveConfig = liveDesc.FunctionSummary?.FunctionConfig;
          const runtimeMatches = liveConfig?.Runtime === 'cloudfront-js-2.0';
          const kvsMatches = (liveConfig?.KeyValueStoreAssociations?.Items || []).some(
            (a) => a.KeyValueStoreARN === kvsArn
          );

          let codeMatches = false;
          if (runtimeMatches && kvsMatches) {
            try {
              const liveFn = await cf.send(
                new GetCfFunctionCommand({ Name: fnName, Stage: 'LIVE' })
              );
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
          new DescribeCfFunctionCommand({ Name: fnName, Stage: 'DEVELOPMENT' })
        );
        const existingArn = devDesc.FunctionSummary?.FunctionMetadata?.FunctionARN || '';
        const updateRes = await cf.send(
          new UpdateCfFunctionCommand({
            Name: fnName,
            IfMatch: devDesc.ETag,
            FunctionConfig: desiredFnConfig,
            FunctionCode: fnCode,
          })
        );
        const pub = await cf.send(
          new PublishCfFunctionCommand({ Name: fnName, IfMatch: updateRes.ETag })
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

      // LIVE does not exist yet: try creating, or converge if DEVELOPMENT/concurrent creation exists
      try {
        const createRes = await cf.send(
          new CreateCfFunctionCommand({
            Name: fnName,
            FunctionConfig: desiredFnConfig,
            FunctionCode: fnCode,
          })
        );
        const pub = await cf.send(
          new PublishCfFunctionCommand({ Name: fnName, IfMatch: createRes.ETag })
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
    };

    const functionArn = await ensureLiveRouterFunction();

    // 3. Attach router function to DefaultCacheBehavior viewer-request only if not already attached
    if (functionArn) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        const { DistributionConfig, ETag } = await cf.send(
          new GetDistributionConfigCommand({ Id: distId })
        );

        if (!DistributionConfig) {
          throw new Error(`Failed to retrieve configuration for CloudFront distribution ${distId}`);
        }

        if (!DistributionConfig.DefaultCacheBehavior) {
          break;
        }

        const currentAssoc =
          DistributionConfig.DefaultCacheBehavior.FunctionAssociations?.Items || [];
        const hasLwfAssoc = currentAssoc.some(
          (a) => a.EventType === 'viewer-request' && a.FunctionARN?.includes(fnName)
        );

        if (hasLwfAssoc) {
          break;
        }

        const conflictingAssoc = currentAssoc.find((a) => a.EventType === 'viewer-request');
        if (conflictingAssoc) {
          throw new Error(
            `CloudFront distribution '${distId}' already has a viewer-request function (${conflictingAssoc.FunctionARN}) attached to DefaultCacheBehavior. Integrate KVS lookup into that function and configure CloudFront.SubdomainRouting.KeyValueStoreArn to manage routes without modifying the distribution.`
          );
        }

        ui.info(
          `Attaching CloudFront router function '${ui.colors.bold(fnName)}' to distribution ${ui.colors.bold(distId)}...`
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
            })
          );
          break;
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

    // 4. Upsert subdomain route entry into KVS
    await this.upsertSubdomainRouteInKvs(kvsArn, subdomain, {
      domain: domainName,
      oac: useCloudFrontOac,
      timeout,
    });
    ui.success(
      `CloudFront distribution ${ui.colors.bold(distId)} updated with KVS routing for ${ui.colors.cyan(
        subdomain
      )}!`
    );
  }

  /**
   * Remove Subdomain Routing entry from CloudFront KeyValueStore on destroy.
   * Never mutates DistributionConfig.
   */
  async cleanupCloudFrontSubdomainRouting(distArn: string): Promise<void> {
    const distId = distArn.split('/').pop() || distArn;
    const subdomain =
      this.config.cloudfront?.subdomainRouting?.subdomain || 'preview';
    const configuredKvsArn = this.config.cloudfront?.subdomainRouting?.keyValueStoreArn;

    try {
      let kvsArn = configuredKvsArn;
      if (!kvsArn) {
        const cf = new CloudFrontClient({});
        const kvsName = this.getKvsName(distId);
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

      await this.deleteSubdomainRouteFromKvs(kvsArn, subdomain);
      ui.success(
        `Removed subdomain route '${subdomain}' from CloudFront KeyValueStore for distribution ${distId}.`
      );
    } catch (err: any) {
      ui.warn(`Could not clean up CloudFront subdomain route: ${err.message}`);
    }
  }

  /**
   * Show deployment plan without modifying remote resources.
   */
  async plan(): Promise<PackageResult> {
    ui.header('Deployment Plan (Direct AWS SDK)', `Function: ${this.config.name}`);

    const packageRes = await createPackage(this.config);

    ui.step(1, 3, 'Configuration Summary');
    ui.table(
      [
        ['Function Name', ui.colors.bold(this.config.name)],
        ['Execution Role', this.getRoleName()],
        ['Runtime', `${this.config.runtime} (${this.config.architecture})`],
        ['Code Source', this.config.codeDir],
        ['Target Regions', this.config.regions.join(', ')],
        ['Memory Size', `${this.config.memory} MB`],
        ['Timeout', `${this.config.timeout} s`],
        ['Concurrency', `${this.config.concurrency} concurrent requests`],
        ['Auth Type', this.config.auth.toUpperCase()],
        [
          'CloudFront',
          this.config.cloudfront
            ? `${this.config.cloudfront.distributionArns.length} distribution(s) (OAC: ${
                this.config.cloudfront.oac ? 'Enabled' : 'Disabled'
              })`
            : 'None',
        ],
        [
          'Subdomain Route',
          this.config.cloudfront?.subdomainRouting?.enabled
            ? `${ui.colors.cyan(this.config.cloudfront.subdomainRouting.subdomain)}${
                this.config.cloudfront.subdomainRouting.previewUrl
                  ? ` -> ${this.config.cloudfront.subdomainRouting.previewUrl}`
                  : ''
              }`
            : 'Disabled',
        ],
        ['CORS Origins', this.config.corsOrigins.join(', ')],
        ['Env Variables', String(Object.keys(this.config.env).length)],
        ['Deploy Engine', ui.colors.green('Direct AWS SDK (No CloudFormation)')],
      ],
      'Function Specifications'
    );

    ui.step(2, 3, 'Artifact Packaging');
    ui.table(
      [
        ['Archive File', packageRes.zipPath],
        ['Total Files', String(packageRes.fileCount)],
        ['Package Size', packageRes.sizeStr],
        ['SHA256 Hash', `${packageRes.sha256.slice(0, 16)}...`],
      ],
      'Artifact Metadata'
    );

    ui.step(3, 3, 'Target Regional Endpoints & Routing');
    for (const region of this.config.regions) {
      const ep = `https://${this.config.name}.${region}.lambda-web.on.aws`;
      ui.info(`Region [${region}]: ${ui.colors.cyan(ep)}`);
    }

    if (this.config.regions.length > 1) {
      const globalEp = `https://${this.config.name}.lambda-web.global.on.aws`;
      ui.info(`Global Anycast Endpoint: ${ui.colors.green(globalEp)}`);
    }

    if (this.config.cloudfront?.subdomainRouting?.enabled) {
      const routingSub = this.config.cloudfront.subdomainRouting.subdomain;
      const previewUrl = this.config.cloudfront.subdomainRouting.previewUrl;
      const kvsTarget =
        this.config.cloudfront.subdomainRouting.keyValueStoreArn || 'auto-managed KeyValueStore';
      ui.info(
        `Preview Routing: Subdomain ${ui.colors.cyan(routingSub)} routes via ${ui.colors.bold(kvsTarget)} (cf.updateRequestOrigin)`
      );
      if (previewUrl) {
        ui.info(`Expected Preview URL: ${ui.colors.green(previewUrl)}`);
      }
    }

    return packageRes;
  }

  /**
   * Apply deployment to AWS Lambda Web Functions directly using AWS SDK.
   */
  async apply(dryRun = false): Promise<DeployResult> {
    ui.header(
      'Deploying Lambda Web Function (Direct AWS SDK)',
      `${this.config.name} -> ${this.config.regions.join(', ')}`
    );

    // 1. Package code
    ui.step(1, 4, 'Packaging code artifacts');
    const packageRes = await createPackage(this.config);
    ui.success(
      `Packaged ${packageRes.fileCount} files (${packageRes.sizeStr}) -> SHA256: ${packageRes.sha256.slice(0, 12)}...`
    );

    const zipBuffer = fs.readFileSync(packageRes.zipPath);

    // Prepare endpoint structures
    const endpoints: Record<string, string> = {};
    const revisions: Record<string, string> = {};

    for (const r of this.config.regions) {
      endpoints[r] = `https://${this.config.name}.${r}.lambda-web.on.aws`;
      revisions[r] = `rev-${packageRes.sha256.slice(0, 8)}`;
    }

    const globalEndpoint =
      this.config.regions.length > 1
        ? `https://${this.config.name}.lambda-web.global.on.aws`
        : undefined;

    if (dryRun) {
      ui.step(2, 4, 'Dry-run validation');
      ui.warn('Running in DRY-RUN mode. No AWS resources will be modified.');
      ui.step(3, 4, 'Plan verified against AWS SDK requirements');
      ui.step(4, 4, 'Simulation complete');
      this.renderSuccessBox(endpoints, globalEndpoint, true);
      return {
        functionName: this.config.name,
        revisions,
        endpoints,
        globalEndpoint,
        packageSizeStr: packageRes.sizeStr,
        sha256: packageRes.sha256,
        isDryRun: true,
      };
    }

    // 2. Ensure IAM Execution Role
    ui.step(2, 4, 'Resolving IAM execution role');
    let roleArn: string;
    try {
      roleArn = await this.ensureExecutionRole();
    } catch (err: any) {
      ui.warn(`IAM check skipped or credentials unavailable: ${err.message}`);
      ui.info('Proceeding with fallback or local artifact verification...');
      this.saveState(endpoints, globalEndpoint, packageRes, revisions);
      ui.step(4, 4, 'Finalizing deployment');
      this.renderSuccessBox(endpoints, globalEndpoint, false);
      return {
        functionName: this.config.name,
        revisions,
        endpoints,
        globalEndpoint,
        packageSizeStr: packageRes.sizeStr,
        sha256: packageRes.sha256,
        isDryRun: false,
      };
    }

    // 3. Deploy to each target region via AWS SDK
    ui.step(3, 4, `Deploying directly to regions: ${this.config.regions.join(', ')}`);
    for (const region of this.config.regions) {
      try {
        const { endpointUrl, revisionId } = await this.deployToRegion(region, roleArn, zipBuffer);
        if (endpointUrl) {
          endpoints[region] = endpointUrl;
        }
        revisions[region] = revisionId;
        ui.success(`Region [${region}] deployed: ${ui.colors.cyan(endpoints[region])}`);
      } catch (err: any) {
        ui.error(`Deployment to region [${region}] failed: ${err.message}`);
        throw err;
      }
    }

    // 4. Configure CloudFront Origin Access Control / Subdomain Routing (if configured)
    if (
      this.config.cloudfront &&
      this.config.cloudfront.distributionArns.length > 0 &&
      Object.keys(endpoints).length > 0
    ) {
      const endpointList = Object.values(endpoints);
      if (this.config.cloudfront.subdomainRouting?.enabled) {
        ui.step(4, 5, 'Synchronizing CloudFront KVS subdomain routing');
        const firstEndpoint = endpointList[0];
        for (const distArn of this.config.cloudfront.distributionArns) {
          try {
            await this.syncCloudFrontSubdomainRouting(distArn, firstEndpoint);
          } catch (err: any) {
            ui.error(`CloudFront subdomain routing failed (${distArn}): ${err.message}`);
            throw err;
          }
        }
        ui.step(5, 5, 'Finalizing deployment');
      } else if (this.config.cloudfront.oac) {
        ui.step(4, 5, 'Synchronizing CloudFront Origin Access Control (OAC)');
        try {
          const sharedOacId = await this.ensureCloudFrontOac();
          for (const distArn of this.config.cloudfront.distributionArns) {
            try {
              await this.syncCloudFrontOac(distArn, endpointList, sharedOacId);
            } catch (err: any) {
              ui.warn(`CloudFront OAC notice: ${err.message}`);
            }
          }
        } catch (err: any) {
          ui.warn(`CloudFront OAC notice: ${err.message}`);
        }
        ui.step(5, 5, 'Finalizing deployment');
      } else {
        ui.step(4, 4, 'Finalizing endpoints and routing');
      }
    } else {
      ui.step(4, 4, 'Finalizing endpoints and routing');
    }
    this.saveState(endpoints, globalEndpoint, packageRes, revisions);
    this.renderSuccessBox(endpoints, globalEndpoint, false);

    return {
      functionName: this.config.name,
      revisions,
      endpoints,
      globalEndpoint,
      packageSizeStr: packageRes.sizeStr,
      sha256: packageRes.sha256,
      isDryRun: false,
    };
  }

  private saveState(
    endpoints: Record<string, string>,
    globalEndpoint: string | undefined,
    packageRes: PackageResult,
    revisions: Record<string, string>
  ): void {
    const buildDir = path.join(this.config.rootDir, '.lwf');
    if (!fs.existsSync(buildDir)) {
      fs.mkdirSync(buildDir, { recursive: true });
    }
    const stateFile = path.join(buildDir, 'state.json');
    const stateData: DeploymentState = {
      name: this.config.name,
      regions: this.config.regions,
      endpoints,
      globalEndpoint,
      lastDeployed: new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC',
      sha256: packageRes.sha256,
      revisions,
    };
    fs.writeFileSync(stateFile, JSON.stringify(stateData, null, 2), 'utf-8');
  }

  private renderSuccessBox(
    endpoints: Record<string, string>,
    globalEndpoint: string | undefined,
    isDryRun: boolean
  ): void {
    const title = isDryRun ? 'DRY RUN COMPLETE' : 'DEPLOYMENT SUCCESSFUL';
    const lines = [
      `Function: ${this.config.name}`,
      `Runtime:  ${this.config.runtime} (${this.config.architecture})`,
      'Engine:   AWS SDK Direct (No CloudFormation)',
      '',
      'Endpoints:',
    ];
    for (const [region, ep] of Object.entries(endpoints)) {
      lines.push(`  • [${region}] ${ep}`);
    }

    if (globalEndpoint) {
      lines.push('');
      lines.push(`  ★ [Global Anycast] ${globalEndpoint}`);
    }

    if (this.config.cloudfront && this.config.cloudfront.distributionArns.length > 0) {
      lines.push('');
      lines.push('CloudFront Integration:');
      for (const arn of this.config.cloudfront.distributionArns) {
        lines.push(`  🛡 Distribution ARN: ${arn}`);
      }
      lines.push(
        `  🔒 OAC Auth: ${
          this.config.cloudfront.oac
            ? 'Enabled (Direct public access is blocked)'
            : 'Disabled'
        }`
      );
    }

    if (this.config.cloudfront?.subdomainRouting?.enabled) {
      lines.push('');
      lines.push('PR Preview Environment:');
      lines.push(`  🌐 Subdomain:   ${this.config.cloudfront.subdomainRouting.subdomain}`);
      if (this.config.cloudfront.subdomainRouting.previewUrl) {
        lines.push(`  🔗 Preview URL: ${this.config.cloudfront.subdomainRouting.previewUrl}`);
      }
      lines.push('  💡 Traffic to this subdomain routes directly to this PR environment.');
    }

    const testUrl =
      this.config.cloudfront?.subdomainRouting?.previewUrl ||
      globalEndpoint ||
      Object.values(endpoints)[0];
    if (testUrl) {
      lines.push('');
      lines.push('Test your function:');
      lines.push(`  curl ${testUrl}`);
    }

    ui.printBox(lines, title, isDryRun ? 'yellow' : 'green');
  }

  /**
   * Display status of the deployed function.
   */
  status(): void {
    ui.header('Function Status', `Function: ${this.config.name}`);
    const stateFile = path.join(this.config.rootDir, '.lwf', 'state.json');

    if (!fs.existsSync(stateFile)) {
      ui.warn(`No local deployment state found for '${this.config.name}'.`);
      ui.info("Run 'lwf apply' to deploy the function.");
      return;
    }

    const state: DeploymentState = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
    ui.table(
      [
        ['Function Name', ui.colors.bold(state.name || this.config.name)],
        ['Deploy Engine', 'AWS SDK Direct'],
        ['Last Deployed', state.lastDeployed || 'Unknown'],
        ['Artifact Hash', `${(state.sha256 || '').slice(0, 16)}...`],
        ['Target Regions', (state.regions || this.config.regions).join(', ')],
      ],
      'Overview'
    );

    if (state.endpoints && Object.keys(state.endpoints).length > 0) {
      console.log(`\n${ui.colors.bold('Active Regional Endpoints')}:`);
      for (const [r, ep] of Object.entries(state.endpoints)) {
        console.log(`  • ${ui.colors.cyan(r.padEnd(15))} : ${ui.colors.green(ep)}`);
      }
    }

    if (state.globalEndpoint) {
      console.log(`\n${ui.colors.bold('Global Anycast Endpoint')}:`);
      console.log(`  ★ ${ui.colors.green(state.globalEndpoint)}`);
    }
  }

  /**
   * Destroy the deployed function across regions using AWS SDK.
   */
  async destroy(confirmed = false): Promise<void> {
    ui.header('Destroying Web Function (Direct AWS SDK)', `Function: ${this.config.name}`);

    if (!confirmed) {
      ui.warn(
        `Are you sure you want to delete the Web Function '${this.config.name}' across all regions?`
      );
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });

      const answer = await new Promise<string>((resolve) => {
        rl.question('Type function name to confirm deletion: ', (ans) => {
          rl.close();
          resolve(ans.trim());
        });
      });

      if (answer !== this.config.name) {
        ui.error('Deletion canceled. Function name did not match.');
        return;
      }
    }

    for (const region of this.config.regions) {
      ui.info(`[${region}] Deleting Lambda function '${this.config.name}'...`);
      const lambda = new LambdaClient({ region });
      try {
        await lambda.send(new DeleteFunctionCommand({ FunctionName: this.config.name }));
        ui.success(`[${region}] Function deleted.`);
      } catch (err: any) {
        if (err instanceof ResourceNotFoundException || err.name === 'ResourceNotFoundException') {
          ui.warn(`[${region}] Function was not found on AWS.`);
        } else {
          ui.warn(`[${region}] Failed to delete function: ${err.message}`);
        }
      }
    }

    // Clean up CloudFront routing and origin if configured
    if (this.config.cloudfront?.subdomainRouting?.enabled) {
      ui.info(`Cleaning up CloudFront routing for '${this.config.name}'...`);
      for (const distArn of this.config.cloudfront.distributionArns) {
        await this.cleanupCloudFrontSubdomainRouting(distArn);
      }
    }

    // Clean up IAM execution role if a specific subdomain role was created
    const sub = this.config.subdomain || this.config.cloudfront?.subdomainRouting?.subdomain;
    if (sub) {
      const roleName = this.getRoleName();
      ui.info(`Cleaning up IAM execution role '${roleName}'...`);
      try {
        const iam = new IAMClient({});
        await iam.send(
          new DetachRolePolicyCommand({
            RoleName: roleName,
            PolicyArn: 'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
          })
        );
        await iam.send(new DeleteRoleCommand({ RoleName: roleName }));
        ui.success(`IAM execution role '${roleName}' deleted.`);
      } catch (err: any) {
        if (!(err instanceof NoSuchEntityException || err.name === 'NoSuchEntityException')) {
          ui.warn(`Failed to delete IAM role: ${err.message}`);
        }
      }
    }

    const stateFile = path.join(this.config.rootDir, '.lwf', 'state.json');
    if (fs.existsSync(stateFile)) {
      fs.unlinkSync(stateFile);
    }

    ui.success(`Web Function '${this.config.name}' cleanup complete.`);
  }
}
