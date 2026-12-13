import test from 'node:test';
import assert from 'node:assert/strict';
import { handleSessionOwnershipHttpRequest } from '../src/application/sessionOwnershipHttpApi.mjs';

test('desktop ownership endpoint rejects browser identity before database access', async () => {
  const result = await new Promise(resolve => {
    assert.equal(handleSessionOwnershipHttpRequest({
      request: { method: 'GET', headers: { origin: 'https://invalid.example' }, socket: { remoteAddress: '127.0.0.1' } },
      response: {}, url: new URL('http://localhost/desktop/session-owners/logical%3Aa'),
      store: { getSessionOwnership: () => { throw new Error('must not query'); } },
      sendJson: (_, status, body) => resolve({ status, body })
    }), true);
  });
  assert.equal(result.status, 403);
  assert.equal(result.body.code, 'LOCAL_USER_REQUIRED');
});

test('old task lookup is no longer a route', () => {
  assert.equal(handleSessionOwnershipHttpRequest({url:new URL('http://localhost/history/tasks/task%3Aold/session')}),false);
});
