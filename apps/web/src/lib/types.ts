export type UserRole = 'admin' | 'member';

export interface User {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  isActive: boolean;
  createdAt: string;
}

export interface KnowledgeBase {
  id: string;
  name: string;
  description: string | null;
  documentCount: number;
  readyDocumentCount: number;
  createdAt: string;
  updatedAt: string;
}

export type DocumentStatus = 'pending' | 'processing' | 'ready' | 'failed';

export interface DocumentItem {
  id: string;
  kbId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  status: DocumentStatus;
  errorMessage: string | null;
  chunkCount: number;
  pageCount: number | null;
  createdAt: string;
  updatedAt: string;
  processedAt: string | null;
}

export interface Citation {
  rank: number;
  chunkId?: string | null;
  documentId?: string | null;
  documentName: string;
  page: number | null;
  headingPath: string | null;
  snippet: string;
  score: number;
}
