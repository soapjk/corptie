export const sessionForkDomainOperations=Object.freeze({
readSessionForkSource:Object.freeze({method:"readSessionForkSource",kind:"read"}),
readSessionForkTurnNumber:Object.freeze({method:"readSessionForkTurnNumber",kind:"read"}),
readSessionForkOperation:Object.freeze({method:"readSessionForkOperation",kind:"read"}),
readSessionForkForWorkerSession:Object.freeze({method:"readSessionForkForWorkerSession",kind:"read"}),
assertSessionForkDispatchReady:Object.freeze({method:"assertSessionForkDispatchReady",kind:"read"}),
readSessionForkTimelinePage:Object.freeze({method:"readSessionForkTimelinePage",kind:"read"}),
claimSessionFork:Object.freeze({method:"claimSessionFork",kind:"write"}),
recordSessionForkTarget:Object.freeze({method:"recordSessionForkTarget",kind:"write"}),
beginSessionForkFinalization:Object.freeze({method:"beginSessionForkFinalization",kind:"write"}),
recordSessionForkFailure:Object.freeze({method:"recordSessionForkFailure",kind:"write"}),
appendSessionForkTimeline:Object.freeze({method:"appendSessionForkTimeline",kind:"write"}),
commitSessionFork:Object.freeze({method:"commitSessionFork",kind:"write"}),
});
