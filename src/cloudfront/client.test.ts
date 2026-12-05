import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { CloudFrontKeyValueStoreClient } from '@aws-sdk/client-cloudfront-keyvaluestore';
import { createCloudFrontClients } from './client.js';

describe('cloudfront/client', () => {
  test('createCloudFrontClients lazily creates and reuses single CloudFront and KVS client instances', () => {
    const clients = createCloudFrontClients();

    const cf1 = clients.getCloudFrontClient();
    const cf2 = clients.getCloudFrontClient();
    assert.equal(cf1, cf2);
    assert.ok(cf1 instanceof CloudFrontClient);

    const kvs1 = clients.getKvsClient();
    const kvs2 = clients.getKvsClient();
    assert.equal(kvs1, kvs2);
    assert.ok(kvs1 instanceof CloudFrontKeyValueStoreClient);
  });

  test('createCloudFrontClients honors injected client overrides', () => {
    const customCf = new CloudFrontClient({});
    const customKvs = new CloudFrontKeyValueStoreClient({ region: 'us-east-1' });
    const clients = createCloudFrontClients({ cfClient: customCf, kvsClient: customKvs });

    assert.equal(clients.getCloudFrontClient(), customCf);
    assert.equal(clients.getKvsClient(), customKvs);
  });
});
