// Released through 0.5.383 (250f85755). Append reviewed release entries
// here. Manifest generation must never rewrite this independent record.
const released = [
  [46, "session-lifecycle", "4749719affc7312329a08fcbbc802fef6e0d8991edc72a23bab1d6e4a4a1ce65"],
  [47, "receipt-owners", "be0172819f5dfa3d388202a8d1202d0b587585e0d045f16fb49da294f609f68b"],
  [48, "session-cleanup", "bb7c7f8388324535c310837c10ff4269ce5b21ee1edf58af0b5bcbcd56fe8801"],
  [49, "session-identity", "39d9c4feb1d6180d55f06002525f78f50ce3f8afad86963cb99fa18b0c12cd60"],
  [50, "session-sort-time", "43e6a9d09ba9343f399093aab4fd9c04f4516dbb8e8f2a070b6631f3463023aa"],
  [51, "remove-session-priority", "147d9cea0334bbe06fe020ad8eb9476566cf5f17e747fe21660b7633d23720eb"],
  [52, "startup-permissions", "ccb4d12447d1aab002bacc4acccf6ca27c134ff6bcbd926ed004e572ad0ef1d2"],
];

export const releasedVersions = Object.freeze(released.map(([version]) => version));

export function checkReleasedSteps(entries) {
  for (const [index, [version, id, sha256]] of released.entries()) {
    const step = entries[index];
    if (step?.version !== version || step.id !== id || step.sha256 !== sha256) {
      throw new Error(`Released migration v${version} (${id}) changed or missing. Add a new migration instead.`);
    }
  }
}
