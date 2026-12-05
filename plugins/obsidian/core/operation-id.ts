import { randomUUID } from 'node:crypto';

// Both the direct receipt ledger and iCloud's overlay accept UUIDv7.
export function noteOperationId(now = Date.now(), uuid: string = randomUUID()) {
  const time = Math.floor(now).toString(16).padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8)}-7${uuid.slice(15)}`;
}
