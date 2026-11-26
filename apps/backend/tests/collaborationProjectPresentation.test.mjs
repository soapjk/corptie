import assert from "node:assert/strict";
import test from "node:test";

import { collaborationProjectPresentation } from "../src/collaboration/collaborationProjectPresentation.mjs";

test("collaboration timeline projections include names for both Project IDs", () => {
  const projects = new Map([
    ["work:source", { id: "work:source", name: "Source Project" }],
    ["work:target", { id: "work:target", name: "Target Project" }]
  ]);
  const presentation = collaborationProjectPresentation(
    { getProject: (projectId) => projects.get(projectId) ?? null },
    { sourceProjectId: "work:source", targetProjectId: "work:target" }
  );

  assert.deepEqual(presentation, {
    collaborationSourceProjectId: "work:source",
    collaborationSourceProjectName: "Source Project",
    collaborationTargetProjectId: "work:target",
    collaborationTargetProjectName: "Target Project"
  });
});

test("collaboration timeline projections preserve IDs when a Project is unavailable", () => {
  const presentation = collaborationProjectPresentation(
    { getProject: () => null },
    { sourceProjectId: "work:source", targetProjectId: null }
  );

  assert.deepEqual(presentation, {
    collaborationSourceProjectId: "work:source",
    collaborationSourceProjectName: null,
    collaborationTargetProjectId: null,
    collaborationTargetProjectName: null
  });
});
