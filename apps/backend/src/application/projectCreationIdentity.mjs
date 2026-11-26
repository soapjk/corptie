export function projectCreationMatches(existing, input) {
  const expected = {
    name: input.name,
    description: input.description ?? "",
    status: input.status ?? "active",
    profile: input.profile ?? "general",
    tags: sortedStrings(input.tags ?? []),
    workspaceId: input.workspaceId ?? existing.workspaceId,
    contributorAgentIds: sortedStrings(input.contributorAgentIds ?? []),
    primaryAgentId: input.primaryAgentId ?? input.contributorAgentIds?.[0] ?? null
  };
  const actual = {
    name: existing.name,
    description: existing.description ?? "",
    status: existing.status ?? "active",
    profile: existing.profile ?? "general",
    tags: sortedStrings(existing.tags ?? []),
    workspaceId: existing.workspaceId,
    contributorAgentIds: sortedStrings(existing.contributorAgentIds ?? []),
    primaryAgentId: existing.primaryAgentId ?? null
  };
  return JSON.stringify(actual) === JSON.stringify(expected);
}

function sortedStrings(values) {
  return [...values].sort((left, right) => left.localeCompare(right));
}
