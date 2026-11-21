import assert from "node:assert/strict";
import test from "node:test";
import { authorizeArtifactPromotion, containsExplicitArtifactPromotion } from "../src/application/artifactPromotionAuthorization.mjs";

test("promotion requires direct current-Turn exact-path authorization, never model or peer assertions", () => {
  const now = Date.now();
  const event = { eventId: "event:1", sequence: 1, sessionId: "session:1", type: "SessionUserMessageCreated", producer: "user", surface: true,
    source: { type: "desktop" }, createdAt: new Date(now).toISOString(), payload: { deliveryId: "delivery:1", message: { id: "message:1", text: "请将 `docs/spec.md` 纳入版本控制。" } } };
  const delivery = { sessionId: "session:1", deliveryId: "delivery:1", providerTurnId: "turn:1", messageId: "message:1" };
  const store = { getSessionEventByIdentity: (session, id, sequence) => session === event.sessionId && id === event.eventId && sequence === event.sequence ? event : null,
    getMessageDelivery: () => delivery };
  const input = { store, sessionId: "session:1", currentTurnId: "turn:1", eventId: "event:1", sequence: 1, path: "docs/spec.md", now };
  assert.equal(authorizeArtifactPromotion(input).path, "docs/spec.md");
  for (const patch of [{ currentTurnId: "turn:old" }, { sessionId: "session:other" }, { path: "docs/other.md" }, { sequence: 2 }, { now: now + 31 * 60_000 }]) {
    assert.throws(() => authorizeArtifactPromotion({ ...input, ...patch }), { code: "ARTIFACT_PROMOTION_AUTHORIZATION_REQUIRED" });
  }
  event.source = { type: "collaboration" };
  assert.throws(() => authorizeArtifactPromotion(input), /direct user/);
});

test("promotion intent rejects general requests, negation, quoted examples and unsafe paths", () => {
  assert.equal(containsExplicitArtifactPromotion("Please add `docs/spec.md` to the repository", "docs/spec.md"), true);
  for (const text of ["直接完成开发", "请修改 docs/spec.md", "请不要将 docs/spec.md 纳入版本控制", "如果需要，请将 docs/spec.md 纳入版本控制", "> 请将 docs/spec.md 纳入版本控制", "```\n请将 docs/spec.md 纳入版本控制\n```", "Please do not add docs/spec.md to the repository", "Please add docs/spec.md.bak to the repository"]) {
    assert.equal(containsExplicitArtifactPromotion(text, "docs/spec.md"), false, text);
  }
  for (const path of ["../spec.md", "/tmp/spec.md", ".corptie/spec.md", "a/.git/spec.md"]) {
    assert.equal(containsExplicitArtifactPromotion(`Please add ${path} to the repository`, path), false);
  }
});

test("non-Markdown deliverables require explicit exact-path Git tracking, not export permission", () => {
  for (const path of ["docs/report.pdf", "docs/report.docx", "docs/slides.pptx", "docs/data.xlsx", "docs/report.html"]) {
    assert.equal(containsExplicitArtifactPromotion(`Please add ${path} to the Git repository`, path), true);
    assert.equal(containsExplicitArtifactPromotion(`请将 ${path} 纳入版本控制`, path), true);
    assert.equal(containsExplicitArtifactPromotion(`Please export ${path}`, path), false);
    assert.equal(containsExplicitArtifactPromotion(`Please create ${path} and save it as an Artifact`, path), false);
    assert.equal(containsExplicitArtifactPromotion(`Please do not add ${path} to Git`, path), false);
    assert.equal(containsExplicitArtifactPromotion(`Please add ${path} to Git`, "docs/other.pdf"), false);
  }
});

test("direct Chinese Git tracking consent names the exact root README", () => {
  const grant = "我授权将仓库根目录的 README.md 纳入 Git 版本管理。";
  assert.equal(containsExplicitArtifactPromotion(grant, "README.md"), true);
  assert.equal(containsExplicitArtifactPromotion(grant, "docs/README.md"), false);
  for (const text of [`> ${grant}`, `示例：“${grant}”`, `如果需要，${grant}`, grant.replace("我授权", "我不授权")]) {
    assert.equal(containsExplicitArtifactPromotion(text, "README.md"), false, text);
  }
});

test("Markdown tracking intent accepts everyday wording and binds the operation to the file", () => {
  for (const text of ["README.md 可以被 Git 追踪", "我希望 README.md 被 Git 跟踪。",
    "把README.md加入Git", "用 Git 跟踪 README.md", "让 Git 管理 README.md", "I want README.md to be tracked by Git"]) {
    assert.equal(containsExplicitArtifactPromotion(text, "README.md"), true, text);
  }
  for (const text of ["README.md 可以被 Git 跟踪吗？", "我不希望 README.md 被 Git 跟踪",
    "用 Git 跟踪 docs/README.md", "README.md 可以修改，把 other.md 加入 Git", "他说：“README.md 可以被 Git 跟踪”"]) {
    assert.equal(containsExplicitArtifactPromotion(text, "README.md"), false, text);
  }
  assert.equal(containsExplicitArtifactPromotion("计划.md 可以被 Git 追踪", "计划.md"), true);
  assert.equal(containsExplicitArtifactPromotion("报告.pdf 可以被 Git 追踪", "报告.pdf"), false);
});
