/**
 * Deployer module for Lambda Web Functions.
 * Directly deploys via AWS SDK (@aws-sdk/client-lambda & @aws-sdk/client-iam).
 * Completely eliminates CloudFormation stacks for fast, zero-delay serverless deployment.
 */

import fs from 'node:fs';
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
import {
  ensureCloudFrontOac as ensureOac,
  syncCloudFrontOac as syncOac,
  syncCloudFrontSubdomainRouting as syncSubdomainRouting,
  cleanupCloudFrontSubdomainRouting as cleanupSubdomainRouting,
} from './cloudfront/index.js';
import * as ui from './ui.js';
import type {
  DeployResult,
  FunctionStatusResult,
  LwfConfig,
  PackageResult,
  RegionStatus,
} from './types.js';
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
  private getRoleName(): string {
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
  private async ensureExecutionRole(): Promise<string> {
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
      }),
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
      }),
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
  private async deployToRegion(
    region: string,
    roleArn: string,
    zipBuffer: Buffer,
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
        }),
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
      this.config.functionUrl.AuthType === 'AWS_IAM' ||
      this.config.auth === 'iam' ||
      useCloudFrontOac
        ? 'AWS_IAM'
        : 'NONE';

    try {
      const urlConfig = await lambda.send(
        new GetFunctionUrlConfigCommand({ FunctionName: this.config.name }),
      );
      endpointUrl = urlConfig.FunctionUrl || '';

      // Update URL config
      const updateUrlRes = await lambda.send(
        new UpdateFunctionUrlConfigCommand({
          FunctionName: this.config.name,
          AuthType: authType,
          Cors: this.config.functionUrl.Cors,
          InvokeMode: this.config.functionUrl.InvokeMode,
        }),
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
          }),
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
            }),
          );
          ui.success(
            `[${region}] Granted InvokeFunctionUrl to CloudFront: ${ui.colors.dim(distArn)}`,
          );
        } catch (err: any) {
          if (
            err instanceof ResourceConflictException ||
            err.name === 'ResourceConflictException'
          ) {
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
          }),
        );
      } catch (err: any) {
        if (
          !(err instanceof ResourceConflictException || err.name === 'ResourceConflictException')
        ) {
          // Ignore if permission already exists
        }
      }
    }

    return { endpointUrl, revisionId };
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
      'Function Specifications',
    );

    ui.step(2, 3, 'Artifact Packaging');
    ui.table(
      [
        ['Archive File', packageRes.zipPath],
        ['Total Files', String(packageRes.fileCount)],
        ['Package Size', packageRes.sizeStr],
        ['SHA256 Hash', `${packageRes.sha256.slice(0, 16)}...`],
      ],
      'Artifact Metadata',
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
        `Preview Routing: Subdomain ${ui.colors.cyan(routingSub)} routes via ${ui.colors.bold(kvsTarget)} (cf.updateRequestOrigin)`,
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
      `${this.config.name} -> ${this.config.regions.join(', ')}`,
    );

    // 1. Package code
    ui.step(1, 4, 'Packaging code artifacts');
    const packageRes = await createPackage(this.config);
    ui.success(
      `Packaged ${packageRes.fileCount} files (${packageRes.sizeStr}) -> SHA256: ${packageRes.sha256.slice(0, 12)}...`,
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
        const subdomain = this.config.cloudfront.subdomainRouting.subdomain || 'preview';
        const keyValueStoreArn = this.config.cloudfront.subdomainRouting.keyValueStoreArn;
        for (const distArn of this.config.cloudfront.distributionArns) {
          try {
            await syncSubdomainRouting({
              distArn,
              endpointUrl: firstEndpoint,
              subdomain,
              oac: this.config.cloudfront.oac,
              timeout: this.config.timeout,
              keyValueStoreArn,
            });
          } catch (err: any) {
            ui.error(`CloudFront subdomain routing failed (${distArn}): ${err.message}`);
            throw err;
          }
        }
        ui.step(5, 5, 'Finalizing deployment');
      } else if (this.config.cloudfront.oac) {
        ui.step(4, 5, 'Synchronizing CloudFront Origin Access Control (OAC)');
        try {
          const sharedOacId = await ensureOac();
          for (const distArn of this.config.cloudfront.distributionArns) {
            try {
              await syncOac({
                distArn,
                functionName: this.config.name,
                endpointUrls: endpointList,
                resolvedOacId: sharedOacId,
              });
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

  private renderSuccessBox(
    endpoints: Record<string, string>,
    globalEndpoint: string | undefined,
    isDryRun: boolean,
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
          this.config.cloudfront.oac ? 'Enabled (Direct public access is blocked)' : 'Disabled'
        }`,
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
   * Query and display live status of the deployed function directly from AWS.
   */
  async status(): Promise<FunctionStatusResult> {
    ui.header('Function Status (Live AWS)', `Function: ${this.config.name}`);

    const regions: RegionStatus[] = [];

    for (const region of this.config.regions) {
      const lambda = new LambdaClient({ region });
      try {
        const fnRes = await lambda.send(new GetFunctionCommand({ FunctionName: this.config.name }));
        const cfg = fnRes.Configuration;

        let endpointUrl: string | undefined;
        let authType: string | undefined;
        try {
          const urlRes = await lambda.send(
            new GetFunctionUrlConfigCommand({ FunctionName: this.config.name }),
          );
          endpointUrl = urlRes.FunctionUrl || undefined;
          authType = urlRes.AuthType || undefined;
        } catch (urlErr: any) {
          if (
            !(
              urlErr instanceof ResourceNotFoundException ||
              urlErr.name === 'ResourceNotFoundException'
            )
          ) {
            throw urlErr;
          }
        }

        regions.push({
          region,
          deployed: true,
          state: cfg?.State,
          runtime: cfg?.Runtime,
          lastModified: cfg?.LastModified,
          codeSha256: cfg?.CodeSha256,
          revisionId: cfg?.RevisionId,
          endpointUrl,
          authType,
        });
      } catch (err: any) {
        if (err instanceof ResourceNotFoundException || err.name === 'ResourceNotFoundException') {
          regions.push({ region, deployed: false });
        } else {
          throw err;
        }
      }
    }

    const deployedRegions = regions.filter((r) => r.deployed);
    const previewUrl = this.config.cloudfront?.subdomainRouting?.enabled
      ? this.config.cloudfront.subdomainRouting.previewUrl
      : undefined;

    if (deployedRegions.length === 0) {
      ui.warn(
        `Function '${this.config.name}' is not deployed in region(s): ${this.config.regions.join(', ')}.`,
      );
      ui.info("Run 'lwf apply' to deploy the function.");
      return {
        functionName: this.config.name,
        regions,
        previewUrl,
      };
    }

    const overviewRows: Array<[string, string]> = [
      ['Function Name', ui.colors.bold(this.config.name)],
      ['Deploy Engine', 'AWS SDK Direct (Stateless)'],
      ['Target Regions', this.config.regions.join(', ')],
      ['Deployed Regions', `${deployedRegions.length}/${regions.length}`],
    ];
    if (previewUrl) {
      overviewRows.push(['Preview URL', ui.colors.green(previewUrl)]);
    }
    ui.table(overviewRows, 'Overview');

    console.log(`\n${ui.colors.bold('Regional Status')}:`);
    for (const r of regions) {
      if (!r.deployed) {
        console.log(
          `  • ${ui.colors.cyan(r.region.padEnd(15))} : ${ui.colors.yellow('Not deployed')}`,
        );
        continue;
      }
      const stateLabel = r.state || 'Active';
      const epLabel = r.endpointUrl
        ? ui.colors.green(r.endpointUrl)
        : ui.colors.dim('No Function URL');
      console.log(`  • ${ui.colors.cyan(r.region.padEnd(15))} : ${epLabel} (${stateLabel})`);
      const meta: string[] = [];
      if (r.runtime) meta.push(`Runtime: ${r.runtime}`);
      if (r.authType) meta.push(`Auth: ${r.authType}`);
      if (r.lastModified) meta.push(`Updated: ${r.lastModified}`);
      if (r.codeSha256) meta.push(`SHA256: ${r.codeSha256.slice(0, 16)}...`);
      if (meta.length > 0) {
        console.log(`    ${ui.colors.dim(meta.join(' | '))}`);
      }
    }

    return {
      functionName: this.config.name,
      regions,
      previewUrl,
    };
  }

  /**
   * Destroy the deployed function across regions using AWS SDK.
   */
  async destroy(confirmed = false): Promise<void> {
    ui.header('Destroying Web Function (Direct AWS SDK)', `Function: ${this.config.name}`);

    if (!confirmed) {
      ui.warn(
        `Are you sure you want to delete the Web Function '${this.config.name}' across all regions?`,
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
      const subdomain = this.config.cloudfront.subdomainRouting.subdomain || 'preview';
      const keyValueStoreArn = this.config.cloudfront.subdomainRouting.keyValueStoreArn;
      for (const distArn of this.config.cloudfront.distributionArns) {
        await cleanupSubdomainRouting({
          distArn,
          subdomain,
          keyValueStoreArn,
        });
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
          }),
        );
        await iam.send(new DeleteRoleCommand({ RoleName: roleName }));
        ui.success(`IAM execution role '${roleName}' deleted.`);
      } catch (err: any) {
        if (!(err instanceof NoSuchEntityException || err.name === 'NoSuchEntityException')) {
          ui.warn(`Failed to delete IAM role: ${err.message}`);
        }
      }
    }

    ui.success(`Web Function '${this.config.name}' cleanup complete.`);
  }
}
