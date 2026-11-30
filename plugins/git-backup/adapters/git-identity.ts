import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function createIdentity(path: string): Promise<string> {
  await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-C', 'BB Git Backup', '-N', '', '-f', path], {
    timeout: 15_000, maxBuffer: 4096,
  });
  const publicKey = (await readFile(path + '.pub', 'utf8')).trim();
  if (!/^ssh-ed25519 [A-Za-z0-9+/=]+ BB Git Backup$/.test(publicKey)) throw new Error('key_invalid');
  return publicKey;
}
