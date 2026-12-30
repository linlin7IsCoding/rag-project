export const ErrorCodes = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  INGEST_FAILED: 'INGEST_FAILED',
  UPSTREAM_ERROR: 'UPSTREAM_ERROR',
  TOO_MANY_REQUESTS: 'TOO_MANY_REQUESTS',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === '23505'
  );
}

export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly statusCode: number,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }

  static badRequest(message = '请求参数校验失败', details?: unknown): AppError {
    return new AppError(ErrorCodes.VALIDATION_ERROR, message, 400, details);
  }

  static unauthorized(message = '未认证或登录已过期'): AppError {
    return new AppError(ErrorCodes.UNAUTHORIZED, message, 401);
  }

  static forbidden(message = '没有权限执行此操作'): AppError {
    return new AppError(ErrorCodes.FORBIDDEN, message, 403);
  }

  static notFound(message = '资源不存在'): AppError {
    return new AppError(ErrorCodes.NOT_FOUND, message, 404);
  }

  static conflict(message = '资源冲突'): AppError {
    return new AppError(ErrorCodes.CONFLICT, message, 409);
  }

  static payloadTooLarge(message = '文件超过大小上限'): AppError {
    return new AppError(ErrorCodes.PAYLOAD_TOO_LARGE, message, 413);
  }

  static upstream(message = '上游服务暂时不可用，请稍后重试'): AppError {
    return new AppError(ErrorCodes.UPSTREAM_ERROR, message, 502);
  }
}
