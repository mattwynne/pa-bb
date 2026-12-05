// The direct Obsidian ledger and the guarded iCloud overlay both accept UUIDv7.
export function noteOperationId(now = Date.now()) {
  const time = now.toString(16).padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8)}-7${globalThis.crypto.randomUUID().slice(15)}`;
}
