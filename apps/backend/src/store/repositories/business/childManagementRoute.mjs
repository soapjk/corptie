export function createChildManagementRouteRecords(store) {
  return {
    shadowSession(executor, mainId) {
      return store.selectOne("SELECT 1 FROM coordination_shadow_sessions WHERE shadow_session_id=? AND main_session_id=? AND parent_worker_session_id=main_session_id AND state='ready'", [executor,mainId]);
    }
  };
}
