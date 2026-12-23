import { ZodError } from 'zod';
import { AppError, formatErrorResponse } from './errors.js';

export function notFoundHandler(req, _res, next) {
  next(AppError.notFound(`Route ${req.method} ${req.originalUrl} not found`));
}

export function errorHandler(err, _req, res, next) {
  if (res.headersSent) {
    return next(err);
  }

  if (err instanceof AppError) {
    return res
      .status(err.statusCode)
      .json(formatErrorResponse(err.code, err.message, err.details));
  }

  if (err instanceof ZodError) {
    const details = err.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
      code: issue.code,
    }));
    return res
      .status(400)
      .json(formatErrorResponse('VALIDATION_ERROR', 'Request validation failed', details));
  }

  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res
      .status(400)
      .json(formatErrorResponse('INVALID_JSON', 'Malformed JSON request body', null));
  }

  console.error('Unhandled error:', err);
  return res
    .status(500)
    .json(formatErrorResponse('INTERNAL_ERROR', 'Internal server error', null));
}
