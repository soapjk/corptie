import { createdAtFromOrNow } from "../utils/timestamps.mjs";
import { providerRawMetadataJSON } from "../utils/providerRawMetadata.mjs";
import { toolExecutionForItem, withToolExecutionMetadata } from "../utils/toolExecutionProjection.mjs";
import { withChangeSetMetadata } from "../utils/changeSetProjection.mjs";
import { timelineItem } from "../domain/timelineItemContract.mjs";

// One mutation boundary for native runtime items and their correlated tool
// results. Uses the existing Session arrays and the configured retention limit.
export function createClaudeTimelineWriter({ maxItems, emitProviderEvent }) {
  function appendItem(session, item) {
    const createdAt = createdAtFromOrNow(item);
    // An item that already carries its rendered copy (a lifecycle notice, a
    // decision card) passes through untouched. Anything else is rendered here,
    // and only from the shared contract.
    const rendered = item.title != null && item.text != null
      ? item
      : timelineItem({
        type: item.type,
        status: item.status ?? null,
        agentName: session.agentName || "Claude Code",
        canonical: item.canonical ?? { text: item.text ?? "" }
      });
    const appendedItem = {
      id: item.id ?? `${session.id}:${session.nextItemSeq}`,
      turnId: item.turnId ?? session.currentTurnId ?? session.id,
      turnStatus: session.status,
      type: rendered.type,
      title: rendered.title,
      text: rendered.text,
      options: item.options ?? null,
      ...(item.userInput ? { userInput: item.userInput } : {}),
      ...(item.neutralNotice ? { neutralNotice: true } : {}),
      status: rendered.status,
      toolUseId: item.toolUseId ?? null,
      changeSet: item.changeSet ?? null,
      createdAt,
      presentationRole: item.presentationRole ?? null,
      presentationText: item.presentationText ?? null,
      rawMetadataJSON: item.rawMetadataJSON ?? providerRawMetadataJSON(
        "claude-sdk",
        item.rawPayload ?? item,
        { source: item.rawPayload ? "provider_event" : "normalized_item" }
      )
    };
    if (appendedItem.toolUseId) {
      appendedItem.rawMetadataJSON = withToolExecutionMetadata(
        appendedItem.rawMetadataJSON,
        toolExecutionForItem(appendedItem, {
          native: { tool: item.title }, input: item.canonical?.toolInput ?? appendedItem.text, result: item.toolResult
        })
      );
    }
    appendedItem.rawMetadataJSON = withChangeSetMetadata(
      appendedItem.rawMetadataJSON, appendedItem.changeSet
    );
    session.items.push(appendedItem);
    session.nextItemSeq += 1;
    if (session.items.length > maxItems()) {
      session.items = session.items.slice(-maxItems());
    }
    emitProviderEvent(session, {
      type: claudeItemProviderEventType(appendedItem),
      turnId: appendedItem.turnId,
      itemId: appendedItem.id,
      item: appendedItem,
      occurredAt: appendedItem.createdAt
    });
    return appendedItem;
  }

  return { appendItem };
}

function claudeItemProviderEventType(item) {
  if (item?.neutralNotice) return "execution.notice";
  if (item?.type === "userInput") return "interaction.requested";
  if (item?.type === "agentMessage" || item?.type === "reasoning") {
    return "assistant.message.delta";
  }
  if (item?.type === "choice") return "approval.requested";
  if (item?.status === "failed") return "tool.failed";
  if (item?.status === "completed") return "tool.completed";
  return "tool.started";
}
