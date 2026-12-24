import assert from "node:assert/strict";
import test from "node:test";
import {
  isAbsoluteWorkspacePath,
  defaultWorkspacePath,
  sessionWorkspacePath
} from "../src/utils/workspacePaths.mjs";

test("the default workspace is stable and independent of the backend process directory", () => {
  assert.equal(
    defaultWorkspacePath({ environment: {}, home: "/Users/example" }),
    "/Users/example/corptie"
  );
});

test("an absolute configured default workspace is honored", () => {
  assert.equal(
    defaultWorkspacePath({
      environment: { CORPTIE_DEFAULT_WORKSPACE: "/Volumes/Project/projects" },
      home: "/Users/example"
    }),
    "/Volumes/Project/projects"
  );
});

test("a relative configured default cannot redirect sessions into the process directory", () => {
  assert.equal(
    defaultWorkspacePath({
      environment: { CORPTIE_DEFAULT_WORKSPACE: "Contents/Resources/backend" },
      home: "/Users/example"
    }),
    "/Users/example/corptie"
  );
});

test("session workspace paths must be absolute", () => {
  assert.throws(
    () => sessionWorkspacePath("Contents/Resources/backend"),
    (error) => error.code === "INVALID_WORKSPACE_PATH"
  );
});

test("Windows workspaces use drive paths only, regardless of the invoking shell", () => {
  for (const path of ["D:\\项目 A\\Fusion", "C:/repo", "Z:\\"]) {
    assert.equal(isAbsoluteWorkspacePath(path, "win32"), true);
    assert.equal(isAbsoluteWorkspacePath(path, "linux"), false);
  }
  for (const path of ["/foo", "\\foo", "C:tmp", "D:/x/..", "D:/CON", "D:/data:stream", "\\\\server\\share", "C:/repo."]) {
    assert.equal(isAbsoluteWorkspacePath(path, "win32"), false, path);
  }
});
