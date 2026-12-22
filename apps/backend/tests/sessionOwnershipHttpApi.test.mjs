import test from 'node:test';
import assert from 'node:assert/strict';
import { handleSessionOwnershipHttpRequest } from '../src/application/sessionOwnershipHttpApi.mjs';

test('removed task resolution routes cannot translate historical IDs', () => {
  for (const path of ['/history/tasks/task%3Aold/session', '/tasks/task%3Aold']) {
    for (const method of ['GET', 'POST']) {
      assert.equal(handleSessionOwnershipHttpRequest({
        request: { method }, url: new URL(path, 'http://localhost'), store: {},
        sendJson: () => assert.fail('removed route was handled')
      }), false);
    }
  }
});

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

test('ownership administration cannot bypass lifecycle deletion', async () => {
  const result = await new Promise(resolve => handleSessionOwnershipHttpRequest({
    request: { method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' } }, response: {},
    url: new URL('http://localhost/desktop/session-owners/session%3Aa/delete'), store: {},
    sendJson: (_, status, body) => resolve({ status, body })
  }));
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'SESSION_SAFE_DELETION_REQUIRED');
});
