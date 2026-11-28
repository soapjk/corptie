const reads = ['readRuntimeQueueSnapshot'];
const writes = ['decideRuntimeQueueOperation', 'recordRuntimeQueueBlock', 'rerouteRuntimeQueueOperation',
  'endMessageReceiptWait', 'recoverRuntimeQueueOperation', 'claimRuntimeQueueOperation', 'claimIdleUserDispatch', 'prepareRuntimeQueueDispatch', 'settleRuntimeQueueDispatch'];
export const runtimeQueueDomainOperations = Object.freeze(Object.fromEntries([
  ...reads.map(method => [method, Object.freeze({ method, kind: 'read' })]),
  ...writes.map(method => [method, Object.freeze({ method, kind: 'write' })])
]));
