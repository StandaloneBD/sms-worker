/**
 * Where a Job's working data lives (ADR 0005, 0007), both in SQLite:
 *
 *  - `job_chunk_payloads` — one self-contained ChunkPayload per chunk (the
 *    job-level header plus that chunk's recipients), so running a round
 *    reads only its own chunk. Written with the Job in one transaction.
 *  - `chunk_round_results` — a round's dispatch results, written right after
 *    the send and deleted once the round is settled, so running the round
 *    again between the two never sends it twice.
 *
 * Both are deleted when the Job finishes, and cascade with the Job row.
 */

import { and, eq } from "drizzle-orm";
import type { Db, NewChunk } from "../db/queries";
import { chunkRoundResults, jobChunkPayloads } from "../db/schema";
import type { ChunkPayload, DispatchResultItem, JobPayloadHeader, JobRecipient } from "../shared/types";

/** Splits a Job's recipients into chunks of `chunkSize`, each carrying the
 *  job-level header (a few KB at most, cheap next to letting every chunk
 *  stand alone). */
export function encodeChunks(
  header: JobPayloadHeader,
  recipients: readonly JobRecipient[],
  chunkSize: number,
): NewChunk[] {
  const chunks: NewChunk[] = [];
  for (let start = 0, chunkIndex = 0; start < recipients.length; start += chunkSize, chunkIndex++) {
    const slice = recipients.slice(start, start + chunkSize);
    const payload: ChunkPayload = { ...header, chunkIndex, recipients: slice };
    chunks.push({ total: slice.length, payload: JSON.stringify(payload) });
  }
  return chunks;
}

/** One chunk's payload; null when it is gone (cleanup or retention). */
export async function readChunkPayload(db: Db, jobId: string, chunkIndex: number): Promise<ChunkPayload | null> {
  const row = await db
    .select({ body: jobChunkPayloads.body })
    .from(jobChunkPayloads)
    .where(and(eq(jobChunkPayloads.jobId, jobId), eq(jobChunkPayloads.chunkIndex, chunkIndex)))
    .get();
  return row ? (JSON.parse(row.body) as ChunkPayload) : null;
}

export async function readRoundResults(
  db: Db,
  jobId: string,
  chunkIndex: number,
  round: number,
): Promise<DispatchResultItem[] | null> {
  const row = await db
    .select({ body: chunkRoundResults.body })
    .from(chunkRoundResults)
    .where(
      and(
        eq(chunkRoundResults.jobId, jobId),
        eq(chunkRoundResults.chunkIndex, chunkIndex),
        eq(chunkRoundResults.round, round),
      ),
    )
    .get();
  return row ? (JSON.parse(row.body) as DispatchResultItem[]) : null;
}

export async function writeRoundResults(
  db: Db,
  jobId: string,
  chunkIndex: number,
  round: number,
  results: readonly DispatchResultItem[],
): Promise<void> {
  const body = JSON.stringify(results);
  await db
    .insert(chunkRoundResults)
    .values({ jobId, chunkIndex, round, body })
    .onConflictDoUpdate({
      target: [chunkRoundResults.jobId, chunkRoundResults.chunkIndex, chunkRoundResults.round],
      set: { body },
    });
}

export async function deleteRoundResults(db: Db, jobId: string, chunkIndex: number, round: number): Promise<void> {
  await db
    .delete(chunkRoundResults)
    .where(
      and(
        eq(chunkRoundResults.jobId, jobId),
        eq(chunkRoundResults.chunkIndex, chunkIndex),
        eq(chunkRoundResults.round, round),
      ),
    );
}

/** Deletes a finished Job's payloads and any leftover round results. */
export async function deleteJobPayloads(db: Db, jobId: string): Promise<void> {
  db.transaction((tx) => {
    tx.delete(jobChunkPayloads).where(eq(jobChunkPayloads.jobId, jobId)).run();
    tx.delete(chunkRoundResults).where(eq(chunkRoundResults.jobId, jobId)).run();
  });
}
