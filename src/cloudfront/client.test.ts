import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { CloudFrontKeyValueStoreClient } from '@aws-sdk/client-cloudfront-keyvaluestore';
import { getCloudFrontClient, getCloudFrontKvsClient } from './client.js';

describe('cloudfront/client', () => {
  test('getCloudFrontClient lazily creates and reuses a single CloudFrontClient instance', () => {
    const cf1 = getCloudFrontClient();
    const cf2 = getCloudFrontClient();
    assert.equal(cf1, cf2);
    assert.ok(cf1 instanceof CloudFrontClient);
  });

  test('getCloudFrontKvsClient lazily creates and reuses a single CloudFrontKeyValueStoreClient instance', () => {
    const kvs1 = getCloudFrontKvsClient();
    const kvs2 = getCloudFrontKvsClient();
    assert.equal(kvs1, kvs2);
    assert.ok(kvs1 instanceof CloudFrontKeyValueStoreClient);
  });
});
