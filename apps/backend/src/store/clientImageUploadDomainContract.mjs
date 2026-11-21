export const imageUploadPolicy = Object.freeze({ version: 1, maximumImages: 8,
  maximumBytes: 20 * 1024 * 1024, chunkBytes: 512 * 1024, maximumAgeSeconds: 604800 });
// Leaves room for smaller transport chunks while bounding SQL rows and the
// number of RPC round trips required to assemble one image (normally 40).
export const maximumImageUploadChunks = 128;

const reads = ["readClientImageUploadStatus", "resolveClientImageUpload"];
const writes = ["initializeClientImageUploadSchema", "beginClientImageUpload", "appendClientImageUpload",
  "removeClientImageUpload", "cleanupClientImageUploads"];
export const clientImageUploadDomainOperations = Object.freeze(Object.fromEntries([
  ...reads.map(method => [method, Object.freeze({ method, kind: "read" })]),
  ...writes.map(method => [method, Object.freeze({ method, kind: "write" })])
]));
