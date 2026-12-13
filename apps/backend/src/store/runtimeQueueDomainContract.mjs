const reads = ['readMessageQueue', 'readRuntimeQueueSnapshot', 'readOrdinaryMessageScope', 'readClientIntentKeys'];
const writes = ['setMessageQueuePaused', 'releaseLiveQueuedMessage', 'projectLiveMessageStart', 'projectLiveMessageEnd', 'decideRuntimeQueueOperation', 'recordRuntimeQueueBlock', 'rerouteRuntimeQueueOperation',
  'endMessageReceiptWait', 'recoverRuntimeQueueOperation', 'claimRuntimeQueueOperation', 'claimIdleUserDispatch', 'prepareRuntimeQueueDispatch', 'settleRuntimeQueueDispatch'];
export const runtimeQueueDomainOperations = Object.freeze(Object.fromEntries([
  ...reads.map(method => [method, Object.freeze({ method, kind: 'read' })]),
  ...writes.map(method => [method, Object.freeze({ method, kind: 'write' })])
]));
