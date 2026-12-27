import { useState } from "react";
import { goTo } from "../nav";
import { api } from "../api";
import { usePolledData } from "../usePolledData";
import { isNote } from "../todoView";

/**
 * Node alerts come and go with the node's state. Alerts with an `id` (a damaged
 * state file, a service-fee problem) stay until the operator dismisses them —
 * they report something that already happened and must not go unnoticed.
 */
export function AlertsBar() {
  // Every 30 s while the page is visible (paused in a background tab).
  const polled = usePolledData(api.alerts, 30_000);
  // (Notes are on the start page's list.)
  const alerts = (polled.data ?? []).filter((a) => !isNote(a));
  const [busyId, setBusyId] = useState<string | null>(null);

  const dismiss = async (id: string) => {
    setBusyId(id);
    try {
      await api.alertAck(id);
      polled.refresh();
    } catch {
      // keep it visible; the next poll retries the list
    } finally {
      setBusyId(null);
    }
  };

  if (alerts.length === 0) return null;

  return (
    <div className="alerts">
      {alerts.map((a, i) => (
        <span key={a.id ?? i} className={`alert ${a.level}`}>
          <i className="alert-mark" role="img" aria-label={a.level === "warn" ? "warning" : "note"} />
          {a.message}
          {a.link ? (
            <button className="alert-dismiss" onClick={() => goTo(a.link!.tab, a.link!.sub)}>
              {a.link.label}
            </button>
          ) : null}
          {a.id ? (
            <button
              className="alert-dismiss"
              disabled={busyId === a.id}
              onClick={() => void dismiss(a.id as string)}
              title="I've seen this — dismiss"
            >
              Dismiss
            </button>
          ) : null}
        </span>
      ))}
    </div>
  );
}
