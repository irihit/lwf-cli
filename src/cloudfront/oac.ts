/**
 * CloudFront Origin Access Control (OAC) management for Lambda Function URLs.
 */

import {
  type CloudFrontClient,
  GetDistributionConfigCommand,
  UpdateDistributionCommand,
  CreateOriginAccessControlCommand,
  ListOriginAccessControlsCommand,
  type ListOriginAccessControlsCommandOutput,
  OriginAccessControlAlreadyExists,
} from '@aws-sdk/client-cloudfront';
import * as ui from '../ui.js';
import { createCloudFrontClient } from './client.js';

export interface SyncCloudFrontOacOptions {
  distArn: string;
  functionName: string;
  endpointUrls: string[];
  resolvedOacId?: string;
}

/**
 * Get CloudFront Origin Access Control (OAC) name for Lambda Function URLs.
 */
export function getOacName(): string {
  return 'lwf-lambda-oac';
}

/**
 * Ensure a CloudFront Origin Access Control (OAC) for Lambda Function URLs exists.
 */
export async function ensureCloudFrontOac(cfClient?: CloudFrontClient): Promise<string> {
  const cf = cfClient ?? createCloudFrontClient();
  const oacName = getOacName();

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
export async function syncCloudFrontOac(
  options: SyncCloudFrontOacOptions,
  cfClient?: CloudFrontClient
): Promise<void> {
  const distId = options.distArn.split('/').pop() || options.distArn;
  const cf = cfClient ?? createCloudFrontClient();
  const oacId = options.resolvedOacId || (await ensureCloudFrontOac(cf));
  const originId = `lwf-origin-${options.functionName}`;
  const endpointDomains = new Set(
    options.endpointUrls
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
