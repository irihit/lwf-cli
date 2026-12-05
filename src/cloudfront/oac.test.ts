import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  CloudFrontClient,
  CreateOriginAccessControlCommand,
  GetDistributionConfigCommand,
  ListOriginAccessControlsCommand,
  UpdateDistributionCommand,
} from '@aws-sdk/client-cloudfront';
import { getOacName, ensureCloudFrontOac, syncCloudFrontOac } from './oac.js';

describe('cloudfront/oac', () => {
  test('getOacName returns the managed Lambda OAC name', () => {
    assert.equal(getOacName(), 'lwf-lambda-oac');
  });

  test('ensureCloudFrontOac reuses existing Lambda OAC across paginated ListOriginAccessControls results', async (t) => {
    const sentCommands: any[] = [];
    t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
      sentCommands.push(cmd);
      if (cmd instanceof ListOriginAccessControlsCommand) {
        if (!cmd.input.Marker) {
          return {
            OriginAccessControlList: {
              IsTruncated: true,
              NextMarker: 'page-2',
              Quantity: 1,
              Items: [
                {
                  Id: 'ES3OAC',
                  Name: 'some-s3-oac',
                  OriginAccessControlOriginType: 's3',
                  SigningBehavior: 'always',
                  SigningProtocol: 'sigv4',
                },
              ],
            },
          };
        }
        return {
          OriginAccessControlList: {
            IsTruncated: false,
            Quantity: 1,
            Items: [
              {
                Id: 'EOACEXISTING999',
                Name: 'lwf-lambda-oac',
                OriginAccessControlOriginType: 'lambda',
                SigningBehavior: 'always',
                SigningProtocol: 'sigv4',
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
    });

    const oacId = await ensureCloudFrontOac();
    assert.equal(oacId, 'EOACEXISTING999');
    assert.equal(
      sentCommands.some((c) => c instanceof CreateOriginAccessControlCommand),
      false,
      'Should reuse existing OAC without calling CreateOriginAccessControlCommand',
    );
  });

  test('ensureCloudFrontOac recovers from OriginAccessControlAlreadyExists race condition', async (t) => {
    let listCalls = 0;
    t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
      if (cmd instanceof ListOriginAccessControlsCommand) {
        listCalls++;
        if (listCalls === 1) {
          return { OriginAccessControlList: { IsTruncated: false, Items: [], Quantity: 0 } };
        }
        return {
          OriginAccessControlList: {
            IsTruncated: false,
            Quantity: 1,
            Items: [
              {
                Id: 'EOACRACED777',
                Name: 'lwf-lambda-oac',
                OriginAccessControlOriginType: 'lambda',
                SigningBehavior: 'always',
                SigningProtocol: 'sigv4',
              },
            ],
          },
        };
      }
      if (cmd instanceof CreateOriginAccessControlCommand) {
        const err: any = new Error('OAC already exists');
        err.name = 'OriginAccessControlAlreadyExists';
        throw err;
      }
      throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
    });

    const oacId = await ensureCloudFrontOac();
    assert.equal(oacId, 'EOACRACED777');
    assert.equal(listCalls, 2);
  });

  test('ensureCloudFrontOac rejects conflicting OAC with non-lambda origin type', async (t) => {
    t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
      if (cmd instanceof ListOriginAccessControlsCommand) {
        return {
          OriginAccessControlList: {
            IsTruncated: false,
            Quantity: 1,
            Items: [
              {
                Id: 'ES3CONFLICT',
                Name: 'lwf-lambda-oac',
                OriginAccessControlOriginType: 's3',
                SigningBehavior: 'always',
                SigningProtocol: 'sigv4',
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
    });

    await assert.rejects(async () => await ensureCloudFrontOac(), /instead of 'lambda'/);
  });

  test('syncCloudFrontOac preserves existing OriginAccessControlId without updating distribution', async (t) => {
    const cfCommands: any[] = [];
    t.mock.method(CloudFrontClient.prototype, 'send', async (cmd: any) => {
      cfCommands.push(cmd);
      if (cmd instanceof GetDistributionConfigCommand) {
        return {
          ETag: 'ETAG-PRESERVE',
          DistributionConfig: {
            Origins: {
              Quantity: 1,
              Items: [
                {
                  Id: 'my-lambda-origin',
                  DomainName: 'fn999.lambda-url.ap-northeast-1.on.aws',
                  OriginAccessControlId: 'ECUSTOMOAC111',
                },
              ],
            },
          },
        };
      }
      throw new Error(`Unexpected CloudFront command: ${cmd.constructor.name}`);
    });

    await syncCloudFrontOac({
      distArn: 'arn:aws:cloudfront::123456789012:distribution/E1PDK09ESKHJWT',
      functionName: 'preserve-oac-app',
      endpointUrls: ['https://fn999.lambda-url.ap-northeast-1.on.aws/'],
      resolvedOacId: 'EOACDEFAULT222',
    });

    assert.equal(
      cfCommands.some((c) => c instanceof UpdateDistributionCommand),
      false,
      'Should not overwrite existing OriginAccessControlId',
    );
  });
});
