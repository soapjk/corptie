import { BenchmarkControlPlane } from "../benchmark/controlPlane.mjs";

export function createBenchmarkDatabase(store) {
  const plane = new BenchmarkControlPlane({store});
  return {
    benchmarkCreateExperiment: (...args) => plane.createExperiment(...args),
    benchmarkGetExperiment: (...args) => plane.getExperiment(...args),
    benchmarkListExperiments: (...args) => plane.listExperiments(...args),
    benchmarkGetReport: (...args) => plane.getReport(...args),
    benchmarkGetDecision: (...args) => plane.getDecision(...args),
    benchmarkScope: (...args) => plane.scope(...args),
    benchmarkRunCreateAttempt: (...args) => plane.controlStore.createAttempt(...args),
    benchmarkRunGetExperiment: (...args) => plane.controlStore.getExperiment(...args),
    benchmarkRunGetGateDecision: (...args) => plane.controlStore.getGateDecision(...args),
    benchmarkRunGetReport: (...args) => plane.controlStore.getReport(...args),
    benchmarkRunLinkReceipts: (...args) => plane.controlStore.linkReceipts(...args),
    benchmarkRunListRunReports: (...args) => plane.controlStore.listRunReports(...args),
    benchmarkRunSaveGateDecision: (...args) => plane.controlStore.saveGateDecision(...args),
    benchmarkRunSaveReport: (...args) => plane.controlStore.saveReport(...args),
    benchmarkRunTransitionExperiment: (...args) => plane.controlStore.transitionExperiment(...args),
    benchmarkRunUpdateAttemptControl: (...args) => plane.controlStore.updateAttemptControl(...args),
    readBenchmarkSearchReceipt: (sessionId, scenarioId) => findSearchReceipt(store, sessionId, scenarioId)
  };
}

function findSearchReceipt(store, logicalSessionId, scenarioId) {
  const row = store.selectOne(`SELECT receipt_json FROM project_code_receipts
    WHERE logical_session_id=? AND receipt_type='SearchReceipt' AND json_extract(receipt_json,'$.searchScenarioId')=?
    ORDER BY created_at DESC LIMIT 1`, [logicalSessionId, scenarioId]);
  return row ? JSON.parse(row.receipt_json) : null;
}
