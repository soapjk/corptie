import { messageResourceLinks, parseArtifactDestination } from "./messageResources.mjs";

const unavailable = () => Object.assign(new Error("Message image is unavailable."),
  { code: "MESSAGE_IMAGE_UNAVAILABLE", statusCode: 404 });

/** An authored Markdown image reference is the provider-neutral delivery intent.
 * Tool inspection alone never grants a reply attachment. No filesystem paths or
 * provider-specific heuristics are used to associate an image with a reply.
 */
export async function readDeliveredMessageImage({ store, artifacts, reference, itemId, destination, readImage }) {
  if (typeof destination !== "string" || destination.length > 4096
      || typeof itemId !== "string" || itemId.length > 512) throw unavailable();
  const sessionId = reference.sessionId ?? reference.logicalSessionId;
  const item = store.getSessionItem(sessionId, itemId);
  if (!item || !["agentMessage", "userMessage"].includes(item.type)
      || !messageResourceLinks(item.text).includes(destination)) throw unavailable();
  if (destination.startsWith("corptie-image:")) {
    const sourceID = destination.slice("corptie-image:".length);
    const source = store.getSessionItem(sessionId, sourceID);
    let metadata;
    try { metadata = JSON.parse(source?.rawMetadataJSON ?? "{}"); } catch { throw unavailable(); }
    const images = source?.images ?? metadata.images;
    if (!Array.isArray(images) || images.length !== 1 || !images[0]?.managedPath) throw unavailable();
    const resource = await readImage(images[0].managedPath);
    return { ...resource, fileName: images[0].fileName ?? "image" };
  }
  const pin = parseArtifactDestination(destination);
  if (!pin) throw unavailable();
  const session = reference.metadata?.session ?? store.getSession(sessionId);
  if (!session || !artifacts) throw unavailable();
  return artifacts.readMessageImage({ session, sessionId, ...pin, messageCreatedAt: item.createdAt });
}
