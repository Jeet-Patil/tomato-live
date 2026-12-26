import { Router } from 'express';
import swaggerUi from 'swagger-ui-express';
import { openapiSpec } from './openapi.js';

const router = Router();

// Redirect /docs -> /docs/ so Swagger UI's relative asset URLs (./swagger-ui.css, etc.) resolve cleanly.
router.use((req, res, next) => {
  const pathname = req.originalUrl.split('?')[0];
  if (req.method === 'GET' && pathname === '/docs') {
    const queryIdx = req.originalUrl.indexOf('?');
    const query = queryIdx >= 0 ? req.originalUrl.slice(queryIdx) : '';
    return res.redirect(301, `/docs/${query}`);
  }
  return next();
});

router.use(
  swaggerUi.serve,
  swaggerUi.setup(openapiSpec, {
    customSiteTitle: 'Tomato Live API Docs',
    swaggerOptions: {
      persistAuthorization: true,
    },
  }),
);

export function serveOpenApiJson(_req, res) {
  res.status(200).json(openapiSpec);
}

export default router;
