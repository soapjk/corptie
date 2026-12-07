export function createMessageMentionContextRecords(store) {
  return {
    registryServer(targetId) {
      return store.selectOne("SELECT server_id, name FROM mcp_server_registry WHERE server_id = ?", [targetId]);
    }
  };
}
