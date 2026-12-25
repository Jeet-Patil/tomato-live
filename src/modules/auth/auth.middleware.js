import { AppError } from '../../shared/errors.js';
import { verifyAccessToken } from './auth.service.js';

export function authenticateToken(req, token, next) {
  try {
    const payload = verifyAccessToken(token);

    if (!payload || typeof payload !== 'object' || !payload.sub || !payload.role) {
      return next(AppError.unauthorized('Invalid authentication token', 'INVALID_TOKEN'));
    }

    req.user = {
      id: payload.sub,
      role: payload.role,
      email: payload.email,
      ...(payload.rider_id ? { rider_id: payload.rider_id } : {}),
      ...(payload.restaurant_id ? { restaurant_id: payload.restaurant_id } : {}),
    };

    return next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return next(AppError.unauthorized('Authentication token has expired', 'TOKEN_EXPIRED'));
    }
    return next(AppError.unauthorized('Invalid authentication token', 'INVALID_TOKEN'));
  }
}

export function authenticate(req, _res, next) {
  const header = req.headers.authorization;

  if (!header || !header.startsWith('Bearer ')) {
    return next(AppError.unauthorized('Missing or invalid Authorization header', 'UNAUTHORIZED'));
  }

  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    return next(AppError.unauthorized('Missing authentication token', 'UNAUTHORIZED'));
  }

  return authenticateToken(req, token, next);
}

export function requireRole(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(AppError.unauthorized('Authentication required', 'UNAUTHORIZED'));
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(AppError.forbidden('Insufficient permissions', 'FORBIDDEN'));
    }
    return next();
  };
}
