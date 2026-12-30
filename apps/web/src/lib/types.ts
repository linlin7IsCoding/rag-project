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

export type MessageStatus = 'completed' | 'interrupted' | 'failed';

export interface ConversationSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status: MessageStatus;
  model: string | null;
  errorMessage: string | null;
  citations: Citation[];
  createdAt: string;
}

export interface ConversationDetail extends ConversationSummary {
  messages: ConversationMessage[];
}

export interface RetrievalResult {
  chunkId: string;
  documentId: string;
  documentName: string;
  page: number | null;
  headingPath: string | null;
  content: string;
  denseRank: number | null;
  sparseRank: number | null;
  rrfScore: number;
}
