import assert from "node:assert/strict";
import test from "node:test";
import {
  conversationMessageContent,
  normalizeConversationMessage
} from "../src/application/conversationMessage.mjs";

test("plain text messages remain compatible", () => {
  assert.deepEqual(normalizeConversationMessage("  hello  "), { text: "hello", images: [] });
});

test("document references round trip without paths and share the attachment budget with images", () => {
  const file = { fileName: "data.bin", sha256: "b".repeat(64), byteLength: 3 };
  const normalized = normalizeConversationMessage({ text: "", files: [{ ...file, path: "/private/source" }] });
  assert.deepEqual(normalized, { text: "📎 data.bin", files: [file], images: [] });
  assert.deepEqual(normalizeConversationMessage({ content: conversationMessageContent(normalized) }), normalized);
  const images = [{ managedPath: "chat-resources/one.png" }];
  assert.throws(() => normalizeConversationMessage({ files: Array(8).fill(file), images }), { code: "INVALID_MESSAGE" });
  assert.throws(() => normalizeConversationMessage({ files: [file, { ...file, byteLength: 20 * 1024 * 1024 }] }),
    { code: "INVALID_FILE_ATTACHMENT" });
  assert.throws(() => normalizeConversationMessage({ files: [{ ...file, fileName: "a\nbad.md" }] }),
    { code: "INVALID_FILE_ATTACHMENT" });
});

test("structured messages preserve validated one-turn Project and Session mentions", () => {
  assert.deepEqual(normalizeConversationMessage({
    text: "coordinate this",
    mentions: [
      { targetType: "project", targetId: "work:one", displayName: "Console" },
      { targetType: "session", targetId: "logical:two", displayName: "Reviewer" }
    ]
  }), {
    text: "coordinate this",
    images: [],
    mentions: [
      { targetType: "project", targetId: "work:one", displayName: "Console" },
      { targetType: "session", targetId: "logical:two", displayName: "Reviewer" }
    ]
  });
  assert.throws(
    () => normalizeConversationMessage({ text: "no", mentions: [{ targetType: "agent", targetId: "agent:one" }] }),
    { code: "INVALID_MESSAGE" }
  );
});

test("structured messages support image-only input and preserve both paths", () => {
  const input = normalizeConversationMessage({
    text: "",
    images: [{
      managedPath: "chat-resources/worker-sessions/task_one/session_one/images/image.png",
      originalPath: "/Users/me/Desktop/image.png"
    }]
  });
  assert.equal(input.text, "");
  assert.deepEqual(conversationMessageContent(input), [{
    type: "image",
    managedPath: "chat-resources/worker-sessions/task_one/session_one/images/image.png",
    originalPath: "/Users/me/Desktop/image.png"
  }]);
});

test("structured messages reject unmanaged image paths", () => {
  assert.throws(
    () => normalizeConversationMessage({ images: [{ managedPath: "../../outside.png" }] }),
    { code: "INVALID_MESSAGE" }
  );
});

test("installed ability mentions retain exact Skill and MCP identity", () => {
  for (const targetType of ["skill", "mcp"]) {
    const mention = { targetType, targetId: `${targetType}:one`, displayName: "One" };
    assert.deepEqual(normalizeConversationMessage({ text: "use this", mentions: [mention] }).mentions, [mention]);
  }
});
