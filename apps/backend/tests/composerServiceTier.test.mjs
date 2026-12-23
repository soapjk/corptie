import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionApplicationService } from '../src/agent-provider/sessionApplicationService.mjs';
import { AGENT_PROVIDER_CAPABILITIES as C } from '../src/agent-provider/contracts.mjs';
import { sessionActionAvailability } from '../src/agent-provider/sessionActions.mjs';
import { createCodexTurnDispatcher } from '../src/adapters/codexTurnDispatcher.mjs';

function fixture({ supported = true, status = 'complete', tier = 'default' } = {}) {
  const calls = [];
  const session = { id: 's', status, external: { currentModel: 'm', currentServiceTier: tier } };
  const provider = { descriptor: { id: 'engine', capabilities: supported ? [C.SERVICE_TIER_SWITCH] : [] } };
  const service = new SessionApplicationService({
    resolveSessionReference: async () => ({ sessionId: 's', providerId: 'engine', providerSessionId: 't', metadata: { session } }),
    registry: { get: () => provider, invoke: async (_provider, capability, ...args) => {
      if (capability === C.MODEL_LIST) return { models: [{ id: 'm', serviceTiers: [{ id: 'priority' }] }, { id: 'other', serviceTiers: [] }] };
      calls.push([capability, args[1]]);
      if (capability === C.SERVICE_TIER_SWITCH) session.external.currentServiceTier = args[1];
      return session;
    } }
  });
  return { service, calls, session, provider };
}

test('tier validates supported model, explicit standard reset, and capability', async () => {
  const f = fixture();
  await f.service.switchServiceTier('s', 'priority');
  assert.equal(f.session.external.currentServiceTier, 'priority');
  await f.service.switchServiceTier('s', 'default');
  assert.equal(f.session.external.currentServiceTier, 'default');
  await assert.rejects(f.service.switchServiceTier('s', 'ultrafast'), { code: 'SERVICE_TIER_UNSUPPORTED' });
  const unsupported = fixture({ supported: false });
  await assert.rejects(unsupported.service.switchServiceTier('s', 'priority'), { code: 'CAPABILITY_UNSUPPORTED' });
  assert.deepEqual(unsupported.calls, []);
});

test('running and approval-blocked sessions allow Fast and next-turn permissions when supported', async () => {
  for (const status of ['running', 'blocked']) {
    const f = fixture({ status });
    assert.equal(sessionActionAvailability('updatePermissions', f.session, f.provider).available, false);
    f.provider.descriptor.capabilities.push(C.PERMISSIONS_UPDATE);
    assert.equal(sessionActionAvailability('switchServiceTier', f.session, f.provider).available, true);
    assert.equal(sessionActionAvailability('updatePermissions', f.session, f.provider).available, true);
    await f.service.switchServiceTier('s', 'priority');
    await f.service.switchServiceTier('s', 'default');
    await assert.rejects(f.service.switchServiceTier('s', 'ultrafast'), { code: 'SERVICE_TIER_UNSUPPORTED' });
    assert.deepEqual(f.calls, [[C.SERVICE_TIER_SWITCH, 'priority'], [C.SERVICE_TIER_SWITCH, 'default']]);
    assert.equal(f.session.status, status);
  }
});

test('switching to an unsupported model resets Fast before switching even during a turn', async () => {
  const f = fixture({ status: 'running', tier: 'priority' });
  await f.service.switchModel('s', 'other');
  assert.deepEqual(f.calls, [[C.SERVICE_TIER_SWITCH, 'default'], [C.MODEL_SWITCH, 'other']]);
});

test('explicit reset survives a missing catalog and Fast stays locked during startup', async () => {
  const f = fixture({ tier: 'priority' });
  f.service.listModels = () => assert.fail('reset must not depend on model discovery');
  await f.service.switchServiceTier('s', 'default');
  assert.equal(f.session.external.currentServiceTier, 'default');
  f.session.awaitingStartupBinding = true;
  assert.equal(sessionActionAvailability('switchServiceTier', f.session, f.provider).reason, 'SESSION_NOT_READY');
  await assert.rejects(f.service.switchServiceTier('s', 'priority'), { code: 'SESSION_NOT_READY' });
  assert.deepEqual(f.calls, [[C.SERVICE_TIER_SWITCH, 'default']]);
});

test('dispatcher reads durable session tier rather than global defaults', async () => {
  let sent;
  const dispatcher = createCodexTurnDispatcher({
    store: { readSessionExecutionContext: () => ({ session: { external: { cwd: '/tmp', currentServiceTier: 'priority' } } }), clearActiveChoicePrompt() {} },
    bumpChoiceGeneration() {}, ensureCodexSessionPermissions: async s => s,
    sessionWithLogicalWorkspace: s => s, collaborationThreadOptionsForSession: async () => ({}),
    codexRuntime: { ensureThreadResumed: async () => ({}), startTurn: async (_id, _text, options) => {
      sent = options; return { turn: { id: 'turn' } };
    } }
  });
  await dispatcher.sendCodexProviderMessage({ sessionId: 's', providerSessionId: 't' }, 'hi');
  assert.equal(sent.serviceTier, 'priority');
});
