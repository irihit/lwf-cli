/**
 * Shared CloudFront & CloudFront KeyValueStore client factory with lazy instantiation.
 */

import '@aws-sdk/signature-v4a';
import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { CloudFrontKeyValueStoreClient } from '@aws-sdk/client-cloudfront-keyvaluestore';

export interface CloudFrontClientBundle {
  getCloudFrontClient(): CloudFrontClient;
  getKvsClient(): CloudFrontKeyValueStoreClient;
}

export function createCloudFrontClient(): CloudFrontClient {
  return new CloudFrontClient({});
}

export function createCloudFrontKvsClient(): CloudFrontKeyValueStoreClient {
  return new CloudFrontKeyValueStoreClient({ region: 'us-east-1' });
}

/**
 * Create a lazily-initialized bundle of CloudFront control-plane and KVS data-plane clients
 * so multiple operations (e.g. across distributions) reuse the same underlying clients,
 * credential caches, and HTTP keep-alive connection pools.
 */
export function createCloudFrontClients(overrides?: {
  cfClient?: CloudFrontClient;
  kvsClient?: CloudFrontKeyValueStoreClient;
}): CloudFrontClientBundle {
  let cfClient = overrides?.cfClient;
  let kvsClient = overrides?.kvsClient;

  return {
    getCloudFrontClient(): CloudFrontClient {
      if (!cfClient) {
        cfClient = createCloudFrontClient();
      }
      return cfClient;
    },
    getKvsClient(): CloudFrontKeyValueStoreClient {
      if (!kvsClient) {
        kvsClient = createCloudFrontKvsClient();
      }
      return kvsClient;
    },
  };
}
