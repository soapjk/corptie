import assert from "node:assert/strict";
import test from "node:test";
import { projectRequestFields, projectRequestPath, projectRequestURL, projectResponseFields } from "../src/application/projectProtocol.mjs";
import { PROJECT_BACKUP_FORMAT, readArtifactBackupManifest } from "../src/application/artifactBackupManifest.mjs";
import { projectReceiptIdentity } from "../src/contracts/projectReceiptIdentity.mjs";

test("legacy routes preserve opaque project IDs and independently bind the Git repository", () => {
  assert.equal(projectRequestPath("/works/work%3Alegacy/tasks"), "/projects/work%3Alegacy/tasks");
  assert.equal(projectRequestPath("/projects/project%3Anew/tasks"), "/projects/project%3Anew/tasks");
  assert.equal(projectRequestPath("/projects/repository%3Aone/works/work%3Atwo/integrations"),
    "/repositories/repository%3Aone/projects/work%3Atwo/integrations");
  assert.equal(projectRequestPath("/client/v1/works/work%3Alegacy/avatar"), "/client/v1/projects/work%3Alegacy/avatar");
  assert.equal(projectRequestPath("/projects/repository%3Aold"), "/projects/repository%3Aold");
  assert.equal(projectRequestPath("/workspaces/works"), "/workspaces/works");
});

test("legacy project fields cannot override project ownership or rename user metadata", () => {
  const metadata = { workId: "user-authored" };
  const fields = projectRequestFields({ workId: "work:old", repositoryId: "repository:git", metadata });
  assert.deepEqual(fields, { projectId: "work:old", repositoryId: "repository:git", metadata });
  assert.throws(() => projectRequestFields({ projectId: "project:a", workId: "work:b" }),
    { code: "INVALID_PROJECT_COMMAND" });
  const response = {};
  projectRequestURL(new URL("http://localhost/works"), response);
  const result = { projects: [{ id: "work:old", metadata }] };
  assert.deepEqual(projectResponseFields(response, result), { works: [{ id: "work:old", metadata }] });
  assert.equal(projectResponseFields({}, result), result);
});

test("Session worktree compatibility preserves the repository ID inside the Git inventory", () => {
  const response = {};
  const url = projectRequestURL(new URL("http://localhost/sessions/s/project-worktrees"), response);
  assert.equal(url.pathname, "/sessions/s/repository-worktrees");
  const inventory = { repositoryId: "work:git-repository", worktrees: [] };
  assert.deepEqual(projectResponseFields(response, { inventory }), { project: inventory });
  assert.deepEqual(projectResponseFields({}, { inventory }), { inventory });
});

test("backup restoration retains saved IDs and rejects inconsistent ownership", () => {
  const old = { format: "corptie-work-artifact-backup-v1", workId: "work:a",
    artifacts: [{ artifact: { workId: "work:a", visibility: "work_private", scope: "work" } }] };
  const result = readArtifactBackupManifest(JSON.stringify(old));
  assert.equal(result.format, PROJECT_BACKUP_FORMAT);
  assert.equal(result.projectId, "work:a");
  assert.deepEqual(result.artifacts[0].artifact, { projectId: "work:a", visibility: "project_private", scope: "project" });
  assert.throws(() => readArtifactBackupManifest(JSON.stringify({ ...old, projectId: "project:b" })),
    { code: "ARTIFACT_BACKUP_FORMAT_INVALID" });
});

test("historical identity projection leaves signed fields and independent repository identity intact", () => {
  const signed = Object.freeze({ workId: "work:a", repositoryId: "repository:one", receiptHash: "digest" });
  assert.deepEqual(projectReceiptIdentity(signed), { projectId: "work:a", repositoryId: "repository:one", receiptHash: "digest" });
  assert.equal(signed.workId, "work:a");
});
