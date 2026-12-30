// Reference pages use immutable identities. Display ordinals may change when
// a checklist is reordered and are never used to locate the next page.
const sections = {
  checklist: {
    select: `c.plan_id AS planId,json_extract(s.value,'$.stepId') AS stepId,s.key AS ordinal,
      json_extract(s.value,'$.status') AS status,substr(json_extract(s.value,'$.text'),1,300) AS text,
      substr(json_extract(s.value,'$.reason'),1,200) AS reason`,
    from: "execution_checklist_plans c,json_each(c.body_json,'$.steps') s WHERE c.worker_session_id=?",
    keys: ["coalesce(json_extract(c.body_json,'$.createdAt'),'')", "c.plan_id", "json_extract(s.value,'$.stepId')"]
  },
  deliveries: {
    select: `operation_id AS operationId,child_worker_session_id AS childWorkerSessionId,
      parent_worker_session_id AS parentWorkerSessionId,state,phase,error_code AS errorCode,
      substr(error_message,1,300) AS errorMessage`,
    from: "child_session_delivery_operations WHERE (? IN (child_worker_session_id,parent_worker_session_id))",
    keys: ["created_at", "operation_id"]
  },
  verification: {
    select: "execution_id AS executionId,status,created_at AS createdAt",
    from: "verification_budget_charges WHERE executor_worker_session_id=?",
    keys: ["created_at", "instruction_id", "execution_id"]
  }
};

export function createContextReadRecords(store) {
  return {
    workerSessionSection(section, id, limit, position) {
      const { select, from, keys } = sections[section];
      const after = position ? ` AND (${keys.join(",")}) < (${keys.map(() => "?").join(",")})` : "";
      const rows = store.selectAll(
        `SELECT ${select},json_array(${keys.join(",")}) AS page_key FROM ${from}${after}
         ORDER BY ${keys.map(key => key + " DESC").join(",")} LIMIT ?`,
        [id, ...(position ?? []), limit + 1]);
      const nextCursor = rows.length > limit ? JSON.parse(rows[limit - 1].page_key) : null;
      return { items: rows.slice(0, limit).map(({ page_key, ...item }) => item), nextCursor };
    }
  };
}
