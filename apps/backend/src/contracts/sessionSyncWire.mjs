// The parent-owned schema is shared with every SDK. Optional wire encodings
// become available only after their discriminator is in that contract.
import schema from "./session-sync-v1.schema.json" with { type: "json" };
import { createHash } from "node:crypto";

export const sessionSyncRequestId = commandId => createHash("sha256").update(JSON.stringify(["session-sync-v1", commandId])).digest("hex");

export const supportsMessageAppend = schema.$defs.operation.oneOf.some(
  variant => variant.properties?.op?.const === "message.append"
);
export const supportsBatchParts = schema.oneOf.some(
  variant => variant.properties?.type?.const === "batchPart"
);
