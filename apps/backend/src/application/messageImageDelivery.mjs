import {messageResourceReference} from "./messageResourceLinks.mjs";

/** The database authorizes the exact authored link and immutable version.
 * File/Artifact I/O remains on the host, followed by a fresh authority check. */
export async function readDeliveredMessageImage({store,artifacts,reference,itemId,destination,readImage}) {
  if(typeof store?.readDeliveredImageAuthority!=="function")throw new TypeError("Message images require the asynchronous database port.");
  const source=messageResourceReference(reference);
  const plan=await store.readDeliveredImageAuthority(source,itemId,destination);
  let resource;
  if(plan.kind==='managed')resource={...await readImage(plan.managedPath),fileName:plan.fileName};
  else{
    if(!artifacts)throw Object.assign(new Error('Message image is unavailable.'),{code:'MESSAGE_IMAGE_UNAVAILABLE',statusCode:404});
    resource=await artifacts.readMessageImage({session:plan.session,sessionId:plan.sessionId,artifactId:plan.artifactId,
      logicalSessionId:plan.route?.logicalSessionId, bindingId:plan.route?.bindingId, routingVersion:plan.route?.routingVersion,
      projectId:plan.session.projectId, referenceId:plan.referenceId,
      version:plan.version,contentHash:plan.contentHash,messageCreatedAt:plan.messageCreatedAt});
  }
  await store.readDeliveredImageAuthority(source,itemId,destination,plan.fingerprint);
  return resource;
}
