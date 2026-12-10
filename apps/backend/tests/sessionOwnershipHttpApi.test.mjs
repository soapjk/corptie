import test from 'node:test';
import assert from 'node:assert/strict';
import { handleSessionOwnershipHttpRequest, historicalTaskSessionResponse } from '../src/application/sessionOwnershipHttpApi.mjs';

test('historical ambiguity never selects the last candidate', () => {
  const result = historicalTaskSessionResponse('old-task', { status: 'ambiguous', logicalSessionId: null,
    candidates: [{ logicalSessionId: 'logical:a' }, { logicalSessionId: 'logical:b' }] });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'HISTORICAL_SESSION_AMBIGUOUS');
  assert.equal(result.body.logicalSessionId, undefined);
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

test('historical route does not accept mutations', async () => {
  const result = await new Promise(resolve => handleSessionOwnershipHttpRequest({
    request: { method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' } }, response: {},
    url: new URL('http://localhost/history/tasks/task%3Aold/session'), store: {},
    sendJson: (_, status, body) => resolve({ status, body })
  }));
  assert.equal(result.status, 405);
});
