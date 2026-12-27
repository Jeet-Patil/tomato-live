import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const rawBaseUrl = process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:3000';
const BASE_URL = rawBaseUrl.replace(/\/+$/, '');

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, '..');

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head']);

// Routes mounted in src/app.js (excluding documentation endpoints /docs, /openapi.json, and root redirect GET /).
// Express :param segments are normalized to OpenAPI {param} syntax.
const EXPECTED_ROUTES = [
  'GET /ping',
  'GET /health',
  'POST /api/auth/register',
  'POST /api/auth/login',
  'POST /api/orders',
  'GET /api/orders/{id}',
  'POST /api/orders/{id}/status',
  'GET /api/orders/{id}/track',
  'POST /api/payments/webhook',
  'POST /api/riders/{id}/location',
  'GET /api/riders/{id}/offers',
  'POST /api/riders/{id}/offers/{offerId}/accept',
  'POST /api/support/ask',
  'GET /api/support/delays',
  'POST /api/eval/actors',
];

function joinPaths(prefix, suffix) {
  const cleanPrefix = prefix.replace(/\/+$/, '');
  const cleanSuffix = suffix.replace(/^\/+/, '');
  if (!cleanSuffix) return cleanPrefix || '/';
  return `${cleanPrefix}/${cleanSuffix}`;
}

function expressToOpenApiPath(path) {
  return path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

/**
 * Extracts mounted API routes directly from src/app.js and each *.routes.js file
 * so test-docs.js catches drift even without importing DB/Redis env config.
 */
function discoverRoutesFromSource() {
  const appSrc = readFileSync(join(repoRoot, 'src', 'app.js'), 'utf8');
  const discovered = new Set();

  // Map imported router identifier -> relative source path
  const routerImports = new Map();
  const importRe = /import\s+(\w+)\s+from\s+['"]([^'"]+)['"]/g;
  let match;
  while ((match = importRe.exec(appSrc)) !== null) {
    const [, ident, relPath] = match;
    if (relPath.endsWith('.routes.js') || relPath.endsWith('/health.js')) {
      routerImports.set(ident, relPath);
    }
  }

  // Direct app.<method>('/path', ...) excluding /openapi.json and GET / redirect
  const appRouteRe = /app\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g;
  while ((match = appRouteRe.exec(appSrc)) !== null) {
    const [, method, routePath] = match;
    if (routePath === '/openapi.json') continue;
    if (method.toLowerCase() === 'get' && routePath === '/') continue;
    discovered.add(`${method.toUpperCase()} ${expressToOpenApiPath(routePath)}`);
  }

  // Mounted routers: app.use('/prefix', routerIdent) excluding /docs
  const appUseRe = /app\.use\(\s*['"]([^'"]+)['"]\s*,\s*(\w+)\s*\)/g;
  while ((match = appUseRe.exec(appSrc)) !== null) {
    const [, prefix, routerIdent] = match;
    if (prefix === '/docs') continue;
    const relPath = routerImports.get(routerIdent);
    if (!relPath) continue;

    const routerFile = join(repoRoot, 'src', relPath);
    const routerSrc = readFileSync(routerFile, 'utf8');
    const routerMethodRe = /router\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g;
    let rm;
    while ((rm = routerMethodRe.exec(routerSrc)) !== null) {
      const [, method, subPath] = rm;
      const fullPath = expressToOpenApiPath(joinPaths(prefix, subPath));
      discovered.add(`${method.toUpperCase()} ${fullPath}`);
    }
  }

  return discovered;
}

function resolveJsonPointer(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) {
    return undefined;
  }
  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));

  let current = root;
  for (const part of parts) {
    if (current === null || typeof current !== 'object' || !(part in current)) {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

function collectRefs(node, found = []) {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectRefs(item, found);
    }
  } else if (node && typeof node === 'object') {
    if (typeof node.$ref === 'string') {
      found.push(node.$ref);
    }
    for (const value of Object.values(node)) {
      collectRefs(value, found);
    }
  }
  return found;
}

function validateOpenApiSpec(spec) {
  const errors = [];

  if (!spec || typeof spec !== 'object') {
    return ['Spec is not a JSON object'];
  }
  if (typeof spec.openapi !== 'string' || !spec.openapi.startsWith('3.')) {
    errors.push(`Expected OpenAPI 3.x version, got ${JSON.stringify(spec.openapi)}`);
  }
  if (!spec.info || typeof spec.info.title !== 'string' || !spec.info.title.trim()) {
    errors.push('info.title is required');
  }
  if (!spec.info || typeof spec.info.version !== 'string' || !spec.info.version.trim()) {
    errors.push('info.version is required');
  }
  if (!Array.isArray(spec.servers) || spec.servers.length === 0) {
    errors.push('servers must be a non-empty array');
  } else {
    const hasRelative = spec.servers.some((s) => typeof s?.url === 'string' && s.url.startsWith('/'));
    if (!hasRelative) {
      errors.push('servers must include a relative URL (starting with "/")');
    }
  }
  if (!spec.paths || typeof spec.paths !== 'object' || Object.keys(spec.paths).length === 0) {
    errors.push('paths must be a non-empty object');
    return errors;
  }

  const securitySchemes = spec.components?.securitySchemes ?? {};
  const operationIds = new Set();

  for (const [pathKey, pathItem] of Object.entries(spec.paths)) {
    if (!pathKey.startsWith('/')) {
      errors.push(`Path "${pathKey}" must start with "/"`);
    }
    if (!pathItem || typeof pathItem !== 'object') {
      errors.push(`Path item for "${pathKey}" must be an object`);
      continue;
    }

    const templateParams = [...pathKey.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
    const pathLevelParams = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];

    for (const [method, op] of Object.entries(pathItem)) {
      if (!HTTP_METHODS.has(method.toLowerCase())) continue;
      const opLabel = `${method.toUpperCase()} ${pathKey}`;

      if (!op || typeof op !== 'object') {
        errors.push(`${opLabel}: operation must be an object`);
        continue;
      }
      if (!op.summary || typeof op.summary !== 'string') {
        errors.push(`${opLabel}: missing summary`);
      }
      if (op.operationId) {
        if (operationIds.has(op.operationId)) {
          errors.push(`${opLabel}: duplicate operationId "${op.operationId}"`);
        }
        operationIds.add(op.operationId);
      }
      if (!op.responses || typeof op.responses !== 'object' || Object.keys(op.responses).length === 0) {
        errors.push(`${opLabel}: must define at least one response`);
      } else {
        for (const [statusCode, resp] of Object.entries(op.responses)) {
          if (!/^([1-5]\d\d|default)$/.test(statusCode)) {
            errors.push(`${opLabel}: invalid response status "${statusCode}"`);
          }
          if (!resp || typeof resp.description !== 'string' || !resp.description.trim()) {
            errors.push(`${opLabel} response ${statusCode}: missing description`);
          }
        }
      }

      const opParams = [...pathLevelParams, ...(Array.isArray(op.parameters) ? op.parameters : [])];
      const declaredPathParams = new Map();
      for (const param of opParams) {
        if (!param || typeof param !== 'object') continue;
        if (param.in === 'path') {
          declaredPathParams.set(param.name, param);
          if (param.required !== true) {
            errors.push(`${opLabel}: path parameter "${param.name}" must have required: true`);
          }
        }
      }
      for (const paramName of templateParams) {
        if (!declaredPathParams.has(paramName)) {
          errors.push(`${opLabel}: missing path parameter definition for "{${paramName}}"`);
        }
      }

      if (Array.isArray(op.security)) {
        for (const reqObj of op.security) {
          for (const schemeName of Object.keys(reqObj)) {
            if (!(schemeName in securitySchemes)) {
              errors.push(`${opLabel}: unknown security scheme "${schemeName}"`);
            }
          }
        }
      }
    }
  }

  for (const ref of collectRefs(spec)) {
    if (resolveJsonPointer(spec, ref) === undefined) {
      errors.push(`Unresolved $ref: "${ref}"`);
    }
  }

  return errors;
}

const results = [];

async function runCheck(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, passed: true, detail });
    console.log(`PASS: ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    results.push({ name, passed: false, detail: err.message });
    console.log(`FAIL: ${name} — ${err.message}`);
  }
}

async function main() {
  console.log(`Running OpenAPI docs tests against ${BASE_URL}`);

  let spec = null;

  await runCheck('GET /docs redirects/loads Swagger UI HTML without auth', async () => {
    const noFollow = await fetch(`${BASE_URL}/docs`, { redirect: 'manual' });
    if (noFollow.status !== 200 && noFollow.status !== 301 && noFollow.status !== 302) {
      throw new Error(`GET /docs expected 200/301/302, got ${noFollow.status}`);
    }

    const res = await fetch(`${BASE_URL}/docs`);
    if (res.status !== 200) {
      throw new Error(`GET /docs (following redirect) expected 200, got ${res.status}`);
    }
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('text/html')) {
      throw new Error(`expected text/html content-type, got ${contentType}`);
    }
    const html = await res.text();
    if (!html.includes('swagger-ui')) {
      throw new Error('Swagger UI HTML marker "swagger-ui" not found');
    }

    const initJsRes = await fetch(`${BASE_URL}/docs/swagger-ui-init.js`);
    if (initJsRes.status !== 200) {
      throw new Error(`GET /docs/swagger-ui-init.js expected 200, got ${initJsRes.status}`);
    }
    const cssRes = await fetch(`${BASE_URL}/docs/swagger-ui.css`);
    if (cssRes.status !== 200) {
      throw new Error(`GET /docs/swagger-ui.css expected 200, got ${cssRes.status}`);
    }

    return `/docs -> ${noFollow.status}, UI + init.js + css returned 200`;
  });

  await runCheck('GET /openapi.json returns valid OpenAPI 3 spec without auth', async () => {
    const res = await fetch(`${BASE_URL}/openapi.json`);
    if (res.status !== 200) {
      throw new Error(`expected 200, got ${res.status}`);
    }
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      throw new Error(`expected application/json, got ${contentType}`);
    }
    spec = await res.json();
    const errors = validateOpenApiSpec(spec);
    if (errors.length > 0) {
      throw new Error(`spec validation errors:\n  - ${errors.join('\n  - ')}`);
    }
    return `openapi=${spec.openapi}, paths=${Object.keys(spec.paths).length}, server=${spec.servers[0].url}`;
  });

  await runCheck('Every mounted route and method is in spec (and no extra routes)', async () => {
    if (!spec) throw new Error('skipped because /openapi.json failed');

    const specRoutes = new Set();
    for (const [pathKey, pathItem] of Object.entries(spec.paths)) {
      for (const method of Object.keys(pathItem)) {
        if (HTTP_METHODS.has(method.toLowerCase())) {
          specRoutes.add(`${method.toUpperCase()} ${pathKey}`);
        }
      }
    }

    const expectedSet = new Set(EXPECTED_ROUTES);
    const sourceSet = discoverRoutesFromSource();

    const expectedVsSourceMissing = [...sourceSet].filter((r) => !expectedSet.has(r));
    const expectedVsSourceExtra = [...expectedSet].filter((r) => !sourceSet.has(r));
    if (expectedVsSourceMissing.length > 0 || expectedVsSourceExtra.length > 0) {
      throw new Error(
        `EXPECTED_ROUTES drifted from src/app.js (missing=${JSON.stringify(expectedVsSourceMissing)}, extra=${JSON.stringify(expectedVsSourceExtra)})`,
      );
    }

    const missingInSpec = [...sourceSet].filter((r) => !specRoutes.has(r));
    const extraInSpec = [...specRoutes].filter((r) => !sourceSet.has(r));
    if (missingInSpec.length > 0 || extraInSpec.length > 0) {
      throw new Error(
        `spec route mismatch (missing=${JSON.stringify(missingInSpec)}, extra=${JSON.stringify(extraInSpec)})`,
      );
    }

    return `${specRoutes.size}/${sourceSet.size} routes matched exactly`;
  });

  await runCheck('Required contract details documented (Idempotency-Key, X-Signature, Bearer, ?access_token=, SSE events, eval flag)', async () => {
    if (!spec) throw new Error('skipped because /openapi.json failed');

    const ordersPost = spec.paths['/api/orders']?.post;
    const hasIdemHeader = (ordersPost?.parameters || []).some(
      (p) => p.in === 'header' && p.name === 'Idempotency-Key' && p.required === true,
    );
    if (!hasIdemHeader) throw new Error('POST /api/orders missing required Idempotency-Key header');

    const webhookPost = spec.paths['/api/payments/webhook']?.post;
    const hasSigHeader = (webhookPost?.parameters || []).some(
      (p) => p.in === 'header' && p.name === 'X-Signature' && p.required === true,
    );
    if (!hasSigHeader) throw new Error('POST /api/payments/webhook missing required X-Signature header');
    if (!webhookPost?.description?.includes('HMAC-SHA256')) {
      throw new Error('POST /api/payments/webhook missing X-Signature HMAC-SHA256 format docs');
    }

    if (spec.components?.securitySchemes?.bearerAuth?.scheme !== 'bearer') {
      throw new Error('components.securitySchemes.bearerAuth missing bearer scheme');
    }

    const trackGet = spec.paths['/api/orders/{id}/track']?.get;
    const hasAccessTokenQuery = (trackGet?.parameters || []).some(
      (p) => p.in === 'query' && p.name === 'access_token',
    );
    if (!hasAccessTokenQuery) throw new Error('GET /api/orders/{id}/track missing ?access_token= param');

    const sseExamples = trackGet?.responses?.['200']?.content?.['text/event-stream']?.examples || {};
    for (const evt of ['snapshot', 'status', 'location', 'eta', 'end']) {
      if (!(evt in sseExamples)) {
        throw new Error(`GET /api/orders/{id}/track missing SSE example for "${evt}"`);
      }
    }

    const evalPost = spec.paths['/api/eval/actors']?.post;
    if (!evalPost?.description?.includes('ENABLE_EVAL_HOOKS=true')) {
      throw new Error('POST /api/eval/actors missing ENABLE_EVAL_HOOKS=true note');
    }

    return 'all contract headers, auth schemes, SSE events, and eval flag documented';
  });

  await runCheck('Spec contains no known real secret literals', async () => {
    if (!spec) throw new Error('skipped because /openapi.json failed');
    const serialized = JSON.stringify(spec);
    if (serialized.includes('whsec_aiopen_r2_test')) {
      throw new Error('spec must not contain real webhook secret literal');
    }
    return 'no secret literals found';
  });

  const passedCount = results.filter((r) => r.passed).length;
  console.log(`\nSummary: ${passedCount}/${results.length} passed`);
  if (passedCount !== results.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Unexpected test runner error:', err);
  process.exit(1);
});
