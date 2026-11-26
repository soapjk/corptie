export function collaborationProjectPresentation(store, { sourceProjectId, targetProjectId }) {
  const resolvedSourceProjectId = sourceProjectId ?? null;
  const resolvedTargetProjectId = targetProjectId ?? null;
  return {
    collaborationSourceProjectId: resolvedSourceProjectId,
    collaborationSourceProjectName: resolvedSourceProjectId
      ? store.getProject(resolvedSourceProjectId)?.name ?? null
      : null,
    collaborationTargetProjectId: resolvedTargetProjectId,
    collaborationTargetProjectName: resolvedTargetProjectId
      ? store.getProject(resolvedTargetProjectId)?.name ?? null
      : null
  };
}
