import { useState } from 'react';
import type { PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import { allowSending } from './agent-email.ts';

export function AgentEmailApproval({ submit, cancel }: PluginPendingInteractionProps) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function choose(allow: boolean) {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      if (allow) await submit(allowSending);
      else await cancel();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }
  return <div className="pa-mode-email-approval">
    <p>Turn off Draft-only agent email. Agents will be able to send email through Gmail and Fastmail and email invoices through Xero.</p>
    <div>
      <button type="button" disabled={busy} onClick={() => void choose(false)}>Keep draft-only</button>
      <button type="button" disabled={busy} onClick={() => void choose(true)}>Allow sending</button>
    </div>
    {failed && <p role="alert">BB couldn’t record your choice. Check whether this review is still open.</p>}
  </div>;
}
