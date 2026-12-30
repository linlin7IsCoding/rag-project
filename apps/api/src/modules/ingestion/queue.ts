import { PgBoss } from 'pg-boss';

export const DOCUMENT_INGEST_QUEUE = 'document-ingest';

export interface DocumentIngestQueue {
  enqueue(documentId: string): Promise<void>;
}

export interface JobsLogger {
  info: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
}

export function ingestQueueOptions() {
  return {
    retryLimit: 2,
    retryDelay: 30,
    expireInSeconds: 600,
  };
}

export async function startPgBoss(
  connectionString: string,
  logger?: JobsLogger,
): Promise<PgBoss> {
  const boss = new PgBoss({ connectionString });
  boss.on('error', (err: unknown) => logger?.error({ err }, 'pg-boss error'));
  await boss.start();
  await boss.createQueue(DOCUMENT_INGEST_QUEUE, ingestQueueOptions());
  return boss;
}

export class PgBossDocumentIngestQueue implements DocumentIngestQueue {
  constructor(private readonly boss: PgBoss) {}

  async enqueue(documentId: string): Promise<void> {
    await this.boss.send(DOCUMENT_INGEST_QUEUE, { documentId }, { singletonKey: documentId });
  }
}
