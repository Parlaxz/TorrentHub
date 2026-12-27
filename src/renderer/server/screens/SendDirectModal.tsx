/** Send a magnet/link to a paired client's local download queue ("friend mode"). */

import { useEffect, useState } from "react";
import type { PairedClientInfo, SentDirectJob, VikingRelayServerBridge } from "../bridge/types";
import { formatEta, formatSpeed } from "../domain/format";
import { Button, Modal, TextField } from "../components/ui";

const STATE_LABEL: Record<SentDirectJob["state"], string> = {
  queued: "Queued on friend",
  accepted: "Accepted",
  declined: "Declined",
};

const STATUS_LABEL: Record<string, string> = {
  metadata: "Reading metadata",
  queued: "Queued",
  downloading: "Downloading",
  waiting_for_peers: "Waiting for peers",
  checking: "Checking",
  moving: "Moving",
  stopped: "Stopped",
  completed: "Completed",
  error: "Error",
  unknown: "Unknown",
};

export function SendDirectModal({
  open,
  onClose,
  bridge,
}: {
  open: boolean;
  onClose: () => void;
  bridge: VikingRelayServerBridge;
}) {
  const [clients, setClients] = useState<PairedClientInfo[]>([]);
  const [target, setTarget] = useState("");
  const [source, setSource] = useState("");
  const [sent, setSent] = useState<SentDirectJob[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SentDirectJob | null>(null);
  const [deleteCleanup, setDeleteCleanup] = useState(true);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void (async () => {
      try {
        const list = bridge.listPairedClients ? await bridge.listPairedClients() : [];
        if (!cancelled) {
          setClients(list);
          setTarget((t) => t || list[0]?.clientId || "");
        }
        if (bridge.listDirectJobs) {
          const jobs = await bridge.listDirectJobs();
          if (!cancelled) setSent(jobs);
        }
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, bridge]);

  // Automatic sender telemetry: refresh the sent list while the modal is open.
  useEffect(() => {
    if (!open || !bridge.listDirectJobs) return;
    let cancelled = false;
    const refresh = async (): Promise<void> => {
      try {
        const jobs = await bridge.listDirectJobs!();
        if (!cancelled) setSent(jobs);
      } catch {
        /* keep the last snapshot */
      }
    };
    const timer = window.setInterval(() => void refresh(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open, bridge]);

  const send = async (): Promise<void> => {
    if (!bridge.sendDirectJob || !target) return;
    setError(null);
    setBusy(true);
    try {
      const res = await bridge.sendDirectJob(source.trim(), target);
      if (!res.ok) {
        setError(res.error ?? "Could not send.");
      } else {
        setSource("");
        setSent(bridge.listDirectJobs ? await bridge.listDirectJobs() : null);
      }
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = async (): Promise<void> => {
    if (!deleteTarget) return;
    if (!bridge.deleteDirectJob) {
      setDeleteError("Delete is not available in this build.");
      return;
    }
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      const res = await bridge.deleteDirectJob(deleteTarget.id, deleteCleanup);
      if (!res.ok) {
        setDeleteError(res.error ?? "Could not delete that link.");
        return;
      }
      setDeleteTarget(null);
      if (bridge.listDirectJobs) {
        setSent(await bridge.listDirectJobs());
      } else {
        setSent((list) => list?.filter((job) => job.id !== deleteTarget.id) ?? null);
      }
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : "Could not delete that link.");
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <>
    <Modal open={open} onClose={onClose} title="Send to friend" wide>
      <div className="space-y-4">
        {clients.length === 0 ? (
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            No paired clients yet. Pair your friend's PC first.
          </p>
        ) : (
          <>
            <label className="block text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
              Friend
              <select
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                className="mt-1 w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
                data-testid="send-target"
              >
                {clients.map((c) => (
                  <option key={c.clientId} value={c.clientId}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>

            <TextField
              id="send-direct-source"
              label="Magnet or link"
              value={source}
              onChange={(e) => setSource(e.target.value)}
              placeholder="magnet:?xt=… or https://…"
              hint="Their app downloads it locally — no ZIP, no upload."
            />

            {error ? (
              <p role="alert" className="text-sm text-red-600 dark:text-red-400" data-testid="send-error">
                {error}
              </p>
            ) : null}

            <div className="flex justify-end">
              <Button variant="primary" disabled={busy || source.trim().length === 0} onClick={() => void send()} data-testid="send-direct">
                Send
              </Button>
            </div>

            {sent && sent.length > 0 ? (
              <div className="border-t border-zinc-100 pt-3 dark:border-zinc-800">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                  Sent
                </h3>
                <ul className="mt-1 space-y-2 text-xs" data-testid="sent-list">
                  {sent.map((j) => {
                    const p = j.progress ?? null;
                    const pct = p?.progressPct ?? null;
                    const statusLabel = p?.status
                      ? (STATUS_LABEL[p.status] ?? p.status)
                      : null;
                    return (
                      <li key={j.id} className="space-y-0.5">
                        <div className="flex items-center justify-between gap-3">
                          <span className="min-w-0 flex-1 truncate text-zinc-700 dark:text-zinc-300">{j.source}</span>
                          <span className="flex shrink-0 items-center gap-2 text-zinc-500 dark:text-zinc-400">
                            {j.receivedAt ? (
                              <span
                                className="rounded-full border border-emerald-500 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400"
                                title={`Acknowledged by ${j.targetName}`}
                                data-testid={`sent-received-${j.id}`}
                              >
                                Received ✓
                              </span>
                            ) : null}
                            <span>
                              {j.fromName && j.fromName !== "Server" ? `from ${j.fromName} · ` : ""}→ {j.targetName} ·{" "}
                              {STATE_LABEL[j.state]}
                            </span>
                            <button
                              type="button"
                              className="shrink-0 rounded border border-red-300 px-1.5 py-0.5 text-[10px] font-medium text-red-700 hover:bg-red-50 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950/40"
                              aria-label={`Delete link sent to ${j.targetName}`}
                              onClick={() => {
                                setDeleteCleanup(true);
                                setDeleteError(null);
                                setDeleteTarget(j);
                              }}
                              data-testid={`delete-sent-${j.id}`}
                            >
                              Delete
                            </button>
                          </span>
                        </div>
                        {p ? (
                          <div className="flex flex-wrap gap-x-3 gap-y-0.5 tabular-nums text-zinc-500 dark:text-zinc-400">
                            {statusLabel ? <span>{statusLabel}</span> : null}
                            {pct != null ? <span>{Math.floor(Math.max(0, Math.min(100, pct)))}%</span> : null}
                            {p.dlSpeedBps != null ? <span>{formatSpeed(p.dlSpeedBps)}</span> : null}
                            {p.etaSeconds != null ? <span>ETA {formatEta(p.etaSeconds)}</span> : null}
                            {p.seeds != null ? <span>Seeds {p.seeds}</span> : null}
                            {p.peers != null ? <span>Peers {p.peers}</span> : null}
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}
          </>
        )}
      </div>
    </Modal>

    <Modal
      open={deleteTarget !== null}
      onClose={() => {
        if (!deleteBusy) setDeleteTarget(null);
      }}
      title="Delete sent link"
    >
      <div className="space-y-3">
        <p className="text-sm text-zinc-700 dark:text-zinc-300">
          Delete the link sent to <span className="font-semibold">{deleteTarget?.targetName}</span>?
        </p>
        <label className="flex cursor-pointer items-start gap-2 text-sm text-zinc-700 dark:text-zinc-300">
          <input
            type="checkbox"
            checked={deleteCleanup}
            onChange={(event) => setDeleteCleanup(event.target.checked)}
            className="mt-0.5 h-4 w-4"
            data-testid="delete-sent-cleanup"
          />
          <span>
            Remove from qBittorrent and delete downloaded local files
            <span className="mt-0.5 block text-xs text-zinc-500 dark:text-zinc-400">
              Off: hide this link from your list only — the friend&apos;s download and files stay.
            </span>
          </span>
        </label>
        {deleteError ? (
          <p role="alert" className="text-xs text-red-600 dark:text-red-400">
            {deleteError}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button
            variant="ghost"
            onClick={() => setDeleteTarget(null)}
            disabled={deleteBusy}
            data-testid="cancel-delete-sent"
          >
            Cancel
          </Button>
          <Button
            variant="danger"
            onClick={() => void confirmDelete()}
            disabled={deleteBusy}
            data-testid="confirm-delete-sent"
          >
            {deleteBusy ? "Deleting…" : "Delete"}
          </Button>
        </div>
      </div>
    </Modal>
    </>
  );
}
