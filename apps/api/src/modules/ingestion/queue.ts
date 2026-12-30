import { PgBoss } from 'pg-boss';

export const DOCUMENT_INGEST_QUEUE = 'document-ingest';
export const CODE_SYNC_QUEUE = 'code-repo-sync';

export interface DocumentIngestQueue {
  enqueue(documentId: string): Promise<void>;
}

export interface CodeSyncQueue {
  enqueue(repositoryId: string): Promise<void>;
}

export interface CodeSyncJobData {
  repositoryId: string;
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

export function codeSyncQueueOptions() {
  return {
    retryLimit: 2,
    retryDelay: 30,
    expireInSeconds: 1800,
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
  await boss.createQueue(CODE_SYNC_QUEUE, codeSyncQueueOptions());
  return boss;
}

export class PgBossDocumentIngestQueue implements DocumentIngestQueue {
  constructor(private readonly boss: PgBoss) {}

  async enqueue(documentId: string): Promise<void> {
    await this.boss.send(DOCUMENT_INGEST_QUEUE, { documentId }, { singletonKey: documentId });
  }
}

export class PgBossCodeSyncQueue implements CodeSyncQueue {
  constructor(private readonly boss: PgBoss) {}

  async enqueue(repositoryId: string): Promise<void> {
    await this.boss.send(CODE_SYNC_QUEUE, { repositoryId }, { singletonKey: repositoryId });
  }
}
