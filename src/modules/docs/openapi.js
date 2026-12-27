const ORDER_UUID_EXAMPLE = '11111111-1111-4111-8111-111111111111';
const RESTAURANT_UUID_EXAMPLE = '22222222-2222-4222-8222-222222222222';
const CUSTOMER_UUID_EXAMPLE = '33333333-3333-4333-8333-333333333333';
const RIDER_UUID_EXAMPLE = '44444444-4444-4444-8444-444444444444';
const OFFER_UUID_EXAMPLE = '55555555-5555-4555-8555-555555555555';
const FAKE_JWT_EXAMPLE = '<jwt-token>';
const SAMPLE_TIMESTAMP = '2026-12-26T07:30:00.000Z';
const SAMPLE_UPDATED_AT = '2026-12-26T07:35:00.000Z';
const SAMPLE_ARRIVES_AT = '2026-12-26T07:48:00.000Z';
const SAMPLE_WEBHOOK_SIGNATURE =
  't=1766734200,v1=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function errorResponse(description, examples) {
  return {
    description,
    content: {
      'application/json': {
        schema: { $ref: '#/components/schemas/ErrorResponse' },
        ...(examples ? { examples } : {}),
      },
    },
  };
}

function errorExample(code, message, details = null) {
  return {
    value: {
      error: {
        code,
        message,
        details,
      },
    },
  };
}

const commonValidationError = errorResponse(
  'Request validation failed or malformed JSON body',
  {
    validationError: errorExample('VALIDATION_ERROR', 'Request validation failed', [
      { path: 'body_field', message: 'Invalid value', code: 'custom' },
    ]),
    invalidJson: errorExample('INVALID_JSON', 'Malformed JSON request body', null),
  },
);

const commonUnauthorizedError = errorResponse(
  'Missing, malformed, invalid, or expired Bearer JWT',
  {
    unauthorized: errorExample(
      'UNAUTHORIZED',
      'Missing or invalid Authorization header',
      null,
    ),
    invalidToken: errorExample('INVALID_TOKEN', 'Invalid authentication token', null),
    tokenExpired: errorExample('TOKEN_EXPIRED', 'Authentication token has expired', null),
  },
);

const commonForbiddenError = errorResponse(
  'Authenticated user lacks permission for this action or resource',
  {
    forbidden: errorExample('FORBIDDEN', 'Insufficient permissions', null),
  },
);

const rateLimitHeaders = {
  'X-RateLimit-Limit': {
    description: 'Maximum requests allowed in the fixed 60-second window for this route.',
    schema: { type: 'integer', example: 100 },
  },
  'X-RateLimit-Remaining': {
    description: 'Requests remaining in the current 60-second window (clamped at 0).',
    schema: { type: 'integer', example: 99 },
  },
  'X-RateLimit-Reset': {
    description: 'Seconds until the current 60-second window resets (minimum 1).',
    schema: { type: 'integer', example: 60 },
  },
};

function withRateLimitHeaders(response, headers = rateLimitHeaders) {
  return {
    ...response,
    headers: {
      ...(response.headers || {}),
      ...headers,
    },
  };
}

const commonRateLimitedError = withRateLimitHeaders(
  errorResponse('Rate limit exceeded for the current 60-second fixed window', {
    rateLimited: errorExample(
      'RATE_LIMITED',
      'Too many requests. Please try again later.',
      { retryAfterSeconds: 42 },
    ),
  }),
  {
    ...rateLimitHeaders,
    'Retry-After': {
      description: 'Seconds to wait before retrying (matches X-RateLimit-Reset and error.details.retryAfterSeconds).',
      schema: { type: 'integer', example: 42 },
    },
  },
);

export const openapiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description: [
      'Order dispatch, live rider tracking, payments, and grounded AI support backend for Tomato Live.',
      '',
      '### Conventions',
      '- **Errors**: All non-2xx responses use `{ "error": { "code", "message", "details" } }`.',
      '- **Auth**: Most endpoints require `Authorization: Bearer <token>` (HS256 JWT). `GET /api/orders/{id}/track` also accepts `?access_token=<token>` when headers cannot be set (such as browser `EventSource`).',
      '- **Idempotency**: `POST /api/orders` requires an `Idempotency-Key` header (1–255 chars).',
      '- **Payments Webhook**: `POST /api/payments/webhook` verifies `X-Signature` over the raw request body without JWT auth.',
      '- **Eval Hook**: `POST /api/eval/actors` is documented here but is **only mounted when `ENABLE_EVAL_HOOKS=true`** (returns `404 NOT_FOUND` otherwise).',
    ].join('\n'),
  },
  servers: [
    {
      url: '/',
      description: 'Current host (works on localhost and Render)',
    },
  ],
  tags: [
    { name: 'System', description: 'Liveness and readiness probes' },
    { name: 'Auth', description: 'Registration and JWT login' },
    { name: 'Orders', description: 'Order creation, retrieval, and state machine transitions' },
    { name: 'Tracking', description: 'Realtime Server-Sent Events (SSE) tracking and ETA' },
    { name: 'Payments', description: 'Signed payment provider webhooks' },
    { name: 'Riders', description: 'Rider location ingestion and dispatch offer lifecycle' },
    { name: 'Support', description: 'Grounded AI order support and ops delay classification' },
    { name: 'Eval', description: 'Automated evaluation hooks (only active when ENABLE_EVAL_HOOKS=true)' },
  ],
  paths: {
    '/ping': {
      get: {
        tags: ['System'],
        operationId: 'getPing',
        summary: 'Liveness probe',
        description:
          'Returns HTTP 200 immediately without touching Postgres or Redis. Safe for uptime checks.',
        security: [],
        responses: {
          200: {
            description: 'Service process is alive',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/PingResponse' },
                example: { status: 'ok' },
              },
            },
          },
        },
      },
    },
    '/health': {
      get: {
        tags: ['System'],
        operationId: 'getHealth',
        summary: 'Readiness probe',
        description:
          'Checks Postgres (`SELECT 1`) and Redis (`PING`) on demand with no background polling.',
        security: [],
        responses: {
          200: {
            description: 'Postgres and Redis are reachable',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/HealthResponse' },
                example: {
                  status: 'ok',
                  checks: {
                    postgres: { status: 'up', latencyMs: 12 },
                    redis: { status: 'up', latencyMs: 5 },
                  },
                },
              },
            },
          },
          503: errorResponse('One or more dependencies are unavailable', {
            unavailable: errorExample(
              'SERVICE_UNAVAILABLE',
              'One or more dependencies are unavailable',
              {
                postgres: { status: 'up', latencyMs: 12 },
                redis: { status: 'down', error: 'unreachable' },
              },
            ),
          }),
        },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        operationId: 'registerUser',
        summary: 'Register a new user',
        description: [
          'Public registration supports roles `customer` (default), `restaurant`, and `rider`.',
          '`admin` cannot be created through this endpoint.',
          'When `role` is `restaurant`, `name`, `lat`, and `lng` are required.',
          'Rate limited (before body validation) to 60 requests / 60s fixed window per client IP by default (`RATE_LIMIT_REGISTER_PER_MIN`). Returns `X-RateLimit-*` headers when `RATE_LIMIT_ENABLED=true` and Redis is reachable.',
        ].join('\n\n'),
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/RegisterRequest' },
              examples: {
                customer: {
                  summary: 'Customer registration',
                  value: {
                    email: 'customer@example.com',
                    password: 'example-password-123',
                    name: 'Asha Rao',
                    role: 'customer',
                  },
                },
                restaurant: {
                  summary: 'Restaurant registration',
                  value: {
                    email: 'kitchen@example.com',
                    password: 'example-password-123',
                    name: 'Udupi Kitchen',
                    role: 'restaurant',
                    lat: 12.9716,
                    lng: 77.5946,
                  },
                },
                rider: {
                  summary: 'Rider registration',
                  value: {
                    email: 'rider@example.com',
                    password: 'example-password-123',
                    name: 'Ravi Kumar',
                    role: 'rider',
                  },
                },
              },
            },
          },
        },
        responses: {
          201: withRateLimitHeaders({
            description: 'Account created and access token issued',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AuthResponse' },
                example: {
                  token: FAKE_JWT_EXAMPLE,
                  user: {
                    id: CUSTOMER_UUID_EXAMPLE,
                    email: 'customer@example.com',
                    name: 'Asha Rao',
                    role: 'customer',
                  },
                },
              },
            },
          }),
          400: withRateLimitHeaders(commonValidationError),
          409: withRateLimitHeaders(
            errorResponse('Email address is already registered', {
              emailTaken: errorExample(
                'EMAIL_TAKEN',
                'An account with this email already exists',
                null,
              ),
            }),
          ),
          429: commonRateLimitedError,
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        operationId: 'loginUser',
        summary: 'Authenticate and obtain a Bearer JWT',
        description: [
          'Verifies credentials and returns an HS256 JWT containing `sub`, `role`, `email`, plus `rider_id` or `restaurant_id` when applicable.',
          'Rate limited (before body validation) to 100 requests / 60s fixed window per client IP by default (`RATE_LIMIT_LOGIN_PER_MIN`). Returns `X-RateLimit-*` headers when `RATE_LIMIT_ENABLED=true` and Redis is reachable.',
        ].join('\n\n'),
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/LoginRequest' },
              example: {
                email: 'customer@example.com',
                password: 'example-password-123',
              },
            },
          },
        },
        responses: {
          200: withRateLimitHeaders({
            description: 'Authenticated successfully',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AuthResponse' },
                example: {
                  token: FAKE_JWT_EXAMPLE,
                  user: {
                    id: RIDER_UUID_EXAMPLE,
                    email: 'rider@example.com',
                    name: 'Ravi Kumar',
                    role: 'rider',
                    rider_id: RIDER_UUID_EXAMPLE,
                  },
                },
              },
            },
          }),
          400: withRateLimitHeaders(commonValidationError),
          401: withRateLimitHeaders(
            errorResponse('Invalid email or password', {
              invalidCredentials: errorExample(
                'INVALID_CREDENTIALS',
                'Invalid email or password',
                null,
              ),
            }),
          ),
          429: commonRateLimitedError,
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        operationId: 'createOrder',
        summary: 'Create an order (idempotent)',
        description: [
          '**Required role:** `customer`.',
          '',
          'Requires an `Idempotency-Key` header (1–255 trimmed characters; duplicate header values are rejected).',
          'Replaying the same key with the same canonical JSON body returns the saved `201` order response.',
          'Reusing the same key with a different body returns `409 IDEMPOTENCY_KEY_REUSED`.',
          'Order `total` is always computed server-side from item prices and quantities in integer paise.',
        ].join('\n'),
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            description: 'Unique client-supplied idempotency key (1–255 characters after trimming).',
            schema: { type: 'string', minLength: 1, maxLength: 255 },
            example: 'order-req-550e8400-e29b-41d4-a716-446655440000',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/CreateOrderRequest' },
              example: {
                restaurant_id: RESTAURANT_UUID_EXAMPLE,
                items: [
                  { name: 'Masala Dosa', quantity: 2, price: 125.5 },
                  { name: 'Filter Coffee', quantity: 1, price: 49.99 },
                ],
                delivery_location: { lat: 12.975, lng: 77.599 },
              },
            },
          },
        },
        responses: {
          201: {
            description: 'Order created (or idempotent replay of saved 201 response)',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Order' },
              },
            },
          },
          400: errorResponse(
            'Missing/invalid Idempotency-Key header, validation error, malformed JSON, or total overflow',
            {
              missingKey: errorExample(
                'MISSING_IDEMPOTENCY_KEY',
                'Idempotency-Key header is required and must be 1-255 characters',
                null,
              ),
              invalidKey: errorExample(
                'INVALID_IDEMPOTENCY_KEY',
                'Idempotency-Key header is required and must be 1-255 characters',
                null,
              ),
              validationError: errorExample('VALIDATION_ERROR', 'Request validation failed', [
                { path: 'items.0.price', message: 'Price must have at most 2 decimal places', code: 'custom' },
              ]),
              invalidJson: errorExample('INVALID_JSON', 'Malformed JSON request body', null),
              totalOverflow: errorExample(
                'ORDER_TOTAL_OVERFLOW',
                'Order total exceeds maximum allowed amount',
                null,
              ),
            },
          ),
          401: commonUnauthorizedError,
          403: commonForbiddenError,
          404: errorResponse('Restaurant not found (transaction rolls back and frees the idempotency key)', {
            restaurantNotFound: errorExample('RESTAURANT_NOT_FOUND', 'Restaurant not found', null),
          }),
          409: errorResponse('Idempotency key reused with a different body or concurrent conflict', {
            keyReused: errorExample(
              'IDEMPOTENCY_KEY_REUSED',
              'Idempotency key was already used with a different request body',
              null,
            ),
            inProgress: errorExample(
              'IDEMPOTENCY_IN_PROGRESS',
              'Request with this idempotency key is still in progress',
              null,
            ),
            conflict: errorExample(
              'IDEMPOTENCY_CONFLICT',
              'Idempotency key conflict; please retry',
              null,
            ),
          }),
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        operationId: 'getOrderById',
        summary: 'Get an order by ID',
        description:
          '**Allowed callers:** owning `customer`, owning `restaurant`, assigned `rider`, or `admin`.',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            description: 'Order UUID',
            schema: { type: 'string', format: 'uuid' },
            example: ORDER_UUID_EXAMPLE,
          },
        ],
        responses: {
          200: {
            description: 'Order details',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Order' },
              },
            },
          },
          400: errorResponse('Invalid order UUID', {
            validationError: errorExample('VALIDATION_ERROR', 'Request validation failed', [
              { path: 'id', message: 'Invalid order ID', code: 'invalid_format' },
            ]),
          }),
          401: commonUnauthorizedError,
          403: commonForbiddenError,
          404: errorResponse('Order not found', {
            notFound: errorExample('ORDER_NOT_FOUND', 'Order not found', null),
          }),
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        operationId: 'transitionOrderStatus',
        summary: 'Transition an order status',
        description: [
          'Enforces the order state machine under a row lock (`SELECT ... FOR UPDATE`).',
          '',
          '| From | To | Allowed roles (must also have order access) | Extra rules |',
          '| --- | --- | --- | --- |',
          '| `PLACED` | `ACCEPTED` | `restaurant`, `admin` | Requires `payment_status = SUCCEEDED` (else `409 PAYMENT_REQUIRED`) |',
          '| `PLACED` | `CANCELLED` | `customer`, `restaurant`, `admin` | Sets `REFUNDED` if paid |',
          '| `ACCEPTED` | `READY` | `restaurant`, `admin` | Enqueues async dispatch job post-commit |',
          '| `ACCEPTED` | `CANCELLED` | `restaurant`, `admin` | Sets `REFUNDED` if paid |',
          '| `READY` | `PICKED_UP` | `rider`, `admin` | Requires assigned `rider_id` (else `409 ILLEGAL_TRANSITION`) |',
          '| `READY` | `CANCELLED` | `admin` | Expires pending offers, releases rider load, refunds if paid |',
          '| `PICKED_UP` | `DELIVERED` | `rider`, `admin` | Releases rider load |',
          '',
          'Terminal states (`DELIVERED`, `CANCELLED`) allow no further transitions.',
        ].join('\n'),
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            description: 'Order UUID',
            schema: { type: 'string', format: 'uuid' },
            example: ORDER_UUID_EXAMPLE,
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/UpdateOrderStatusRequest' },
              examples: {
                accept: { value: { status: 'ACCEPTED' } },
                ready: { value: { status: 'READY' } },
                cancelWithReason: {
                  value: { status: 'CANCELLED', reason: 'Item out of stock' },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: 'Updated order',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Order' },
              },
            },
          },
          400: commonValidationError,
          401: commonUnauthorizedError,
          403: commonForbiddenError,
          404: errorResponse('Order not found', {
            notFound: errorExample('ORDER_NOT_FOUND', 'Order not found', null),
          }),
          409: errorResponse('Illegal state transition or payment required', {
            illegalTransition: errorExample(
              'ILLEGAL_TRANSITION',
              'Cannot transition order from PLACED to READY',
              null,
            ),
            paymentRequired: errorExample(
              'PAYMENT_REQUIRED',
              'Order cannot be accepted before payment succeeds',
              null,
            ),
          }),
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        operationId: 'trackOrder',
        summary: 'Stream live order tracking and ETA (SSE)',
        description: [
          '**Allowed callers:** owning `customer`, owning `restaurant`, assigned `rider`, or `admin` (same rules as `GET /api/orders/{id}`).',
          '',
          '**Authentication options (route-local):**',
          '- `Authorization: Bearer <token>` header (preferred; takes precedence if present), OR',
          '- `?access_token=<token>` query parameter (supported **only** on this route for clients like browser `EventSource` that cannot set custom headers).',
          '',
          '**Response headers:** `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`.',
          'A comment heartbeat (`: heartbeat\\n\\n`) is sent every 15 seconds without querying Postgres.',
          'Auth, validation, and access errors are returned as standard JSON before SSE headers are flushed.',
          '',
          '**SSE Events:**',
          '| Event | Payload | When emitted |',
          '| --- | --- | --- |',
          '| `snapshot` | `{ id, status, total, payment_status, rider_id, updated_at, rider_location, eta }` | Immediately upon subscribing (for already-terminal orders, `rider_location` and `eta` are `null`, followed immediately by `end`) |',
          '| `status` | `{ id, status, total, payment_status, rider_id, updated_at }` | On any order status, payment status, or rider assignment change |',
          '| `location` | `{ rider_id, lat, lng, recorded_at, stale }` | On each rider location ping, on rider assignment (if known), on reconnect refresh, and when location becomes stale after 60s |',
          '| `eta` | `{ seconds, arrives_at, stage, stale }` or `null` | After status/location changes; `null` when order reaches `DELIVERED` or `CANCELLED` |',
          '| `end` | `{ id, status }` | When order is `DELIVERED` or `CANCELLED`, immediately before closing the stream |',
          '',
          '**Example SSE stream:**',
          '```text',
          'event: snapshot',
          `data: {"id":"${ORDER_UUID_EXAMPLE}","status":"READY","total":300.99,"payment_status":"SUCCEEDED","rider_id":"${RIDER_UUID_EXAMPLE}","updated_at":"${SAMPLE_UPDATED_AT}","rider_location":{"rider_id":"${RIDER_UUID_EXAMPLE}","lat":12.9721,"lng":77.5952,"recorded_at":"${SAMPLE_UPDATED_AT}","stale":false},"eta":{"seconds":780,"arrives_at":"${SAMPLE_ARRIVES_AT}","stage":"to_restaurant","stale":false}}`,
          '',
          'event: location',
          `data: {"rider_id":"${RIDER_UUID_EXAMPLE}","lat":12.9735,"lng":77.597,"recorded_at":"2026-12-26T07:35:05.000Z","stale":false}`,
          '',
          'event: eta',
          `data: {"seconds":620,"arrives_at":"2026-12-26T07:45:25.000Z","stage":"to_restaurant","stale":false}`,
          '',
          'event: status',
          `data: {"id":"${ORDER_UUID_EXAMPLE}","status":"PICKED_UP","total":300.99,"payment_status":"SUCCEEDED","rider_id":"${RIDER_UUID_EXAMPLE}","updated_at":"2026-12-26T07:36:00.000Z"}`,
          '',
          'event: eta',
          `data: {"seconds":300,"arrives_at":"2026-12-26T07:41:00.000Z","stage":"to_customer","stale":false}`,
          '',
          ': heartbeat',
          '',
          'event: status',
          `data: {"id":"${ORDER_UUID_EXAMPLE}","status":"DELIVERED","total":300.99,"payment_status":"SUCCEEDED","rider_id":"${RIDER_UUID_EXAMPLE}","updated_at":"2026-12-26T07:41:00.000Z"}`,
          '',
          'event: eta',
          'data: null',
          '',
          'event: end',
          `data: {"id":"${ORDER_UUID_EXAMPLE}","status":"DELIVERED"}`,
          '```',
        ].join('\n'),
        security: [{ bearerAuth: [] }, { queryAccessToken: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            description: 'Order UUID',
            schema: { type: 'string', format: 'uuid' },
            example: ORDER_UUID_EXAMPLE,
          },
          {
            name: 'access_token',
            in: 'query',
            required: false,
            description:
              'Optional route-local JWT alternative to `Authorization: Bearer <token>` for EventSource clients. Ignored when the `Authorization` header is present.',
            schema: { type: 'string' },
            example: FAKE_JWT_EXAMPLE,
          },
        ],
        responses: {
          200: {
            description:
              'Server-Sent Events stream emitting `snapshot`, `status`, `location`, `eta`, `end`, and `: heartbeat` comments every 15s.',
            headers: {
              'Cache-Control': {
                schema: { type: 'string', example: 'no-cache, no-transform' },
              },
              'X-Accel-Buffering': {
                schema: { type: 'string', example: 'no' },
              },
            },
            content: {
              'text/event-stream': {
                schema: {
                  type: 'string',
                  description:
                    'SSE stream frames (`event: <name>\\ndata: <json>\\n\\n`). See schemas `TrackingSnapshotEvent`, `TrackingStatusEvent`, `TrackingLocationEvent`, `TrackingEtaEvent`, and `TrackingEndEvent`.',
                },
                examples: {
                  snapshot: {
                    summary: 'snapshot event payload',
                    value: `event: snapshot\ndata: ${JSON.stringify({
                      id: ORDER_UUID_EXAMPLE,
                      status: 'READY',
                      total: 300.99,
                      payment_status: 'SUCCEEDED',
                      rider_id: RIDER_UUID_EXAMPLE,
                      updated_at: SAMPLE_UPDATED_AT,
                      rider_location: {
                        rider_id: RIDER_UUID_EXAMPLE,
                        lat: 12.9721,
                        lng: 77.5952,
                        recorded_at: SAMPLE_UPDATED_AT,
                        stale: false,
                      },
                      eta: {
                        seconds: 780,
                        arrives_at: SAMPLE_ARRIVES_AT,
                        stage: 'to_restaurant',
                        stale: false,
                      },
                    })}\n\n`,
                  },
                  status: {
                    summary: 'status event payload',
                    value: `event: status\ndata: ${JSON.stringify({
                      id: ORDER_UUID_EXAMPLE,
                      status: 'PICKED_UP',
                      total: 300.99,
                      payment_status: 'SUCCEEDED',
                      rider_id: RIDER_UUID_EXAMPLE,
                      updated_at: SAMPLE_UPDATED_AT,
                    })}\n\n`,
                  },
                  location: {
                    summary: 'location event payload',
                    value: `event: location\ndata: ${JSON.stringify({
                      rider_id: RIDER_UUID_EXAMPLE,
                      lat: 12.9735,
                      lng: 77.597,
                      recorded_at: SAMPLE_UPDATED_AT,
                      stale: false,
                    })}\n\n`,
                  },
                  eta: {
                    summary: 'eta event payload (or null when terminal)',
                    value: `event: eta\ndata: ${JSON.stringify({
                      seconds: 300,
                      arrives_at: SAMPLE_ARRIVES_AT,
                      stage: 'to_customer',
                      stale: false,
                    })}\n\n`,
                  },
                  end: {
                    summary: 'end event payload',
                    value: `event: end\ndata: ${JSON.stringify({
                      id: ORDER_UUID_EXAMPLE,
                      status: 'DELIVERED',
                    })}\n\n`,
                  },
                },
              },
            },
          },
          400: errorResponse('Invalid order UUID', {
            validationError: errorExample('VALIDATION_ERROR', 'Request validation failed', [
              { path: 'id', message: 'Invalid order ID', code: 'invalid_format' },
            ]),
          }),
          401: commonUnauthorizedError,
          403: commonForbiddenError,
          404: errorResponse('Order not found', {
            notFound: errorExample('ORDER_NOT_FOUND', 'Order not found', null),
          }),
          503: errorResponse('Tracking pub/sub unavailable or server shutting down', {
            trackingUnavailable: errorExample(
              'TRACKING_UNAVAILABLE',
              'Realtime tracking is temporarily unavailable',
              null,
            ),
            shuttingDown: errorExample(
              'SERVER_SHUTTING_DOWN',
              'Server is shutting down',
              null,
            ),
          }),
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        operationId: 'receivePaymentWebhook',
        summary: 'Receive signed payment webhook',
        description: [
          'Mounted **before** `express.json()` so HMAC verification runs against the exact raw request bytes.',
          'Does **not** use JWT auth.',
          '',
          '**`X-Signature` format:**',
          '`t=<unix seconds>,v1=<hex HMAC-SHA256(webhook_secret, "<t>.<raw body>")>`',
          '',
          'Timestamp `t` must be within **±300 seconds** of server time.',
          'Signature comparison uses `crypto.timingSafeEqual`.',
          'Duplicate `id` values are rejected with `409 DUPLICATE_EVENT`.',
          'Amount mismatch returns `400 AMOUNT_MISMATCH` and rolls back so the event ID is not consumed.',
          'If the order is already `CANCELLED` while `payment_status` is `PENDING`, `payment_status` becomes `REFUNDED`. Order `status` is never changed by this webhook.',
          '',
          '**Sample raw body:**',
          `\`{"id":"evt_payment_001","type":"payment.succeeded","data":{"order_id":"${ORDER_UUID_EXAMPLE}","amount":300.99}}\``,
        ].join('\n'),
        security: [{ webhookSignature: [] }],
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            description:
              'Webhook signature header: `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` (±300s replay window).',
            schema: { type: 'string' },
            example: SAMPLE_WEBHOOK_SIGNATURE,
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/PaymentWebhookRequest' },
              example: {
                id: 'evt_payment_001',
                type: 'payment.succeeded',
                data: {
                  order_id: ORDER_UUID_EXAMPLE,
                  amount: 300.99,
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: 'Webhook verified and processed',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/PaymentWebhookResponse' },
                example: {
                  received: true,
                  order_id: ORDER_UUID_EXAMPLE,
                  payment_status: 'SUCCEEDED',
                },
              },
            },
          },
          400: errorResponse('Malformed JSON, invalid schema, or payment amount mismatch', {
            invalidJson: errorExample('INVALID_JSON', 'Malformed JSON request body', null),
            validationError: errorExample('VALIDATION_ERROR', 'Request validation failed', [
              { path: 'type', message: 'Unsupported webhook event type; expected payment.succeeded', code: 'invalid_value' },
            ]),
            amountMismatch: errorExample(
              'AMOUNT_MISMATCH',
              'Payment amount does not match order total',
              null,
            ),
          }),
          401: errorResponse('Missing, malformed, expired, or invalid HMAC signature', {
            invalidSignature: errorExample(
              'INVALID_SIGNATURE',
              'Invalid webhook signature',
              null,
            ),
          }),
          404: errorResponse('Order referenced by webhook not found', {
            orderNotFound: errorExample('ORDER_NOT_FOUND', 'Order not found', null),
          }),
          409: errorResponse('Webhook event ID was already processed', {
            duplicateEvent: errorExample(
              'DUPLICATE_EVENT',
              'Webhook event was already processed',
              null,
            ),
          }),
          503: errorResponse('Server webhook secret environment variable is not configured', {
            notConfigured: errorExample(
              'WEBHOOK_SECRET_NOT_CONFIGURED',
              'Payment webhook secret is not configured',
              null,
            ),
          }),
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        operationId: 'updateRiderLocation',
        summary: 'Report rider live location',
        description: [
          '**Required role:** `rider` matching `:id` (`req.user.rider_id === id`). Admins and other riders are rejected with `403`.',
          '',
          'Redis-only atomic `MULTI/EXEC` write: updates `riders:geo` (`GEOPOS`), refreshes `rider:seen:{id}` with a 60s TTL, and publishes `{ lat, lng, recorded_at }` to `rider:{id}:location`. No Postgres access.',
        ].join('\n'),
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            description: 'Rider UUID',
            schema: { type: 'string', format: 'uuid' },
            example: RIDER_UUID_EXAMPLE,
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/UpdateRiderLocationRequest' },
              example: { lat: 12.9716, lng: 77.5946 },
            },
          },
        },
        responses: {
          200: {
            description: 'Location stored and published',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/UpdateRiderLocationResponse' },
                example: {
                  rider_id: RIDER_UUID_EXAMPLE,
                  lat: 12.9716,
                  lng: 77.5946,
                  ttl_seconds: 60,
                },
              },
            },
          },
          400: commonValidationError,
          401: commonUnauthorizedError,
          403: commonForbiddenError,
          503: errorResponse('Redis location store is unavailable or timed out', {
            unavailable: errorExample(
              'LOCATION_STORE_UNAVAILABLE',
              'Location store is temporarily unavailable',
              null,
            ),
          }),
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        operationId: 'getRiderOffers',
        summary: 'List active pending offers for a rider',
        description:
          '**Required role:** `rider` matching `:id`, or `admin`. Returns unexpired `PENDING` offers (`expires_at > NOW()`) ordered oldest first.',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            description: 'Rider UUID',
            schema: { type: 'string', format: 'uuid' },
            example: RIDER_UUID_EXAMPLE,
          },
        ],
        responses: {
          200: {
            description: 'Pending unexpired offers',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/RiderOffersResponse' },
                example: {
                  offers: [
                    {
                      offer_id: OFFER_UUID_EXAMPLE,
                      order_id: ORDER_UUID_EXAMPLE,
                    },
                  ],
                },
              },
            },
          },
          400: errorResponse('Invalid rider UUID', {
            validationError: errorExample('VALIDATION_ERROR', 'Request validation failed', [
              { path: 'id', message: 'Invalid rider ID', code: 'invalid_format' },
            ]),
          }),
          401: commonUnauthorizedError,
          403: commonForbiddenError,
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        operationId: 'acceptOffer',
        summary: 'Accept a dispatch offer',
        description: [
          '**Required role:** `rider` matching `:id` (`req.user.rider_id === id`). Admins and other riders are rejected with `403`.',
          '',
          'Locks `orders → offers → riders`, checks expiry against database `clock_timestamp()`, keeps `orders.status = READY`, increments `riders.active_load`, and publishes an order change event post-commit.',
          'Replaying an accept for an offer already `ACCEPTED` by this rider returns the same `200` response idempotently.',
        ].join('\n'),
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            description: 'Rider UUID',
            schema: { type: 'string', format: 'uuid' },
            example: RIDER_UUID_EXAMPLE,
          },
          {
            name: 'offerId',
            in: 'path',
            required: true,
            description: 'Offer UUID',
            schema: { type: 'string', format: 'uuid' },
            example: OFFER_UUID_EXAMPLE,
          },
        ],
        responses: {
          200: {
            description: 'Offer accepted (or idempotent replay of an already-accepted offer)',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AcceptOfferResponse' },
                example: {
                  offer_id: OFFER_UUID_EXAMPLE,
                  order: {
                    id: ORDER_UUID_EXAMPLE,
                    status: 'READY',
                    total: 300.99,
                  },
                },
              },
            },
          },
          400: errorResponse('Invalid rider or offer UUID', {
            validationError: errorExample('VALIDATION_ERROR', 'Request validation failed', [
              { path: 'offerId', message: 'Invalid offer ID', code: 'invalid_format' },
            ]),
          }),
          401: commonUnauthorizedError,
          403: commonForbiddenError,
          404: errorResponse('Offer not found (also returned for offers belonging to another rider) or rider not found', {
            offerNotFound: errorExample('OFFER_NOT_FOUND', 'Offer not found', null),
            riderNotFound: errorExample('RIDER_NOT_FOUND', 'Rider not found', null),
          }),
          409: errorResponse('Offer expired, unavailable, order unavailable, or rider at carrying capacity', {
            offerExpired: errorExample('OFFER_EXPIRED', 'Offer has expired', null),
            offerUnavailable: errorExample(
              'OFFER_UNAVAILABLE',
              'Offer is no longer available',
              null,
            ),
            orderUnavailable: errorExample(
              'ORDER_UNAVAILABLE',
              'Order is no longer available for acceptance',
              null,
            ),
            atCapacity: errorExample(
              'RIDER_AT_CAPACITY',
              'Rider is already at carrying capacity',
              null,
            ),
          }),
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        operationId: 'askSupport',
        summary: 'Ask grounded AI order support',
        description: [
          '**Required role:** `customer` or `admin`.',
          '',
          '- For `customer`, `order_id` is optional (defaults to their most recent active order, or most recent order overall).',
          '- For `admin`, `order_id` is required (else `400 ORDER_ID_REQUIRED`).',
          '- Ownership/access rules match `GET /api/orders/{id}` and are checked **before** invoking Gemini.',
          '- Uses Gemini tool-calling (`getOrderStatus`, `getOrderTimeline`, `getRiderEta`, `getDelayReason`) with a 6s timeout and output guard, falling back to fact-grounded templates (`source: "template"`) when unavailable or rejected.',
          '- Rate limited (after `authenticate` and `requireRole`, before body validation) to 60 requests / 60s fixed window per authenticated user ID by default (`RATE_LIMIT_SUPPORT_PER_MIN`). `X-RateLimit-*` headers are returned after auth/role checks pass when `RATE_LIMIT_ENABLED=true` and Redis is reachable.',
        ].join('\n'),
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/SupportAskRequest' },
              example: {
                order_id: ORDER_UUID_EXAMPLE,
                question: 'Where is my order and why is it late?',
              },
            },
          },
        },
        responses: {
          200: withRateLimitHeaders({
            description: 'Grounded answer with supporting order facts and delay classification',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/SupportAskResponse' },
              },
            },
          }),
          400: withRateLimitHeaders(
            errorResponse('Validation error, malformed JSON, or missing order_id for admin', {
              orderIdRequired: errorExample(
                'ORDER_ID_REQUIRED',
                'order_id is required when an admin queries support',
                null,
              ),
              validationError: errorExample('VALIDATION_ERROR', 'Request validation failed', [
                { path: 'question', message: 'question must be 1-500 characters', code: 'too_small' },
              ]),
              invalidJson: errorExample('INVALID_JSON', 'Malformed JSON request body', null),
            }),
          ),
          401: commonUnauthorizedError,
          403: commonForbiddenError,
          404: withRateLimitHeaders(
            errorResponse('Order not found (or customer has no orders when order_id is omitted)', {
              notFound: errorExample('ORDER_NOT_FOUND', 'Order not found', null),
            }),
          ),
          429: commonRateLimitedError,
        },
      },
    },
    '/api/support/delays': {
      get: {
        tags: ['Support'],
        operationId: 'listDelayedOrders',
        summary: 'List delayed orders for ops',
        description: [
          '**Required role:** `admin` only.',
          '',
          'Inspects non-terminal orders from the last 24 hours, batch-reads rider locations from Redis, classifies delay reasons, sorts by `minutes_in_stage DESC` then oldest `created_at`, and returns up to 100 entries.',
          'When Redis is unavailable, `RIDER_LOCATION_UNAVAILABLE` is suppressed so outages do not falsely blame rider tracking.',
        ].join('\n'),
        security: [{ bearerAuth: [] }],
        responses: {
          200: {
            description: 'Delayed orders sorted by longest time in stage',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/SupportDelaysResponse' },
                example: {
                  delays: [
                    {
                      order_id: ORDER_UUID_EXAMPLE,
                      status: 'READY',
                      reason_code: 'NO_RIDER_AVAILABLE',
                      minutes_in_stage: 8,
                    },
                  ],
                },
              },
            },
          },
          401: commonUnauthorizedError,
          403: commonForbiddenError,
        },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Eval'],
        operationId: 'createEvalActors',
        summary: 'Create evaluation actors (conditional)',
        description: [
          '**Only mounted when `ENABLE_EVAL_HOOKS=true`.** Returns `404 NOT_FOUND` when disabled.',
          'No authentication required when enabled.',
          '',
          'Creates riders, restaurants, and customers in a single Postgres transaction near the provided coordinate and populates rider positions in Redis GEO after commit.',
          'Note: `near.lat` is bounded by Redis GEO Web Mercator limits (`±85.05112878`).',
        ].join('\n'),
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/CreateEvalActorsRequest' },
              example: {
                riders: 2,
                restaurants: 1,
                customers: 1,
                near: { lat: 12.9716, lng: 77.5946 },
                rider_capacity: 2,
              },
            },
          },
        },
        responses: {
          201: {
            description: 'Created actors and signed JWT tokens',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CreateEvalActorsResponse' },
                example: {
                  riders: [
                    {
                      id: RIDER_UUID_EXAMPLE,
                      token: FAKE_JWT_EXAMPLE,
                      capacity: 2,
                    },
                  ],
                  restaurants: [
                    {
                      id: RESTAURANT_UUID_EXAMPLE,
                      token: FAKE_JWT_EXAMPLE,
                    },
                  ],
                  customers: [
                    {
                      id: CUSTOMER_UUID_EXAMPLE,
                      token: FAKE_JWT_EXAMPLE,
                    },
                  ],
                },
              },
            },
          },
          400: commonValidationError,
          404: errorResponse('Returned when ENABLE_EVAL_HOOKS is false (route not mounted)', {
            notFound: errorExample('NOT_FOUND', 'Route POST /api/eval/actors not found', null),
          }),
        },
      },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description:
          'HS256 JWT issued by `/api/auth/login`, `/api/auth/register`, or `/api/eval/actors`. Claims: `sub`, `role` (`customer`, `restaurant`, `rider`, `admin`), `email`, plus `rider_id` / `restaurant_id` when applicable.',
      },
      queryAccessToken: {
        type: 'apiKey',
        in: 'query',
        name: 'access_token',
        description:
          'Route-local JWT query parameter supported only on `GET /api/orders/{id}/track` when an `Authorization` header cannot be sent.',
      },
      webhookSignature: {
        type: 'apiKey',
        in: 'header',
        name: 'X-Signature',
        description:
          'Format: `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Verified with constant-time compare and ±300s timestamp window.',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message', 'details'],
            properties: {
              code: { type: 'string', example: 'VALIDATION_ERROR' },
              message: { type: 'string', example: 'Request validation failed' },
              details: {
                description:
                  'Additional context (array of validation issues, dependency checks on /health 503, or null).',
                example: null,
              },
            },
          },
        },
      },
      PingResponse: {
        type: 'object',
        required: ['status'],
        properties: {
          status: { type: 'string', enum: ['ok'] },
        },
      },
      DependencyCheck: {
        type: 'object',
        required: ['status'],
        properties: {
          status: { type: 'string', enum: ['up', 'down'] },
          latencyMs: { type: 'integer', example: 12 },
          error: { type: 'string', example: 'unreachable' },
        },
      },
      HealthResponse: {
        type: 'object',
        required: ['status', 'checks'],
        properties: {
          status: { type: 'string', enum: ['ok'] },
          checks: {
            type: 'object',
            required: ['postgres', 'redis'],
            properties: {
              postgres: { $ref: '#/components/schemas/DependencyCheck' },
              redis: { $ref: '#/components/schemas/DependencyCheck' },
            },
          },
        },
      },
      Coordinates: {
        type: 'object',
        required: ['lat', 'lng'],
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90, example: 12.9716 },
          lng: { type: 'number', minimum: -180, maximum: 180, example: 77.5946 },
        },
      },
      RedisGeoCoordinates: {
        type: 'object',
        required: ['lat', 'lng'],
        properties: {
          lat: {
            type: 'number',
            minimum: -85.05112878,
            maximum: 85.05112878,
            example: 12.9716,
            description: 'Bounded by Redis GEO Web Mercator latitude limits (±85.05112878).',
          },
          lng: { type: 'number', minimum: -180, maximum: 180, example: 77.5946 },
        },
      },
      RegisterRequest: {
        type: 'object',
        required: ['email', 'password'],
        properties: {
          email: { type: 'string', format: 'email', example: 'customer@example.com' },
          password: { type: 'string', minLength: 8, maxLength: 128, example: 'example-password-123' },
          name: {
            type: 'string',
            minLength: 1,
            maxLength: 120,
            description: 'Optional for customer/rider; required when role is restaurant.',
            example: 'Asha Rao',
          },
          role: {
            type: 'string',
            enum: ['customer', 'restaurant', 'rider'],
            default: 'customer',
            description: 'Public registration rejects `admin`.',
          },
          lat: {
            type: 'number',
            minimum: -90,
            maximum: 90,
            description: 'Required when role is restaurant.',
            example: 12.9716,
          },
          lng: {
            type: 'number',
            minimum: -180,
            maximum: 180,
            description: 'Required when role is restaurant.',
            example: 77.5946,
          },
        },
      },
      LoginRequest: {
        type: 'object',
        required: ['email', 'password'],
        properties: {
          email: { type: 'string', format: 'email', example: 'customer@example.com' },
          password: { type: 'string', minLength: 1, example: 'example-password-123' },
        },
      },
      User: {
        type: 'object',
        required: ['id', 'email', 'name', 'role'],
        properties: {
          id: { type: 'string', format: 'uuid', example: CUSTOMER_UUID_EXAMPLE },
          email: { type: 'string', format: 'email', example: 'customer@example.com' },
          name: { type: 'string', nullable: true, example: 'Asha Rao' },
          role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
          rider_id: { type: 'string', format: 'uuid', description: 'Present when role is rider.' },
          restaurant_id: {
            type: 'string',
            format: 'uuid',
            description: 'Present when role is restaurant.',
          },
        },
      },
      AuthResponse: {
        type: 'object',
        required: ['token', 'user'],
        properties: {
          token: { type: 'string', example: FAKE_JWT_EXAMPLE },
          user: { $ref: '#/components/schemas/User' },
        },
      },
      OrderItem: {
        type: 'object',
        required: ['name', 'quantity', 'price'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 200, example: 'Masala Dosa' },
          quantity: { type: 'integer', minimum: 1, maximum: 50, example: 2 },
          price: {
            type: 'number',
            minimum: 0,
            maximum: 9999999999.99,
            description: 'Unit price with at most 2 decimal places.',
            example: 125.5,
          },
        },
      },
      CreateOrderRequest: {
        type: 'object',
        required: ['restaurant_id', 'items', 'delivery_location'],
        properties: {
          restaurant_id: { type: 'string', format: 'uuid', example: RESTAURANT_UUID_EXAMPLE },
          items: {
            type: 'array',
            minItems: 1,
            maxItems: 50,
            items: { $ref: '#/components/schemas/OrderItem' },
          },
          delivery_location: { $ref: '#/components/schemas/Coordinates' },
        },
      },
      OrderStatus: {
        type: 'string',
        enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
      },
      TargetOrderStatus: {
        type: 'string',
        enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
      },
      PaymentStatus: {
        type: 'string',
        enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'],
      },
      Order: {
        type: 'object',
        required: [
          'id',
          'status',
          'total',
          'payment_status',
          'customer_id',
          'restaurant_id',
          'rider_id',
          'items',
          'delivery_location',
          'created_at',
          'updated_at',
        ],
        properties: {
          id: { type: 'string', format: 'uuid', example: ORDER_UUID_EXAMPLE },
          status: { $ref: '#/components/schemas/OrderStatus' },
          total: { type: 'number', example: 300.99 },
          payment_status: { $ref: '#/components/schemas/PaymentStatus' },
          customer_id: { type: 'string', format: 'uuid', example: CUSTOMER_UUID_EXAMPLE },
          restaurant_id: { type: 'string', format: 'uuid', example: RESTAURANT_UUID_EXAMPLE },
          rider_id: { type: 'string', format: 'uuid', nullable: true, example: null },
          items: {
            type: 'array',
            items: { $ref: '#/components/schemas/OrderItem' },
          },
          delivery_location: { $ref: '#/components/schemas/Coordinates' },
          created_at: { type: 'string', format: 'date-time', example: SAMPLE_TIMESTAMP },
          updated_at: { type: 'string', format: 'date-time', example: SAMPLE_UPDATED_AT },
        },
      },
      UpdateOrderStatusRequest: {
        type: 'object',
        required: ['status'],
        properties: {
          status: { $ref: '#/components/schemas/TargetOrderStatus' },
          reason: { type: 'string', minLength: 1, maxLength: 500, example: 'Item out of stock' },
        },
      },
      RiderLocation: {
        type: 'object',
        required: ['rider_id', 'lat', 'lng', 'recorded_at', 'stale'],
        properties: {
          rider_id: { type: 'string', format: 'uuid', example: RIDER_UUID_EXAMPLE },
          lat: { type: 'number', example: 12.9721 },
          lng: { type: 'number', example: 77.5952 },
          recorded_at: {
            type: 'string',
            format: 'date-time',
            nullable: true,
            example: SAMPLE_UPDATED_AT,
          },
          stale: { type: 'boolean', example: false },
        },
      },
      Eta: {
        type: 'object',
        required: ['seconds', 'arrives_at', 'stage', 'stale'],
        properties: {
          seconds: { type: 'integer', minimum: 0, example: 780 },
          arrives_at: { type: 'string', format: 'date-time', example: SAMPLE_ARRIVES_AT },
          stage: {
            type: 'string',
            enum: ['finding_rider', 'to_restaurant', 'to_customer'],
          },
          stale: { type: 'boolean', example: false },
        },
      },
      TrackingStatusEvent: {
        type: 'object',
        required: ['id', 'status', 'total', 'payment_status', 'rider_id', 'updated_at'],
        properties: {
          id: { type: 'string', format: 'uuid', example: ORDER_UUID_EXAMPLE },
          status: { $ref: '#/components/schemas/OrderStatus' },
          total: { type: 'number', example: 300.99 },
          payment_status: { $ref: '#/components/schemas/PaymentStatus' },
          rider_id: { type: 'string', format: 'uuid', nullable: true, example: RIDER_UUID_EXAMPLE },
          updated_at: { type: 'string', format: 'date-time', example: SAMPLE_UPDATED_AT },
        },
      },
      TrackingSnapshotEvent: {
        allOf: [
          { $ref: '#/components/schemas/TrackingStatusEvent' },
          {
            type: 'object',
            required: ['rider_location', 'eta'],
            properties: {
              rider_location: {
                allOf: [{ $ref: '#/components/schemas/RiderLocation' }],
                nullable: true,
              },
              eta: {
                allOf: [{ $ref: '#/components/schemas/Eta' }],
                nullable: true,
              },
            },
          },
        ],
      },
      TrackingLocationEvent: {
        $ref: '#/components/schemas/RiderLocation',
      },
      TrackingEtaEvent: {
        allOf: [{ $ref: '#/components/schemas/Eta' }],
        nullable: true,
      },
      TrackingEndEvent: {
        type: 'object',
        required: ['id', 'status'],
        properties: {
          id: { type: 'string', format: 'uuid', example: ORDER_UUID_EXAMPLE },
          status: { type: 'string', enum: ['DELIVERED', 'CANCELLED'] },
        },
      },
      PaymentWebhookRequest: {
        type: 'object',
        required: ['id', 'type', 'data'],
        properties: {
          id: {
            type: 'string',
            minLength: 1,
            maxLength: 255,
            description: 'Unique webhook event identifier for idempotency/replay rejection.',
            example: 'evt_payment_001',
          },
          type: {
            type: 'string',
            enum: ['payment.succeeded'],
            example: 'payment.succeeded',
          },
          data: {
            type: 'object',
            required: ['order_id', 'amount'],
            properties: {
              order_id: { type: 'string', format: 'uuid', example: ORDER_UUID_EXAMPLE },
              amount: {
                type: 'number',
                minimum: 0,
                maximum: 9999999999.99,
                description: 'Amount with at most 2 decimal places; compared in integer paise.',
                example: 300.99,
              },
            },
          },
        },
      },
      PaymentWebhookResponse: {
        type: 'object',
        required: ['received', 'order_id', 'payment_status'],
        properties: {
          received: { type: 'boolean', example: true },
          order_id: { type: 'string', format: 'uuid', example: ORDER_UUID_EXAMPLE },
          payment_status: { $ref: '#/components/schemas/PaymentStatus' },
        },
      },
      UpdateRiderLocationRequest: {
        $ref: '#/components/schemas/RedisGeoCoordinates',
      },
      UpdateRiderLocationResponse: {
        type: 'object',
        required: ['rider_id', 'lat', 'lng', 'ttl_seconds'],
        properties: {
          rider_id: { type: 'string', format: 'uuid', example: RIDER_UUID_EXAMPLE },
          lat: { type: 'number', example: 12.9716 },
          lng: { type: 'number', example: 77.5946 },
          ttl_seconds: { type: 'integer', example: 60 },
        },
      },
      RiderOffer: {
        type: 'object',
        required: ['offer_id', 'order_id'],
        properties: {
          offer_id: { type: 'string', format: 'uuid', example: OFFER_UUID_EXAMPLE },
          order_id: { type: 'string', format: 'uuid', example: ORDER_UUID_EXAMPLE },
        },
      },
      RiderOffersResponse: {
        type: 'object',
        required: ['offers'],
        properties: {
          offers: {
            type: 'array',
            items: { $ref: '#/components/schemas/RiderOffer' },
          },
        },
      },
      AcceptOfferResponse: {
        type: 'object',
        required: ['offer_id', 'order'],
        properties: {
          offer_id: { type: 'string', format: 'uuid', example: OFFER_UUID_EXAMPLE },
          order: {
            type: 'object',
            required: ['id', 'status', 'total'],
            properties: {
              id: { type: 'string', format: 'uuid', example: ORDER_UUID_EXAMPLE },
              status: { $ref: '#/components/schemas/OrderStatus' },
              total: { type: 'number', example: 300.99 },
            },
          },
        },
      },
      DelayReasonCode: {
        type: 'string',
        enum: [
          'PAYMENT_PENDING',
          'RESTAURANT_NOT_ACCEPTED',
          'KITCHEN_DELAY',
          'NO_RIDER_AVAILABLE',
          'RIDER_LOCATION_UNAVAILABLE',
          'AWAITING_PICKUP',
          'SLOW_DELIVERY',
          'ON_TIME',
          'NOT_APPLICABLE',
        ],
      },
      DelayInfo: {
        type: 'object',
        required: ['delayed', 'reason_code', 'minutes_in_stage'],
        properties: {
          delayed: { type: 'boolean', example: true },
          reason_code: { $ref: '#/components/schemas/DelayReasonCode' },
          minutes_in_stage: { type: 'integer', nullable: true, example: 8 },
        },
      },
      SupportAskRequest: {
        type: 'object',
        required: ['question'],
        properties: {
          order_id: {
            type: 'string',
            format: 'uuid',
            description:
              'Optional for `customer` (defaults to latest active/recent order). Required for `admin`.',
            example: ORDER_UUID_EXAMPLE,
          },
          question: {
            type: 'string',
            minLength: 1,
            maxLength: 500,
            example: 'Where is my order and why is it late?',
          },
        },
      },
      SupportOrderStatusFact: {
        type: 'object',
        required: [
          'order_id',
          'status',
          'payment_status',
          'total',
          'restaurant_name',
          'rider_assigned',
          'created_at',
          'paid_at',
          'accepted_at',
          'ready_at',
          'picked_up_at',
          'delivered_at',
          'cancelled_at',
          'updated_at',
        ],
        properties: {
          order_id: { type: 'string', format: 'uuid', example: ORDER_UUID_EXAMPLE },
          status: { $ref: '#/components/schemas/OrderStatus' },
          payment_status: { $ref: '#/components/schemas/PaymentStatus' },
          total: { type: 'number', example: 300.99 },
          restaurant_name: { type: 'string', example: 'Udupi Kitchen' },
          rider_assigned: { type: 'boolean', example: false },
          created_at: { type: 'string', format: 'date-time', nullable: true, example: SAMPLE_TIMESTAMP },
          paid_at: { type: 'string', format: 'date-time', nullable: true, example: SAMPLE_TIMESTAMP },
          accepted_at: { type: 'string', format: 'date-time', nullable: true, example: SAMPLE_TIMESTAMP },
          ready_at: { type: 'string', format: 'date-time', nullable: true, example: SAMPLE_UPDATED_AT },
          picked_up_at: { type: 'string', format: 'date-time', nullable: true, example: null },
          delivered_at: { type: 'string', format: 'date-time', nullable: true, example: null },
          cancelled_at: { type: 'string', format: 'date-time', nullable: true, example: null },
          updated_at: { type: 'string', format: 'date-time', nullable: true, example: SAMPLE_UPDATED_AT },
        },
      },
      SupportTimelineEvent: {
        type: 'object',
        required: [
          'from_status',
          'to_status',
          'actor_role',
          'reason',
          'payment_status_changed_to',
          'created_at',
        ],
        properties: {
          from_status: {
            allOf: [{ $ref: '#/components/schemas/OrderStatus' }],
            nullable: true,
          },
          to_status: { $ref: '#/components/schemas/OrderStatus' },
          actor_role: {
            type: 'string',
            nullable: true,
            enum: ['customer', 'restaurant', 'rider', 'admin', 'system'],
          },
          reason: { type: 'string', nullable: true, example: null },
          payment_status_changed_to: { type: 'string', nullable: true, example: null },
          created_at: { type: 'string', format: 'date-time', nullable: true, example: SAMPLE_TIMESTAMP },
        },
      },
      SupportAskResponse: {
        type: 'object',
        required: ['order_id', 'answer', 'facts', 'delay', 'source'],
        properties: {
          order_id: { type: 'string', format: 'uuid', example: ORDER_UUID_EXAMPLE },
          answer: {
            type: 'string',
            example:
              'Your order from Udupi Kitchen is currently READY and waiting for a rider to be assigned. It is delayed because no rider has been assigned yet (8 minutes in this stage).',
          },
          facts: {
            type: 'object',
            required: [
              'status',
              'timeline',
              'eta',
              'rider_location_available',
              'redis_available',
              'delay',
            ],
            properties: {
              status: { $ref: '#/components/schemas/SupportOrderStatusFact' },
              timeline: {
                type: 'array',
                items: { $ref: '#/components/schemas/SupportTimelineEvent' },
              },
              eta: {
                allOf: [{ $ref: '#/components/schemas/Eta' }],
                nullable: true,
              },
              rider_location_available: {
                type: 'boolean',
                nullable: true,
                example: null,
                description: '`null` when no rider is assigned.',
              },
              redis_available: { type: 'boolean', example: true },
              delay: { $ref: '#/components/schemas/DelayInfo' },
            },
          },
          delay: { $ref: '#/components/schemas/DelayInfo' },
          source: { type: 'string', enum: ['gemini', 'template'], example: 'gemini' },
        },
      },
      SupportDelayEntry: {
        type: 'object',
        required: ['order_id', 'status', 'reason_code', 'minutes_in_stage'],
        properties: {
          order_id: { type: 'string', format: 'uuid', example: ORDER_UUID_EXAMPLE },
          status: { $ref: '#/components/schemas/OrderStatus' },
          reason_code: { $ref: '#/components/schemas/DelayReasonCode' },
          minutes_in_stage: { type: 'integer', nullable: true, example: 8 },
        },
      },
      SupportDelaysResponse: {
        type: 'object',
        required: ['delays'],
        properties: {
          delays: {
            type: 'array',
            items: { $ref: '#/components/schemas/SupportDelayEntry' },
          },
        },
      },
      CreateEvalActorsRequest: {
        type: 'object',
        required: ['near'],
        properties: {
          riders: { type: 'integer', minimum: 0, maximum: 500, default: 0, example: 2 },
          restaurants: { type: 'integer', minimum: 0, maximum: 100, default: 0, example: 1 },
          customers: { type: 'integer', minimum: 0, maximum: 500, default: 0, example: 1 },
          near: { $ref: '#/components/schemas/RedisGeoCoordinates' },
          rider_capacity: { type: 'integer', minimum: 1, maximum: 20, default: 2, example: 2 },
        },
      },
      CreateEvalActorsResponse: {
        type: 'object',
        required: ['riders', 'restaurants', 'customers'],
        properties: {
          riders: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'token', 'capacity'],
              properties: {
                id: { type: 'string', format: 'uuid', example: RIDER_UUID_EXAMPLE },
                token: { type: 'string', example: FAKE_JWT_EXAMPLE },
                capacity: { type: 'integer', example: 2 },
              },
            },
          },
          restaurants: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'token'],
              properties: {
                id: { type: 'string', format: 'uuid', example: RESTAURANT_UUID_EXAMPLE },
                token: { type: 'string', example: FAKE_JWT_EXAMPLE },
              },
            },
          },
          customers: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'token'],
              properties: {
                id: { type: 'string', format: 'uuid', example: CUSTOMER_UUID_EXAMPLE },
                token: { type: 'string', example: FAKE_JWT_EXAMPLE },
              },
            },
          },
        },
      },
    },
  },
};
