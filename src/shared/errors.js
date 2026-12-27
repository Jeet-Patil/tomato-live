export class AppError extends Error {
  constructor(statusCode, code, message, details = null) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }

  static badRequest(message, code = 'BAD_REQUEST', details = null) {
    return new AppError(400, code, message, details);
  }

  static unauthorized(message = 'Authentication required', code = 'UNAUTHORIZED', details = null) {
    return new AppError(401, code, message, details);
  }

  static forbidden(message = 'Forbidden', code = 'FORBIDDEN', details = null) {
    return new AppError(403, code, message, details);
  }

  static notFound(message = 'Resource not found', code = 'NOT_FOUND', details = null) {
    return new AppError(404, code, message, details);
  }

  static conflict(message, code = 'CONFLICT', details = null) {
    return new AppError(409, code, message, details);
  }

  static tooManyRequests(message = 'Too many requests', code = 'RATE_LIMITED', details = null) {
    return new AppError(429, code, message, details);
  }

  static serviceUnavailable(message, code = 'SERVICE_UNAVAILABLE', details = null) {
    return new AppError(503, code, message, details);
  }

  static internal(message = 'Internal server error', code = 'INTERNAL_ERROR', details = null) {
    return new AppError(500, code, message, details);
  }
}

export function formatErrorResponse(code, message, details = null) {
  return {
    error: {
      code,
      message,
      details,
    },
  };
}
