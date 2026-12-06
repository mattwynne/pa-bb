import { CloudError } from '../core/ports.ts';
import type { Mirror } from '../core/ports.ts';
import { CLOUD_LIST_SCAN_LIMIT, cloudFail } from '../core/cloud-files.ts';
import type { CloudEntry, CloudFileSource } from '../core/cloud-files.ts';
import { selectedRemote } from './rclone-cloud-provider.ts';
import type { RcloneProcess } from './rclone-process.ts';
import type { MirrorRuntime } from './mirror-runtime.ts';

const base = (mirror: Mirror) => selectedRemote(mirror).slice('icloud:'.length).split('/');
const modTime = (value: unknown) => typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value)) ? value : null;

// Production cloud reads go through the owned daemon only; see RcloneProcess.driveRead.
export class RcloneCloudFiles implements CloudFileSource {
  constructor(private readonly worker: Pick<RcloneProcess, 'listDrive' | 'openDrive'>, private readonly runtime: Pick<MirrorRuntime, 'verifyReadSource'>) {}
  verify(mirror: Mirror, signal: AbortSignal) { return this.runtime.verifyReadSource(mirror, signal); }
  async list(mirror: Mirror, directory: string[], signal: AbortSignal) {
    const result = await this.worker.listDrive([...base(mirror), ...directory], signal);
    if (!Array.isArray(result?.list)) throw new CloudError('sync_failed');
    const entries: CloudEntry[] = [];
    for (const item of result.list.slice(0, CLOUD_LIST_SCAN_LIMIT)) {
      const time = modTime(item?.ModTime);
      if (typeof item?.Name !== 'string' || typeof item.IsDir !== 'boolean' || time === null ||
          (!item.IsDir && (!Number.isSafeInteger(item.Size) || item.Size < 0))) cloudFail('unavailable');
      entries.push({ name: item.Name, isDir: item.IsDir, size: item.IsDir ? 0 : item.Size, modTime: time! });
    }
    return { entries, complete: result.list.length <= CLOUD_LIST_SCAN_LIMIT };
  }
  async open(mirror: Mirror, path: string[], signal: AbortSignal) {
    const response = await this.worker.openDrive([...base(mirror), ...path], signal);
    if (response.statusCode !== 200) {
      response.destroy();
      cloudFail(response.statusCode === 404 ? 'not_found' : 'unavailable');
    }
    const length = response.headers['content-length'];
    return { stream: response, length: typeof length === 'string' && /^\d{1,16}$/.test(length) ? Number(length) : null };
  }
}
