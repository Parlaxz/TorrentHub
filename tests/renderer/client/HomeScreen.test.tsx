// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HomeScreen } from "../../../src/renderer/client/screens/HomeScreen";
import type { VikingBridge } from "../../../src/renderer/client/lib/bridge";
import type { JobSnapshot, StageMap } from "../../../src/renderer/client/types";

const STAGES: StageMap = {
  metadata: "complete",
  selection: "complete",
  preflight: "complete",
  download: "complete",
  packaging: "skipped",
  upload: "skipped",
  finalize: "skipped",
  cleanup: "skipped",
};

function makeJob(overrides: Partial<JobSnapshot>): JobSnapshot {
  return {
    id: "job-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    state: "complete",
    source: { kind: "magnet", value: "magnet:?xt=urn:btih:abcdef" },
    goal: "download",
    metadata: {
      name: "Torrent",
      files: [{ index: 0, path: "file.bin", sizeBytes: 10 }],
      totalSizeBytes: 10,
    },
    selection: [0],
    selectedBytes: 10,
    stages: STAGES,
    ...overrides,
  };
}

function download(id: string, overrides: Partial<JobSnapshot> = {}): JobSnapshot {
  return makeJob({ id, metadata: { name: id, files: [{ index: 0, path: "f.bin", sizeBytes: 10 }], totalSizeBytes: 10 }, ...overrides });
}

function order(id: string, overrides: Partial<JobSnapshot> = {}): JobSnapshot {
  return makeJob({
    id,
    goal: "order",
    source: { kind: "bundle", value: "1 download" },
    metadata: { name: `Order ${id}`, files: [{ index: 0, path: "f.bin", sizeBytes: 10 }], totalSizeBytes: 10 },
    bundleJobIds: ["dl-1"],
    waitingForDownloads: false,
    ...overrides,
  });
}

function bridgeMock(listJobs: Mock) {
  return {
    listJobs,
    directJobsSent: vi.fn().mockResolvedValue([]),
    dismissJob: vi.fn().mockResolvedValue(undefined),
    discardJob: vi.fn().mockResolvedValue(undefined),
    deleteJob: vi.fn().mockResolvedValue(undefined),
    friendsGet: vi.fn().mockResolvedValue([]),
    clientsList: vi.fn().mockResolvedValue([]),
    readText: vi.fn().mockResolvedValue(""),
    copyText: vi.fn().mockResolvedValue(true),
  } as unknown as VikingBridge & {
    dismissJob: Mock;
    discardJob: Mock;
    deleteJob: Mock;
  };
}

const connection = { state: "connected" as const, clientId: "client-1" };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("HomeScreen order lifecycle", () => {
  it("keeps an ordered download visible while its order has no finished link", async () => {
    const jobs = [
      download("dl-1", { orderedByJobId: "order-1" }),
      order("order-1", { state: "uploading" }),
    ];
    const bridge = bridgeMock(vi.fn().mockResolvedValue(jobs));

    render(
      <HomeScreen
        bridge={bridge}
        connection={connection}
        onSubmit={vi.fn()}
        busy={false}
        error={null}
      />,
    );

    expect(await screen.findByTestId("download-dl-1")).toBeTruthy();
    expect(screen.getByTestId("order-order-1")).toBeTruthy();
  });

  it("hides the ordered download once the order link is available", async () => {
    const jobs = [
      download("dl-1", { orderedByJobId: "order-1" }),
      download("dl-2"),
      order("order-1", {
        result: { url: "https://viking.example/order-1" },
      }),
    ];
    const bridge = bridgeMock(vi.fn().mockResolvedValue(jobs));

    render(
      <HomeScreen
        bridge={bridge}
        connection={connection}
        onSubmit={vi.fn()}
        busy={false}
        error={null}
      />,
    );

    expect(await screen.findByTestId("order-order-1")).toBeTruthy();
    expect(screen.queryByTestId("download-dl-1")).toBeNull();
    expect(screen.getByTestId("download-dl-2")).toBeTruthy();
  });

  it("deletes an incomplete order without deleting its or unrelated downloads", async () => {
    let jobs = [
      download("dl-1", { orderedByJobId: "order-1" }),
      download("dl-2"),
      order("order-1", { state: "packaging" }),
    ];
    const listJobs = vi.fn(async () => jobs);
    const bridge = bridgeMock(listJobs);
    bridge.dismissJob.mockImplementation(async (id: string) => {
      jobs = jobs.map((job) => {
        if (job.id === id) return { ...job, archived: true, state: "cancelled" };
        if (job.orderedByJobId === id) return { ...job, orderedByJobId: null };
        return job;
      });
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);

    render(
      <HomeScreen
        bridge={bridge}
        connection={connection}
        onSubmit={vi.fn()}
        busy={false}
        error={null}
      />,
    );

    expect(await screen.findByTestId("download-dl-1")).toBeTruthy();
    expect(screen.getByTestId("download-dl-2")).toBeTruthy();

    fireEvent.click(screen.getByTestId("dismiss-order-order-1"));

    await waitFor(() => expect(bridge.dismissJob).toHaveBeenCalledWith("order-1"));
    await waitFor(() => expect(screen.queryByTestId("order-order-1")).toBeNull());
    expect(screen.getByTestId("download-dl-1")).toBeTruthy();
    expect(screen.getByTestId("download-dl-2")).toBeTruthy();
    expect(bridge.discardJob).not.toHaveBeenCalled();
  });
});

describe("HomeScreen order link delete", () => {
  it("deletes a finished link with a default-on server cleanup toggle", async () => {
    const listJobs = vi.fn().mockResolvedValue([
      order("order-1", { result: { url: "https://viking.example/order-1" } }),
    ]);
    const bridge = bridgeMock(listJobs);

    render(
      <HomeScreen
        bridge={bridge}
        connection={connection}
        onSubmit={vi.fn()}
        busy={false}
        error={null}
      />,
    );

    fireEvent.click(await screen.findByTestId("delete-order-link-order-1"));
    await screen.findByRole("dialog", { name: "Delete download link" });
    const toggle = screen.getByTestId("delete-order-link-cleanup") as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    fireEvent.click(screen.getByTestId("confirm-delete-order-link"));
    await waitFor(() => expect(bridge.deleteJob).toHaveBeenCalledWith("order-1", true));

    fireEvent.click(await screen.findByTestId("delete-order-link-order-1"));
    fireEvent.click(screen.getByTestId("delete-order-link-cleanup"));
    fireEvent.click(screen.getByTestId("confirm-delete-order-link"));
    await waitFor(() => expect(bridge.deleteJob).toHaveBeenCalledWith("order-1", false));
  });
});

describe("HomeScreen friend link delete", () => {
  it("confirms with a default-on cleanup toggle and supports dismiss-only", async () => {
    const listJobs = vi.fn().mockResolvedValue([]);
    const bridge = bridgeMock(listJobs);
    const sentItem = {
      id: "dj_1",
      targetClientId: "friend-1",
      targetName: "Friend One",
      fromClientId: "client-1",
      sourcePreview: "magnet:?xt=urn:btih:abcdef",
      selection: null,
      state: "queued",
      progress: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const deleteSentDirectJob = vi.fn().mockResolvedValue(undefined);
    (bridge as unknown as Record<string, unknown>).directJobsSent = vi
      .fn()
      .mockResolvedValue([sentItem]);
    (bridge as unknown as Record<string, unknown>).deleteSentDirectJob = deleteSentDirectJob;

    render(
      <HomeScreen
        bridge={bridge}
        connection={connection}
        onSubmit={vi.fn()}
        busy={false}
        error={null}
      />,
    );

    fireEvent.click(await screen.findByTestId("delete-friend-download-dj_1"));
    const modal = await screen.findByRole("dialog", { name: "Delete sent link" });
    expect(modal.textContent).toContain("Friend One");
    const toggle = screen.getByTestId("delete-friend-cleanup") as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    fireEvent.click(screen.getByTestId("confirm-delete-friend"));
    await waitFor(() => expect(deleteSentDirectJob).toHaveBeenCalledWith("dj_1", true));

    fireEvent.click(await screen.findByTestId("delete-friend-download-dj_1"));
    fireEvent.click(await screen.findByTestId("delete-friend-cleanup"));
    fireEvent.click(screen.getByTestId("confirm-delete-friend"));
    await waitFor(() => expect(deleteSentDirectJob).toHaveBeenCalledWith("dj_1", false));
  });

  it("keeps a completed accepted send visible with a Completed badge until deleted", async () => {
    const listJobs = vi.fn().mockResolvedValue([]);
    const bridge = bridgeMock(listJobs);
    (bridge as unknown as Record<string, unknown>).directJobsSent = vi.fn().mockResolvedValue([
      {
        id: "dj_done",
        targetClientId: "friend-1",
        targetName: "Friend One",
        fromClientId: "client-1",
        sourcePreview: "magnet:?xt=urn:btih:abcdef",
        selection: null,
        state: "accepted",
        receivedAt: "2026-01-01T00:00:01.000Z",
        progress: {
          progressPct: 100,
          dlSpeedBps: 0,
          downloadedBytes: 100,
          totalBytes: 100,
          status: "completed",
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:02.000Z",
      },
    ]);

    render(
      <HomeScreen
        bridge={bridge}
        connection={connection}
        onSubmit={vi.fn()}
        busy={false}
        error={null}
      />,
    );

    const row = await screen.findByTestId("friend-download-dj_done");
    expect(row.textContent).toContain("Completed");
    expect(screen.getByTestId("friend-received-dj_done")).toBeTruthy();
    expect(screen.getByTestId("delete-friend-download-dj_done")).toBeTruthy();
  });
});

describe("HomeScreen server download delete", () => {
  it("confirms with a default-on cleanup toggle and supports dismiss-only", async () => {
    const jobs = [download("dl-del")];
    const listJobs = vi.fn(async () => jobs);
    const bridge = bridgeMock(listJobs);

    render(
      <HomeScreen
        bridge={bridge}
        connection={connection}
        onSubmit={vi.fn()}
        busy={false}
        error={null}
      />,
    );

    fireEvent.click(await screen.findByTestId("delete-download-dl-del"));
    const modal = await screen.findByRole("dialog", { name: "Delete download" });
    expect(modal.textContent).toContain("dl-del");
    const toggle = screen.getByTestId("delete-download-cleanup") as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    fireEvent.click(screen.getByTestId("confirm-delete-download"));
    await waitFor(() => expect(bridge.discardJob).toHaveBeenCalledWith("dl-del", true));

    fireEvent.click(await screen.findByTestId("delete-download-dl-del"));
    fireEvent.click(await screen.findByTestId("delete-download-cleanup"));
    fireEvent.click(screen.getByTestId("confirm-delete-download"));
    await waitFor(() => expect(bridge.discardJob).toHaveBeenCalledWith("dl-del", false));
  });
});
