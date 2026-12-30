import { useAuthStore } from '@/stores/auth';
import type { User, UserRole } from './types';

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
