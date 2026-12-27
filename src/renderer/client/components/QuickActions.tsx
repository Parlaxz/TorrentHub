import { useEffect, useState } from "react";
import { Button, ErrorText, Panel, SectionTitle } from "./ui";
import type { Friend, VikingBridge } from "../lib/bridge";
import { validateIntakeInput } from "../lib/intake";

/**
 * Home-screen quick send: paste a link and drop it into a friend's queue
 * without opening a draft or file selection first.
 */
export function QuickSendPanel({
  bridge,
  connected,
  onSent,
}: {
  bridge: VikingBridge | null;
  connected: boolean;
  onSent: () => void;
}) {
  const [friends, setFriends] = useState<Friend[]>([]);
  const [showAdd, setShowAdd] = useState(false);
  const [available, setAvailable] = useState<Array<{ clientId: string; name: string }>>([]);
  const [pickId, setPickId] = useState("");
  const [target, setTarget] = useState("");
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [pasteBusy, setPasteBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge
      .friendsGet()
      .then((list) => {
        if (!alive) return;
        setFriends(list);
        setTarget((current) =>
          list.some((f) => f.clientId === current) ? current : (list[0]?.clientId ?? ""),
        );
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [bridge]);

  const displayName = (f: Friend): string => f.alias ?? f.name;

  const openAdd = async (): Promise<void> => {
    if (!bridge) return;
    setMessage(null);
    setError(null);
    setShowAdd(true);
    try {
      const list = await bridge.clientsList();
      setAvailable(list);
      setPickId(list[0]?.clientId ?? "");
    } catch (err) {
      setAvailable([]);
      setError(err instanceof Error ? err.message : "Could not reach the server.");
    }
  };

  const addFriend = async (): Promise<void> => {
    const pick = available.find((c) => c.clientId === pickId);
    if (!bridge || !pick) return;
    try {
      const list = await bridge.friendsAdd(pick);
      setFriends(list);
      setTarget(pick.clientId);
      setShowAdd(false);
      setMessage(`Added ${pick.name} as a friend.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add that friend.");
    }
  };

  const removeFriend = async (clientId: string): Promise<void> => {
    if (!bridge) return;
    try {
      const list = await bridge.friendsRemove(clientId);
      setFriends(list);
      if (target === clientId) setTarget(list[0]?.clientId ?? "");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove that friend.");
    }
  };

  const startRename = (f: Friend): void => {
    setRenamingId(f.clientId);
    setRenameDraft(f.alias ?? "");
    setMessage(null);
    setError(null);
  };

  const saveRename = async (): Promise<void> => {
    if (!bridge || !renamingId) return;
    setRenameBusy(true);
    try {
      const res = await bridge.friendsRename(renamingId, renameDraft);
      if (res.ok) {
        setFriends(res.value);
        setRenamingId(null);
        setRenameDraft("");
      } else {
        setError(res.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not rename that friend.");
    } finally {
      setRenameBusy(false);
    }
  };

  const pasteClipboard = async (): Promise<void> => {
    if (!bridge) return;
    setPasteBusy(true);
    setError(null);
    try {
      const text = (await bridge.readText()).trim();
      if (!text) {
        setError("Clipboard is empty — copy a magnet link or torrent URL first.");
        return;
      }
      setLink(text);
    } finally {
      setPasteBusy(false);
    }
  };

  const send = async (): Promise<void> => {
    if (!bridge || !target) return;
    const invalid = validateIntakeInput(link);
    if (invalid) {
      setError(invalid);
      return;
    }
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      const res = await bridge.sendToFriend(link.trim(), target);
      if (res.ok) {
        setLink("");
        setMessage("Sent ✓");
        onSent();
      } else {
        setError(res.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send that link.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid="quick-send-panel">
      <Panel className="mt-4">
        <SectionTitle
          right={
            <Button
              variant="ghost"
              onClick={() => void openAdd()}
              disabled={!connected}
              data-testid="add-friend"
            >
              + Add friend
            </Button>
          }
        >
          Quick send to friend
        </SectionTitle>

        {friends.length === 0 ? (
          <p className="text-xs text-zinc-500 dark:text-zinc-400" data-testid="no-friends">
            No friends yet. Add other clients on this Radmin network to send them links directly.
          </p>
        ) : (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-1.5">
              {friends.map((f) => (
                <span
                  key={f.clientId}
                  className={`flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs ${
                    target === f.clientId
                      ? "border-blue-500 bg-blue-50 text-blue-700 dark:border-blue-700 dark:bg-blue-950/40 dark:text-blue-300"
                      : "border-zinc-300 text-zinc-600 dark:border-zinc-700 dark:text-zinc-400"
                  }`}
                  title={f.alias ? `Paired as ${f.name}` : undefined}
                >
                  <button
                    type="button"
                    onClick={() => setTarget(f.clientId)}
                    aria-pressed={target === f.clientId}
                    data-testid={`friend-${f.clientId}`}
                  >
                    {displayName(f)}
                  </button>
                  <button
                    type="button"
                    aria-label={`Rename ${displayName(f)}`}
                    title="Give this friend a nickname"
                    className="text-zinc-400 hover:text-blue-500"
                    onClick={() => startRename(f)}
                    data-testid={`friend-rename-${f.clientId}`}
                  >
                    ✎
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove ${displayName(f)}`}
                    className="text-zinc-400 hover:text-red-500"
                    onClick={() => void removeFriend(f.clientId)}
                  >
                    ✕
                  </button>
                </span>
              ))}
            </div>

            {renamingId ? (
              <div className="flex gap-2" data-testid="friend-rename-panel">
                <input
                  value={renameDraft}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void saveRename();
                    if (e.key === "Escape") setRenamingId(null);
                  }}
                  placeholder="Nickname (blank = paired name)"
                  aria-label="Friend nickname"
                  maxLength={32}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={renameBusy}
                  className="min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-[13px] text-zinc-900 shadow-sm focus:outline-none focus:ring-2 focus:ring-blue-500/60 disabled:opacity-60 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                  data-testid={`friend-rename-input-${renamingId}`}
                />
                <Button
                  onClick={() => void saveRename()}
                  disabled={renameBusy}
                  data-testid={`friend-rename-save-${renamingId}`}
                >
                  Save
                </Button>
                <Button variant="ghost" onClick={() => setRenamingId(null)} disabled={renameBusy}>
                  Cancel
                </Button>
              </div>
            ) : null}

            <div className="flex gap-2">
              <input
                value={link}
                onChange={(e) => setLink(e.target.value)}
                placeholder="Link to send…"
                aria-label="Link to send to friend"
                spellCheck={false}
                autoComplete="off"
                disabled={!connected || !target}
                className="min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-3 py-2 font-mono text-[13px] text-zinc-900 shadow-sm focus:outline-none focus:ring-2 focus:ring-blue-500/60 disabled:opacity-60 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                data-testid="friend-link-input"
              />
              <Button
                variant="ghost"
                onClick={() => void pasteClipboard()}
                disabled={pasteBusy || !connected}
                data-testid="friend-paste"
                title="Paste from clipboard"
              >
                Paste
              </Button>
              <Button
                onClick={() => void send()}
                disabled={busy || !connected || !target || !link.trim()}
                data-testid="send-to-friend"
              >
                Send
              </Button>
            </div>
            {!target ? (
              <p className="text-[11px] text-zinc-400 dark:text-zinc-600">
                Pick a friend above to enable sending.
              </p>
            ) : null}
            {message ? (
              <p role="status" className="text-xs text-emerald-600 dark:text-emerald-400" data-testid="quick-send-message">
                {message}
              </p>
            ) : null}
            <ErrorText>{error}</ErrorText>
          </div>
        )}

        {showAdd ? (
          <div className="mt-3 rounded-md border border-zinc-200 p-3 dark:border-zinc-700" data-testid="add-friend-panel">
            {available.length === 0 ? (
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                No other paired clients found on the server.
              </p>
            ) : (
              <>
                <select
                  value={pickId}
                  onChange={(e) => setPickId(e.target.value)}
                  className="w-full rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                  aria-label="Choose paired client"
                  data-testid="add-friend-select"
                >
                  {available.map((c) => (
                    <option key={c.clientId} value={c.clientId}>
                      {c.name}
                    </option>
                  ))}
                </select>
                <div className="mt-2 flex justify-end gap-2">
                  <Button variant="ghost" onClick={() => setShowAdd(false)}>
                    Cancel
                  </Button>
                  <Button onClick={() => void addFriend()} disabled={!pickId} data-testid="add-friend-confirm">
                    Add
                  </Button>
                </div>
              </>
            )}
          </div>
        ) : null}
      </Panel>
    </div>
  );
}
