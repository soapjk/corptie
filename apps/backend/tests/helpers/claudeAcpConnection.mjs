// In-memory ACP peer: production conversation/session code owns all protocol calls.
export function claudeAcpConnection({ id = 'native', prompt, request } = {}) {
  const calls = [];
  const connections = [];
  const connect = async options => {
    const record = { options, closed: false };
    connections.push(record);
    const configOptions = [
      { id: 'model', category: 'model', currentValue: '' },
      { id: 'effort', category: 'thought_level', currentValue: '' }
    ];
    const emit = update => options.onUpdate({ sessionId: record.id, update });
    return {
      handshake: { agentCapabilities: { loadSession: true, sessionCapabilities: {
        resume: {}, fork: {}, systemPrompt: true, additionalDirectories: true
      } } },
      close() { record.closed = true; record.finish?.({ stopReason: 'cancelled' }); },
      agent: {
        async request(method, params) {
          calls.push({ method, params });
          if (request) {
            const result = await request(method, params);
            if (result !== undefined) return result;
          }
          if (['session/new', 'session/resume', 'session/load', 'session/fork'].includes(method)) {
            record.id = method === 'session/fork' ? id + '-fork' : params.sessionId ?? id;
            return { sessionId: record.id, configOptions };
          }
          if (method === 'session/set_config_option') {
            configOptions.find(option => option.id === params.configId).currentValue = params.value;
            return { configOptions };
          }
          if (method === 'session/prompt') {
            if (prompt) return prompt({ params, emit, options, record });
            emit({ sessionUpdate: 'agent_message_chunk', messageId: 'reply', content: { type: 'text', text: 'Done' } });
            return { stopReason: 'end_turn' };
          }
          return {};
        },
        async notify(method, params) { calls.push({ method, params }); record.finish?.({ stopReason: 'cancelled' }); }
      }
    };
  };
  return { connect, calls, connections };
}
