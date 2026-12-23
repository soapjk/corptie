import { publicArtifactResult } from "./attachmentPin.mjs";
import { messageImageBytes } from "./messageImageBytes.mjs";

function tool(name, description, properties = {}, required = [], executionEffect = "write") {
  return Object.freeze({
    type: "function", name, description, executionEffect, deferLoading: false,
    inputSchema: { type: "object", properties, required, additionalProperties: false }
  });
}

export const artifactSourceSchema = {
  type: "object", additionalProperties: false, required: ["type"],
  description: "Generated files: use {type:'file',file_id} from corptie_artifact_stage. Only short text or small in-memory raster images may be inline (256 KiB).",
  properties: {
    type: { type: "string", enum: ["file", "text", "image"] },
    file_id: { type: "string", maxLength: 80 }, text: { type: "string", maxLength: 262144 },
    base64: { type: "string", maxLength: 349528 }
  }
};

const artifactId = { type: "string", pattern: "^artifact:", description: "Stable Artifact identity; management follows Project or Session ownership." };
const version = { type: "integer", minimum: 1 };

const attachments = { type: "array", description: "Fixed Artifact dependencies embedded in this document (optional).",
  items: { type: "object", properties: { artifact_id: artifactId, version },
    required: ["artifact_id", "version"], additionalProperties: false } };
const attachmentPins = values => values?.map(pin => ({ artifactId: pin.artifact_id, version: pin.version }));

export const artifactDynamicTools = Object.freeze([
  tool("corptie_artifact_list", "List Artifacts readable by the authenticated Session, with per-Artifact management permissions derived from ownership.", {
    include_revoked: { type: "boolean", description: "Include logically deleted Artifacts that this Session is allowed to restore." }
  }, [], "read"),
  tool("corptie_artifact_get", "Read one immutable Artifact version from the current project. Supply artifact_id and version. Preserve reference_id and content_hash when present. Each page checks the active grant, audience and exact pin.", {
    artifact_id: artifactId, version,
    content_hash: { type: "string", pattern: "^[a-f0-9]{64}$" },
    reference_id: { type: "string", pattern: "^artifact_reference:", description: "Exact active Reference authorizing this body read." },
    offset: { type: "integer", minimum: 0 },
    limit: { type: "integer", minimum: 1, maximum: 65536 },
    format: { type: "string", enum: ["text", "base64"] }
  }, ["artifact_id", "version"], "read"),
  tool("corptie_artifact_search", "Search bounded Artifact metadata across only Artifacts authorized for the authenticated Session. Private bodies remain available only through fixed get pages.", {
    query: { type: "string", minLength: 1 }, limit: { type: "integer", minimum: 1, maximum: 50 },
    scope: { type: "string", enum: ["project", "session"] },
    kinds: { type: "array", items: { type: "string" } },
    category_prefix: { type: "string" },
    tags: { type: "array", items: { type: "string" } }
  }, ["query"], "read"),
  tool("corptie_artifact_patch", "Apply ordered exact text replacements to a current fixed Artifact version. Each old_text must match exactly once. Publishes an immutable version with concurrency protection and a durable idempotent receipt; Session and audit source are runtime-bound.", {
    artifact_id: artifactId, version,
    reference_id: { type: "string", pattern: "^artifact_reference:" },
    content_hash: { type: "string", pattern: "^[a-f0-9]{64}$" },
    idempotency_key: { type: "string", minLength: 1, maxLength: 200 },
    edits: { type: "array", minItems: 1, maxItems: 100, items: {
      type: "object", additionalProperties: false,
      properties: { old_text: { type: "string", minLength: 1 }, new_text: { type: "string" } },
      required: ["old_text", "new_text"]
    } }
  }, ["artifact_id", "version", "idempotency_key", "edits"]),
  tool("corptie_artifact_promote_to_repository", "Write a fixed Artifact document (including PDF, Office, HTML or Markdown) to an explicitly authorized new repository path only when the direct user requests Git tracking for that exact document/path. Requires the current direct user's exact-path authorization event, refuses overwrite and symlink escape, and records durable commit evidence. Generic export confirmation is not tracking authorization. Does not git add, commit or push.", {
    artifact_id: artifactId, version, path: { type: "string", minLength: 1 },
    user_message_event_id: { type: "string", minLength: 1 }, user_message_sequence: { type: "integer", minimum: 1 }
  }, ["artifact_id", "version", "path", "user_message_event_id", "user_message_sequence"]),
  tool("corptie_artifact_materialize", "Materialize a fixed Artifact version only when a local program needs a path. Writes atomically only under the authenticated Session project's .corptie/artifacts/ managed directory, verifies SHA-256 and Git ignore status, and refuses overwrite or unsafe paths. PDF/Office documents and intermediate files must not be exported to project output/ or outputs/. Never stages or commits files.", {
    artifact_id: artifactId, version,
    path: { type: "string", minLength: 1, pattern: "^artifacts/.+", description: "Must start with artifacts/, e.g. artifacts/report.pdf, within project .corptie/artifacts/. No absolute paths or parent traversal." }
  }, ["artifact_id", "version", "path"]),
  tool("corptie_artifact_stage", "Reserve a writable local file for this Session. Generate the file directly at the returned path on this host, close it, then pass only source={type:'file',file_id} to create or publish_version. Retry the same request on failure. Never read file bytes back into tool arguments. Always include idempotency_key on delivery. Requires shared host filesystem access.", {
    filename: { type: "string", minLength: 1, maxLength: 200, description: "File name with extension, no directory." }
  }, ["filename"]),
  tool("corptie_artifact_create", "Create requested files or final file deliverables. Supply source unless registering a repository_tracked artifact. Ordinary code and verification can deliver zero files. Use patch or publish for revisions. Runtime-bound ownership: assistantChat defaults to its own Session, Worker to its bound logical Session, Project Chat to its Project. Workers may also create Project-scoped Artifacts. Other owners' Artifacts are read-only; creation uses a Session-scoped idempotency key. To deliver an image to the user, include ![description](artifact:ID?version=VERSION&hash=CONTENT_HASH) in the final reply using the returned immutable version/hash. Tool image inspection alone is not image delivery; preserve PNG/JPEG bytes rather than wrapping screenshots in SVG.", {
    title: { type: "string", minLength: 1 }, summary: { type: "string" }, source: artifactSourceSchema,
    visibility: { type: "string", enum: ["project_private", "session_private", "repository_tracked"] },
    bound_session_id: { type: "string" },
    repository_locator: { type: "string" }, confirmed_repository_tracked: { type: "boolean" },
    attachments, mime_type: { type: "string" }, approval_status: { type: "string", enum: ["draft", "approved"] },
    scope: { type: "string", enum: ["project", "session"] },
    kind: { type: "string" }, category_path: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    aliases: { type: "array", items: { type: "string" } },
    keywords: { type: "array", items: { type: "string" } },
    relation: { type: "string", enum: ["implementation_spec", "security_requirement", "test_plan", "research_evidence", "handoff", "acceptance_evidence"], description: "Worker Reference relation. Defaults to acceptance_evidence." },
    required: { type: "boolean", description: "Whether the Worker Reference is required. Defaults to false." },
    version_policy: { type: "string", enum: ["fixed", "latest_approved"], description: "Worker Reference version policy. Defaults to fixed; its initial pin is always version 1." },
    idempotency_key: { type: "string", minLength: 1, maxLength: 200, description: "Required for Worker creation and all staged files. Stable within the authenticated Session; retry the same input with the same key." }
  }, ["title"]),
  tool("corptie_artifact_transfer", "Change ownership of a manageable Artifact within writable scopes. Requires management of both source and destination; read-only access cannot claim ownership. Preserves versions and references, and audits the transfer.", {
    artifact_id: artifactId, expected_resource_version: { type: "integer", minimum: 1 },
    scope: { type: "string", enum: ["project", "session"] },
    logical_session_id: { type: "string" }, session_id: { type: "string" },
    idempotency_key: { type: "string", minLength: 1, maxLength: 200 }
  }, ["artifact_id", "expected_resource_version", "scope", "idempotency_key"]),
  tool("corptie_artifact_update_metadata", "Update the title, summary, kind, hierarchical category path, tags, aliases, or keywords of a manageable Artifact.", {
    artifact_id: artifactId, title: { type: "string", minLength: 1 }, summary: { type: "string" },
    kind: { type: "string" }, category_path: { type: "string" },
    tags: { type: "array", items: { type: "string" } }, aliases: { type: "array", items: { type: "string" } },
    keywords: { type: "array", items: { type: "string" } }
  }, ["artifact_id"]),
  tool("corptie_artifact_publish_version", "Publish a new immutable version. For a private Artifact of the current Session, expected_resource_version, expected_pinned_version, and idempotency_key are required and the active fixed Reference is atomically repinned. Project-public Artifacts use their normal shared management policy.", {
    artifact_id: artifactId, source: artifactSourceSchema, summary: { type: "string" },
    attachments, mime_type: { type: "string" }, approval_status: { type: "string", enum: ["draft", "approved"] },
    reference_id: { type: "string", pattern: "^artifact_reference:" },
    expected_resource_version: { type: "integer", minimum: 1 },
    expected_pinned_version: { type: "integer", minimum: 1 },
    expected_pinned_hash: { type: "string", pattern: "^[a-f0-9]{64}$" },
    idempotency_key: { type: "string", minLength: 1, maxLength: 200 }
  }, ["artifact_id", "source"]),
  tool("corptie_artifact_reference", "Create an explicit versioned Reference. Worker Sessions may target only their current Session.", {
    artifact_id: artifactId, session_id: { type: "string" }, logical_session_id: { type: "string", minLength: 1 },
    relation: { type: "string", enum: ["implementation_spec", "security_requirement", "test_plan", "research_evidence", "handoff", "acceptance_evidence"] },
    required: { type: "boolean" }, version_policy: { type: "string", enum: ["fixed", "latest_approved"] }, version
  }, ["artifact_id", "relation"]),
  tool("corptie_artifact_revoke_reference", "Revoke a manageable explicit Session Artifact Reference with an audit reason.", {
    reference_id: { type: "string", minLength: 1 }, reason: { type: "string", minLength: 1 }
  }, ["reference_id", "reason"]),
  tool("corptie_artifact_delete", "Logically delete a manageable Artifact while retaining immutable versions and audit history.", {
    artifact_id: artifactId, reason: { type: "string", minLength: 1 }
  }, ["artifact_id", "reason"]),
  tool("corptie_artifact_restore", "Restore a logically deleted manageable Artifact.", {
    artifact_id: artifactId
  }, ["artifact_id"])
]);

export async function callArtifactDynamicTool(service, input = {}, options = {}) {
  return publicArtifactResult(await executeArtifactTool(service, input, options));
}

async function executeArtifactTool(service, input, options) {
  const args = input.arguments ?? {};
  const logicalSessionId = input.metadata?.logicalSessionId ?? input.metadata?.sessionId;
  if (options.toolMaterializationPort && input.invocationSurface !== "restricted_gateway") {
    await options.toolMaterializationPort.assertCanonicalToolApplied(logicalSessionId, input.tool);
  }
  const context = {
    ...(input.context ? { invocationContext: input.context } : {}),
    actorId: input.actorId,
    sessionId: input.metadata?.sessionId,
    logicalSessionId: input.metadata?.logicalSessionId,
    turnExecutionId: input.context ? input.context.metadata?.turnExecutionId
      : input.metadata?.turnExecutionId ?? input.turnExecutionId ?? input.turnId,
    projectId: input.metadata?.projectId,
    workerSessionId: input.metadata?.workerSessionId,
    routingVersion: input.metadata?.routingVersion,
    providerBindingId: input.metadata?.providerBindingId
  };
  switch (input.tool) {
    case "corptie_artifact_promote_to_repository": return service.promoteToRepository(context, args.artifact_id, {
      version: args.version, path: args.path,
      eventId: args.user_message_event_id, sequence: args.user_message_sequence
    });
    case "corptie_artifact_materialize": return service.materialize(context, args.artifact_id, {
      version: args.version, path: args.path
    });
    case "corptie_artifact_transfer": return service.transferOwnership(context, args.artifact_id, {
      expectedResourceVersion: args.expected_resource_version, scope: args.scope,
      logicalSessionId: args.logical_session_id, sessionId: args.session_id, idempotencyKey: args.idempotency_key
    });
    case "corptie_artifact_patch": return service.patch(context, args.artifact_id, {
      version: args.version, referenceId: args.reference_id, contentHash: args.content_hash,
      idempotencyKey: args.idempotency_key,
      edits: args.edits.map(edit => ({ oldText: edit.old_text, newText: edit.new_text }))
    });
    case "corptie_artifact_list": return { artifacts: await service.list(context, { includeRevoked: args.include_revoked }) };
    case "corptie_artifact_get":
      if (!context.turnExecutionId) throw Object.assign(new Error("Artifact reads require an active Session turn."), {
        code: "ARTIFACT_TURN_REQUIRED", statusCode: 409
      });
      return service.get(context, args.artifact_id, {
        version: args.version, offset: args.offset,
        referenceId: args.reference_id, contentHash: args.content_hash, limit: args.limit, format: args.format,
        turnExecutionId: context.turnExecutionId
      });
    case "corptie_artifact_search": return service.search(context, args.query, {
      limit: args.limit, scope: args.scope, kinds: args.kinds,
      categoryPrefix: args.category_prefix, tags: args.tags
    });
    case "corptie_artifact_stage": return service.stageFile(context, args.filename);
    case "corptie_artifact_create": return service.create(context, {
      title: args.title, summary: args.summary, ...artifactSource(args), visibility: args.visibility,
      boundSessionId: args.bound_session_id,
      repositoryLocator: args.repository_locator, confirmedRepositoryTracked: args.confirmed_repository_tracked,
      mimeType: args.mime_type, attachments: attachmentPins(args.attachments), approvalStatus: args.approval_status,
      scope: args.scope, kind: args.kind, categoryPath: args.category_path,
      tags: args.tags, aliases: args.aliases, keywords: args.keywords,
      relation: args.relation, required: args.required, versionPolicy: args.version_policy,
      idempotencyKey: args.idempotency_key
    });
    case "corptie_artifact_update_metadata": return service.updateMetadata(context, args.artifact_id, {
      title: args.title, summary: args.summary, kind: args.kind, categoryPath: args.category_path,
      tags: args.tags, aliases: args.aliases, keywords: args.keywords
    });
    case "corptie_artifact_publish_version": return service.publishVersion(context, args.artifact_id, {
      ...artifactSource(args), summary: args.summary, mimeType: args.mime_type, attachments: attachmentPins(args.attachments), approvalStatus: args.approval_status,
      referenceId: args.reference_id, expectedResourceVersion: args.expected_resource_version,
      expectedPinnedVersion: args.expected_pinned_version, expectedPinnedHash: args.expected_pinned_hash,
      idempotencyKey: args.idempotency_key
    });
    case "corptie_artifact_reference": return service.createReference(context, args.artifact_id, {
      sessionId: args.session_id, logicalSessionId: args.logical_session_id, relation: args.relation,
      required: args.required, versionPolicy: args.version_policy, version: args.version
    });
    case "corptie_artifact_revoke_reference": return service.revokeReference(context, args.reference_id, args.reason);
    case "corptie_artifact_delete": return service.revokeArtifact(context, args.artifact_id, args.reason);
    case "corptie_artifact_restore": return service.restoreArtifact(context, args.artifact_id);
    default: {
      const error = new Error(`Unsupported Artifact tool: ${input.tool}`);
      error.code = "HOST_TOOL_UNSUPPORTED";
      throw error;
    }
  }
}

export function authorizeArtifactDynamicTool({ tool, metadata } = {}) {
  const scoped = Boolean(metadata?.logicalSessionId || metadata?.sessionId);
  if (!scoped) return false;
  if (["corptie_artifact_stage", "corptie_artifact_promote_to_repository", "corptie_artifact_materialize", "corptie_artifact_transfer", "corptie_artifact_patch", "corptie_artifact_list", "corptie_artifact_get", "corptie_artifact_search", "corptie_artifact_create",
    "corptie_artifact_update_metadata", "corptie_artifact_publish_version", "corptie_artifact_reference",
    "corptie_artifact_revoke_reference", "corptie_artifact_delete", "corptie_artifact_restore"].includes(tool)) return true;
  return metadata.sessionKind === "projectChat";
}

export function artifactSource(args) {
  const invalid = () => Object.assign(new Error("Use one source. For generated or large files use corptie_artifact_stage and source.file_id."),
    { code: "ARTIFACT_SOURCE_INVALID", statusCode: 400 });
  const value = args.source;
  if ("content" in args || "content_encoding" in args || "source_path" in args) throw invalid();
  if (args.visibility === "repository_tracked" && value === undefined) return {};
  if (!value || Object.keys(value).length !== 2) throw invalid();
  if (value.type === "file" && typeof value.file_id === "string") return { stagedFileId: value.file_id };
  if (value.type === "text" && typeof value.text === "string" && Buffer.byteLength(value.text) <= 262144) return { content: value.text };
  if (value.type !== "image" || typeof value.base64 !== "string" || value.base64.length > 349528
      || !["image/png", "image/jpeg", "image/gif", "image/webp", "image/heic"].includes(args.mime_type)) throw invalid();
  const content = Buffer.from(value.base64, "base64");
  if (!content.length || content.length > 262144 || content.toString("base64") !== value.base64) throw invalid();
  messageImageBytes(content, args.mime_type);
  return { content };
}
