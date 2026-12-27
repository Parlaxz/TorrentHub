import { z } from "zod";

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const idParamSchema = z.object({ id: z.string().regex(SAFE_ID_RE) });

const idempotencyKeySchema = z.string().regex(IDEMPOTENCY_KEY_RE).nullish();

export const intakeCreateSchema = z.strictObject({
  source: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("magnet"),
      value: z
        .string()
        .min(8)
        .max(4096)
        .refine((v) => /^magnet:\?/i.test(v), { message: "source.value must be a magnet URI" }),
    }),
    z.strictObject({
      kind: z.literal("url"),
      value: z
        .url()
        .max(2048)
        .refine((v) => /^https?:\/\//i.test(v), { message: "only http(s) URLs are accepted" }),
    }),
  ]),
  idempotencyKey: idempotencyKeySchema,
});

export const jobCreateSchema = z.strictObject({
  intakeId: z.string().regex(SAFE_ID_RE),
  selection: z.array(z.number().int().min(0).max(1_000_000)).min(1).max(10_000).nullish(),
  zipRequired: z.boolean().nullish(),
  goal: z.enum(['order', 'download']).optional(),
  idempotencyKey: idempotencyKeySchema,
  cleanup: z
    .strictObject({
      deleteTorrent: z.boolean(),
      deleteFiles: z.boolean(),
      deleteZip: z.boolean(),
    })
    .partial()
    .nullish(),
});

export const jobPreflightSchema = z.strictObject({
  intakeId: z.string().regex(SAFE_ID_RE),
  selection: z.array(z.number().int().min(0).max(1_000_000)).min(1).max(10_000),
  goal: z.enum(['order', 'download']).optional(),
});

const cleanupSchema = z
  .strictObject({
    deleteTorrent: z.boolean(),
    deleteFiles: z.boolean(),
    deleteZip: z.boolean(),
  })
  .partial()
  .nullish();

export const orderPreflightSchema = z.strictObject({
  jobIds: z.array(z.string().regex(SAFE_ID_RE)).min(1).max(50),
});

export const orderCreateSchema = z.strictObject({
  jobIds: z.array(z.string().regex(SAFE_ID_RE)).min(1).max(50),
  cleanup: cleanupSchema,
});

export const pairRequestSchema = z.strictObject({
  code: z
    .string()
    .transform((v) => v.replace(/[\s-]+/g, ""))
    .pipe(z.string().regex(/^[A-HJ-KM-NP-Z2-9]{6,10}$/i, { message: "invalid pairing code format" })),
  name: z.string().trim().min(1).max(64).optional(),
});

export const historyQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

/** Delete request for a download row: cleanup defaults true; false is dismiss-only. */
export const discardJobSchema = z.strictObject({
  cleanup: z.boolean().optional(),
});

/** Sender delete request: cleanup asks the receiver to remove its torrent/files. */
export const directJobDeleteSchema = z.strictObject({
  cleanup: z.boolean().optional(),
});

/** Receiver-reported download progress for one direct job. All fields optional; null clears. */
export const directJobReportSchema = z.strictObject({
  progressPct: z.number().min(0).max(100).nullable().optional(),
  dlSpeedBps: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  downloadedBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  totalBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  status: z.string().trim().min(1).max(32).nullable().optional(),
  seeds: z.number().int().min(0).max(1_000_000).nullable().optional(),
  peers: z.number().int().min(0).max(1_000_000).nullable().optional(),
  etaSeconds: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
});

export function formatIssues(error: z.ZodError): Array<{ path: string; message: string }> {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join("."),
    message: issue.message,
  }));
}
