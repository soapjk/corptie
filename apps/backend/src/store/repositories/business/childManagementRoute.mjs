export function createChildManagementRouteRecords(store) {
  return {
    shadowSession(executor) {
      return store.selectOne("SELECT 1 FROM coordination_shadow_sessions WHERE shadow_session_id=?", [executor]);
    }
  };
}
