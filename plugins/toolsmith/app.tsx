import { useEffect, useState } from "react";
import { definePluginApp, experimental_Icon as Icon, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./contract.ts";
import { Alert, AlertDescription } from "./components/ui/alert.js";
import { Button } from "./components/ui/button.js";
import { DelayedLoading } from "./components/ui/delayed-loading.js";
import { ResourceStatus } from "./components/ui/resource/atoms.js";
import "./app.css";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
const listWork = (rpc: Rpc) => rpc.call("listWork", {});
type Work = Awaited<ReturnType<typeof listWork>>;
type Row = Work["active"][number] & { ready?: boolean; recorded?: boolean };

function WorkSection({ title, rows, empty }: {
  title: string;
  rows: Row[];
  empty: string;
}) {
  const navigate = useBbNavigate();
  return (
    <section className="toolsmith-section">
      <h2>{title}</h2>
      {rows.length === 0 ? <p className="toolsmith-empty">{empty}</p> : (
        <ul className="toolsmith-list">
          {rows.map(({ thread, title, plugins, ready, recorded }) => (
            <li key={thread}>
              <button className="toolsmith-row" type="button" onClick={() => navigate.toThread(thread)}>
                <span className="toolsmith-row-body">
                  <span className="toolsmith-title">{title}</span>
                  {(plugins.length > 0 || ready || recorded === false) && <span className="toolsmith-plugins">
                    {plugins.map((plugin) => <span className="toolsmith-plugin" key={plugin}>{plugin}</span>)}
                    {ready && <ResourceStatus tone="muted">Ready to retry</ResourceStatus>}
                    {recorded === false && <ResourceStatus tone="warning">Completion unconfirmed</ResourceStatus>}
                  </span>}
                </span>
                <Icon name="ChevronRight" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function ToolsmithPanel() {
  const rpc = useRpc<typeof rpcContract>();
  const [work, setWork] = useState<Work>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      if (document.visibilityState === "visible") {
        try {
          const result = await listWork(rpc);
          if (!disposed) {
            setWork(result);
            setFailed(false);
          }
        } catch {
          if (!disposed) setFailed(true);
        }
      }
      if (!disposed) timer = setTimeout(load, 10_000);
    }
    void load();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [rpc, retry]);

  return (
    <div className="toolsmith-panel">
      {failed && <Alert variant="destructive" className="mb-4 flex flex-wrap items-center gap-2">
        <AlertDescription>{work ? "Couldn’t refresh Toolsmith threads. Showing the last loaded list." : "Couldn’t load Toolsmith threads."}</AlertDescription>
        <Button type="button" variant="outline" size="sm" onClick={() => setRetry((attempt) => attempt + 1)}>Retry</Button>
      </Alert>}
      {!work && !failed && <DelayedLoading><p className="toolsmith-empty" role="status">Loading threads…</p></DelayedLoading>}
      {work && <>
        <WorkSection title="Completed" rows={work.completed} empty={work.completedPartial ? "No completed threads in the results checked." : "No unarchived completed threads."} />
        {work.completedPartial && <p className="toolsmith-empty" role="status">Some earlier handoffs may be missing.</p>}
        <WorkSection title="Active threads" rows={work.active} empty="No active plugin claims." />
        <WorkSection title="Queue" rows={work.queue} empty="No queued claims." />
      </>}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: "work", path: "work", title: "Toolsmith", icon: "toolsmith/tools", component: ToolsmithPanel });
});
