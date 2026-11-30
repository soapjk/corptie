// The parent-owned schema is shared with every SDK. Optional wire encodings
// become available only after their discriminator is in that contract.
import schema from "./session-sync-v1.schema.json" with { type: "json" };

export const supportsMessageAppend = schema.$defs.operation.oneOf.some(
  variant => variant.properties?.op?.const === "message.append"
);
export const supportsBatchParts = schema.oneOf.some(
  variant => variant.properties?.type?.const === "batchPart"
);
