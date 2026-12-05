/**
 * Lazily-initialized CloudFront & CloudFront KeyValueStore clients.
 */

import '@aws-sdk/signature-v4a';
import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { CloudFrontKeyValueStoreClient } from '@aws-sdk/client-cloudfront-keyvaluestore';

let cfClient: CloudFrontClient | undefined;
let kvsClient: CloudFrontKeyValueStoreClient | undefined;

export function getCloudFrontClient(): CloudFrontClient {
  cfClient ??= new CloudFrontClient({});
  return cfClient;
}

export function getCloudFrontKvsClient(): CloudFrontKeyValueStoreClient {
  kvsClient ??= new CloudFrontKeyValueStoreClient({ region: 'us-east-1' });
  return kvsClient;
}
