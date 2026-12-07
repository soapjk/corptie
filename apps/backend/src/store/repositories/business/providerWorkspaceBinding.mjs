export function createProviderWorkspaceBindingRecords(store) {
  return {
    startupBinding(providerBindingId) {
      return store.selectOne("SELECT * FROM project_session_startup_bindings WHERE provider_binding_id=?", [providerBindingId]);
    }
  };
}
