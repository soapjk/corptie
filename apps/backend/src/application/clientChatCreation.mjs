import { creationRoles, requireAvailableRole } from "./creationRoles.mjs";
import { validPermissions } from "../contracts/sessionPermissions.mjs";
import { deviceError, isTrustedClient } from "./clientDeviceAuthority.mjs";
import { executeClientCommand } from "./clientEntityCommands.mjs";
import { validateEntityName } from "../domain/projectTaskValidation.mjs";

export async function clientChatCreationOptions(api) {
  if (!api.chatCreation) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
  const options = await api.chatCreation.options();
  return { schemaVersion: 1,
    ...(await creationRoles(api.store)),
    ...(options.permissionDefaults && { permissionDefaults: {
      sandbox: options.permissionDefaults.sandbox, approvalPolicy: options.permissionDefaults.approvalPolicy
    } }),
    providers: options.providers, defaultProviderId: options.defaultProviderId };
}

export async function createClientChat(api, identity, input, revalidateIdentity) {
  if (!api.chatCreation) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
  if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some(key => !["requestId", "title", "agentId", "providerId", "model", "permissions", "initialMessage"].includes(key))
      || typeof input.requestId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId)
      || ["title", "agentId", "providerId"].some(key => typeof input[key] !== "string"
        || !input[key].trim() || input[key].length > 512)) throw deviceError("INVALID_CHAT_CREATION", 400);
  if (input.model != null && (typeof input.model !== "string" || input.model.length > 200 || /[\r\n\0]/.test(input.model))) throw deviceError("INVALID_CHAT_CREATION", 400);
  if (input.permissions !== undefined && !validPermissions(input.permissions, { presetOnly: identity.kind !== "local_user" && !isTrustedClient(identity) }))
    throw deviceError("INVALID_CHAT_CREATION", 400);
  validateEntityName(input.title, "title", "Chat");
  const submit = input.initialMessage === undefined ? null : api.prepareCreationMessage(identity, input, revalidateIdentity);
  const fields = { ...(submit && { initialMessage: input.initialMessage }), title: input.title, agentId: input.agentId, providerId: input.providerId, ...(input.model ? { model: input.model } : {}),
    ...(input.permissions && { permissions: { sandbox: input.permissions.sandbox, approvalPolicy: input.permissions.approvalPolicy } }) };
  // Validate inside the receipt operation: a replay remains readable even if
  // its Agent or Provider was subsequently removed or disabled.
  return executeClientCommand(api, identity, revalidateIdentity, { kind: "chat_create", entityId: "chats",
    requestId: input.requestId, fields, failureCode: submit ? "CHAT_CREATION_FAILED" : null, uncertainCode: "CHAT_CREATION_UNCERTAIN", run: async () => {
      const agent = await requireAvailableRole(api.store, fields.agentId);
      const options = await api.chatCreation.options();
      if (!options.providers.some(provider => provider.id === fields.providerId && provider.available)) {
        throw deviceError("PROVIDER_CAPABILITY_UNAVAILABLE", 409);
      }
      const session = await api.chatCreation.create({
        agent, deferToolHostFinalization: true, providerId: fields.providerId, title: fields.title,
        ...fields.permissions,
        ...(fields.model && { model: fields.model }),
        ...(fields.initialMessage?.reasoningLevel && { reasoningLevel: fields.initialMessage.reasoningLevel }),
        ...(fields.initialMessage?.serviceTier && { serviceTier: fields.initialMessage.serviceTier }),
        ...(fields.title === "新对话" && { autoUniqueTitle: true })
      });
      if (!session?.id) throw deviceError("CHAT_CREATION_UNCERTAIN", 503);
      const logicalSessionId = session.logicalSessionId ?? session.external?.logicalSessionId
        ?? (api.readSession ? (await api.session(session.id)).logicalSessionId : null);
      if (submit) await submit(session);
      return { sessionId: session.id, ...(logicalSessionId && { logicalSessionId }), title: session.title ?? fields.title };
    } });
}
