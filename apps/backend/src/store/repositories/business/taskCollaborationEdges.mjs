export function createTaskCollaborationEdgesRecords(store) {
  return {
    activeChannels() {
      return store.selectAll("SELECT channel_id, session_a_id, session_b_id FROM session_collaboration_channels WHERE status='active'");
    }
  };
}
