import { useAuthStore } from '@/stores/auth';
import type {
  ConversationDetail,
  ConversationSummary,
  DocumentItem,
  KnowledgeBase,
  KnowledgeBaseType,
  RetrievalResult,
  User,
  UserRole,
} from './types';

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface ApiFetchOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
  auth?: boolean;
}

export async function apiFetch<T>(path: string, options: ApiFetchOptions = {}): Promise<T> {
  const { body, auth = true, headers, ...rest } = options;
  const finalHeaders = new Headers(headers);
  const token = useAuthStore.getState().token;

  if (auth && token) {
    finalHeaders.set('Authorization', `Bearer ${token}`);
  }

  let requestBody: BodyInit | undefined;
  if (body instanceof FormData) {
    requestBody = body;
  } else if (body !== undefined) {
    finalHeaders.set('Content-Type', 'application/json');
    requestBody = JSON.stringify(body);
  }

  const res = await fetch(`/api${path}`, { ...rest, headers: finalHeaders, body: requestBody });

  if (res.status === 401 && auth) {
    useAuthStore.getState().logout();
    if (window.location.pathname !== '/login') {
      window.location.replace('/login');
    }
  }

  if (!res.ok) {
    let code = 'UNKNOWN_ERROR';
    let message = `请求失败（${res.status}）`;
    let details: unknown;
    try {
      const data = (await res.json()) as {
        error?: { code?: string; message?: string; details?: unknown };
      };
      if (data.error?.code) code = data.error.code;
      if (data.error?.message) message = data.error.message;
      details = data.error?.details;
    } catch {
      // non-JSON error body: keep defaults
    }
    throw new ApiError(code, message, res.status, details);
  }

  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export const authApi = {
  login: (email: string, password: string) =>
    apiFetch<{ accessToken: string; user: User }>('/auth/login', {
      method: 'POST',
      body: { email, password },
      auth: false,
    }),
  me: () => apiFetch<User>('/auth/me'),
};

export interface CreateUserInput {
  email: string;
  name: string;
  password: string;
  role: UserRole;
}

export interface UpdateUserInput {
  name?: string;
  role?: UserRole;
  isActive?: boolean;
  password?: string;
}

export const usersApi = {
  list: () => apiFetch<User[]>('/users'),
  create: (input: CreateUserInput) =>
    apiFetch<User>('/users', { method: 'POST', body: input }),
  update: (userId: string, input: UpdateUserInput) =>
    apiFetch<User>(`/users/${userId}`, { method: 'PATCH', body: input }),
};

export interface KnowledgeBaseInput {
  name: string;
  description?: string;
  type?: KnowledgeBaseType;
  code?: { repoUrl: string; ref?: string };
}

export const kbApi = {
  list: () => apiFetch<KnowledgeBase[]>('/knowledge-bases'),
  get: (kbId: string) => apiFetch<KnowledgeBase>(`/knowledge-bases/${kbId}`),
  create: (input: KnowledgeBaseInput) =>
    apiFetch<KnowledgeBase>('/knowledge-bases', { method: 'POST', body: input }),
  update: (kbId: string, input: Partial<{ name: string; description: string | null }>) =>
    apiFetch<KnowledgeBase>(`/knowledge-bases/${kbId}`, { method: 'PATCH', body: input }),
  remove: (kbId: string) => apiFetch<void>(`/knowledge-bases/${kbId}`, { method: 'DELETE' }),
  sync: (kbId: string) =>
    apiFetch<{ status: 'pending' }>(`/knowledge-bases/${kbId}/sync`, { method: 'POST' }),
};

export const documentsApi = {
  list: (kbId: string) => apiFetch<DocumentItem[]>(`/knowledge-bases/${kbId}/documents`),
  upload: (kbId: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return apiFetch<DocumentItem>(`/knowledge-bases/${kbId}/documents`, {
      method: 'POST',
      body: form,
    });
  },
  remove: (documentId: string) =>
    apiFetch<void>(`/documents/${documentId}`, { method: 'DELETE' }),
  reprocess: (documentId: string) =>
    apiFetch<DocumentItem>(`/documents/${documentId}/reprocess`, { method: 'POST' }),
  download: async (document: DocumentItem): Promise<void> => {
    const token = useAuthStore.getState().token;
    const res = await fetch(`/api/documents/${document.id}/file`, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    if (res.status === 401) {
      useAuthStore.getState().logout();
      window.location.replace('/login');
      throw new ApiError('UNAUTHORIZED', '登录已过期', 401);
    }
    if (!res.ok) {
      let message = `下载失败（${res.status}）`;
      try {
        const data = (await res.json()) as { error?: { message?: string } };
        if (data.error?.message) message = data.error.message;
      } catch {
        // ignore non-JSON body
      }
      throw new ApiError('DOWNLOAD_FAILED', message, res.status);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const link = window.document.createElement('a');
    link.href = url;
    link.download = document.filename;
    link.click();
    URL.revokeObjectURL(url);
  },
};

export interface RetrievalSearchInput {
  query: string;
  kbIds?: string[];
  topK?: number;
}

export const retrievalApi = {
  search: (input: RetrievalSearchInput) =>
    apiFetch<{ results: RetrievalResult[] }>('/retrieval/search', {
      method: 'POST',
      body: input,
    }),
};

export const conversationsApi = {
  list: () => apiFetch<ConversationSummary[]>('/conversations'),
  get: (conversationId: string) =>
    apiFetch<ConversationDetail>(`/conversations/${conversationId}`),
  rename: (conversationId: string, title: string) =>
    apiFetch<ConversationSummary>(`/conversations/${conversationId}`, {
      method: 'PATCH',
      body: { title },
    }),
  remove: (conversationId: string) =>
    apiFetch<void>(`/conversations/${conversationId}`, { method: 'DELETE' }),
};
