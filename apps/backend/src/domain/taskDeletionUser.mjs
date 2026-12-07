export function isTaskDeletionUser(actor) {
  return actor?.type === "user" && (actor.id === "user:local-macos" ||
    /^user:paired-device:[A-Za-z0-9_:-]{1,128}$/.test(String(actor.id ?? "")));
}
