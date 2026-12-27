import type { VikingBridge } from "./bridge";
import { startBlocked, storageVerdict } from "./preflight";

const MAGNET_RE = /^magnet:\?xt=urn:btih:[a-z0-9]{32,}/i;
const URL_RE = /^https?:\/\/\S+$/i;

export function validateIntakeInput(raw: string): string | null {
  const v = raw.trim();
  if (!v) return "Paste a magnet link or a torrent URL.";
  if (MAGNET_RE.test(v)) return null;
  if (/^magnet:/i.test(v)) return "That magnet link is missing its info hash (xt=urn:btih:…).";
  if (URL_RE.test(v)) return null;
  return "Enter a magnet URI or an HTTP(S) URL pointing to a .torrent file.";
}

type QuickDownloadBridge = Pick<
  VikingBridge,
  "createIntake" | "getDraft" | "preflightSelection" | "startJob" | "getJob" | "cancelJob"
>;

/**
 * Quick add-to-download-list: fetch metadata for the link, then start the
 * whole-torrent download with goal 'download' — no selection screen.
 * The draft is cancelled if anything fails before Start.
 */
export async function quickAddToDownloads(
  bridge: QuickDownloadBridge,
  input: string,
  pollMs = 400,
): Promise<{ jobId: string }> {
  const invalid = validateIntakeInput(input);
  if (invalid) throw new Error(invalid);

  const { jobId } = await bridge.createIntake(input.trim());
  let started = false;
  try {
    let draft = await bridge.getDraft(jobId);
    while (draft.state === "reading_metadata") {
      await new Promise((resolve) => window.setTimeout(resolve, pollMs));
      draft = await bridge.getDraft(jobId);
    }
    if (draft.state === "failed") {
      throw new Error(draft.error?.message ?? "Could not read this torrent's metadata.");
    }
    if (!draft.metadata || draft.metadata.files.length === 0) {
      throw new Error("This torrent has no files to download.");
    }

    const selection = [...new Set(draft.metadata.files.map((f) => f.index))].sort((a, b) => a - b);
    const preflight = await bridge.preflightSelection(jobId, selection, "download");
    if (!preflight.ok) throw new Error(preflight.error);
    if (startBlocked(preflight.value)) {
      throw new Error(storageVerdict(preflight.value).text);
    }

    await bridge.startJob(jobId, { selection, goal: "download" });
    started = true;

    const job = await bridge.getJob(jobId).catch(() => null);
    if (job?.state === "awaiting_selection") {
      throw new Error("The server blocked this download for insufficient storage.");
    }
    return { jobId };
  } catch (error) {
    if (!started) await bridge.cancelJob(jobId).catch(() => {});
    throw error;
  }
}
