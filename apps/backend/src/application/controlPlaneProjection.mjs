// All durable projection facts and their revision are read in one transaction
// in the central Worker. Only transient Provider observations stay on the host.
export function createControlPlaneProjection({ store, environmentName, decorateSessionForClient }) {
  const input = () => ({ environment: environmentName ?? null });
  async function stable(read, decorate, needsRuntime = () => true) {
    const value = await read();
    if (!needsRuntime(value)) return value;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const generation = decorateSessionForClient.projectionGeneration?.();
      const result = await decorate(value);
      if (generation === decorateSessionForClient.projectionGeneration?.()) return result;
    }
    throw Object.assign(new Error('Runtime readiness changed while projecting state.'), { code: 'STATE_SNAPSHOT_UNSTABLE' });
  }
  const decorateState = async state => ({ ...state, sessions: await Promise.all((state.sessions ?? []).map(session => decorateSessionForClient(session))) });
  const readControlPlaneSnapshotEnvelope = () => stable(
    () => store.readClientControlPlaneSnapshot(input()),
    async envelope => ({ ...envelope, state: await decorateState(envelope.state) })
  );
  const controlPlaneSnapshot = async () => (await readControlPlaneSnapshotEnvelope()).state;
  const readControlPlaneChanges = after => stable(
    () => store.readClientControlPlaneChanges(after, input()),
    async changes => ({ ...changes, upserts: await decorateState(changes.upserts) }),
    changes => Boolean(changes.upserts?.sessions?.length)
  );
  const readControlPlaneEntity = (type, id) => stable(
    () => store.readClientControlPlaneEntity(type, id, input()),
    value => decorateSessionForClient(value),
    value => type === 'session' && value != null
  );
  const presentWorkerSessionForClient = task => task ? store.readClientWorkerSessionProjection(task.id, input()) : Promise.resolve(null);
  return { controlPlaneSnapshot, readControlPlaneSnapshotEnvelope, readControlPlaneChanges, readControlPlaneEntity, presentWorkerSessionForClient };
}
