const tool = (name, description, properties, required = [], executionEffect = "write") => ({ name, description, executionEffect,
  inputSchema: { type: "object", properties, required, additionalProperties: false } });
export const sessionMailboxDynamicTools = [
  tool("corptie_mailbox_list", "List this Session's external inbox. Reading does not claim or consume messages.", {
    filter: { type: "string", enum: ["pending", "all", "abnormal"] },
    sourceType: { type: "string", enum: ["channel", "automation", "background", "system"] },
    beforeCursor: { type: "string", pattern: "^[1-9][0-9]*$" }, limit: { type: "integer", minimum: 1, maximum: 100 }
  }, [], "read"),
  tool("corptie_mailbox_get", "Read one inbox message with original provenance, without consuming its queued delivery.", {
    messageId: { type: "string", minLength: 1 }
  }, ["messageId"], "read"),
  tool("corptie_mailbox_adopt", "Atomically adopt up to 8 unclaimed inbox messages into the current active turn. Returns their full contents; prevents a later duplicate delivery. Never use merely to mark messages read.", {
    messageIds: { type: "array", minItems: 1, maxItems: 8, uniqueItems: true, items: { type: "string", minLength: 1 } }
  }, ["messageIds"])
];
export async function callSessionMailboxTool(service,{context,tool,arguments:args}) {
  const live=await context?.revalidate?.()??context;
  const operation=tool==='corptie_mailbox_adopt'?'mutateSessionMailboxTool':'readSessionMailboxTool';
  return service.store[tool==='corptie_mailbox_adopt'?'command':'query'](operation,[{context:{metadata:live?.metadata??null,binding:live?.binding??null},tool,arguments:args??{}}]);
}
