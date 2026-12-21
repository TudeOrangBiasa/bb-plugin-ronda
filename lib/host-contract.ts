/**
 * The bb.host contract between Ronda's server entry and its host entry
 * (host.ts, running on the enrolled target machine's daemon).
 *
 * Both methods are read-only, hence `experimental_retryable: true`. Row,
 * consumer and threshold shapes are the panel contract's own schemas
 * (lib/contract.ts), so a remote snapshot is indistinguishable in shape
 * from a local one; the only remote-only fields are `samplingSource`
 * (which core produced the numbers), the swap-cursor counters, and the
 * rows-truncation pair on snapshot.
 */
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  consumerSchema,
  cpuSampleSchema,
  ioCountersSchema,
  pressureLevelSchema,
  processKindSchema,
  processSchema,
  samplingSourceSchema,
  tempSampleSchema,
  thresholdsSchema,
} from "./contract";

export { samplingSourceSchema };
export type { SamplingSource } from "./contract";

/**
 * Rows returned over host RPC are capped (see host.ts): consumers,
 * threads and byKind are always computed over the full process table,
 * only the returned rows array is trimmed to the largest by RSS.
 */
export const HOST_ROWS_CAP = 200;

const sampleInputSchema = z
  .object({
    sampleSeconds: z.number(),
    thresholds: thresholdsSchema,
    prevSwapInPages: z.number().optional(),
    prevSwapOutPages: z.number().optional(),
    prevElapsedMs: z.number().optional(),
    /**
     * Previous /proc/stat counters as one space-separated string (the
     * Go --prev-cpu form), elapsed window reuses prevElapsedMs. The
     * darwin host entry forwards it to the Go binary, which ignores it
     * (darwin percents come from `top`); it exists so a future Linux
     * host entry needs no contract change.
     */
    prevCpu: z.string().optional(),
    /** Server goCore setting, forwarded: false forces the TS path in-host. */
    useGoCore: z.boolean().optional(),
  })
  .strict();
export type HostSampleInput = z.infer<typeof sampleInputSchema>;

const sampleOutputSchema = z
  .object({
    atMs: z.number(),
    totalBytes: z.number(),
    freeBytes: z.number(),
    appBytes: z.number(),
    wiredBytes: z.number(),
    compressedBytes: z.number(),
    cachedFileBytes: z.number(),
    purgeableBytes: z.number(),
    headroomBytes: z.number(),
    usedBytes: z.number(),
    swapTotalBytes: z.number(),
    swapUsedBytes: z.number(),
    swapInRate: z.number(),
    swapOutRate: z.number(),
    compressionRatio: z.number(),
    kernelPressure: z.enum(["normal", "warn", "critical"]).nullable(),
    level: pressureLevelSchema,
    reason: z.string(),
    signals: z.array(z.object({ level: pressureLevelSchema, detail: z.string() }).strict()),
    usedFraction: z.number(),
    cadenceMs: z.number(),
    sampleSeconds: z.number(),
    needsProcessTable: z.boolean(),
    samplingSource: samplingSourceSchema,
    /** Raw swap counters + page size, so the server can advance its cursor. */
    swapInPages: z.number().nullable(),
    swapOutPages: z.number().nullable(),
    pageSize: z.number().nullable(),
    /** Additive CPU field (percents from `top`, loads, cores; counters null on darwin). */
    cpu: cpuSampleSchema.nullable().optional(),
    /** Additive temp field (hwmon Celsius on linux, pmset thermal on darwin). */
    temp: tempSampleSchema.nullable().optional(),
    /** Additive (Phase 5) IO counters; nulls on darwin hosts, which have no /proc source. */
    io: ioCountersSchema.nullable().optional(),
  })
  .strict();
export type HostSampleOutput = z.infer<typeof sampleOutputSchema>;

const snapshotInputSchema = z
  .object({
    titles: z.record(z.string(), z.string()),
    paths: z.array(z.object({ threadId: z.string(), path: z.string() }).strict()),
    minBytes: z.number().optional(),
    /** Server goCore setting, forwarded: false forces the TS path in-host. */
    useGoCore: z.boolean().optional(),
  })
  .strict();
export type HostSnapshotInput = z.infer<typeof snapshotInputSchema>;

const snapshotOutputSchema = z
  .object({
    rows: z.array(processSchema),
    consumers: z.array(consumerSchema),
    threads: z.array(consumerSchema),
    byKind: z.array(
      z.object({ kind: processKindSchema, bytes: z.number(), count: z.number() }).strict(),
    ),
    samplingSource: samplingSourceSchema,
    /** Full process-table size before the rows cap. */
    rowsTotal: z.number(),
    rowsTruncated: z.boolean(),
  })
  .strict();
export type HostSnapshotOutput = z.infer<typeof snapshotOutputSchema>;

export const hostContract = defineRpcContract({
  sample: {
    experimental_retryable: true,
    input: sampleInputSchema,
    output: sampleOutputSchema,
  },
  snapshot: {
    experimental_retryable: true,
    input: snapshotInputSchema,
    output: snapshotOutputSchema,
  },
});
