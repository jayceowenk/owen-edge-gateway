import type { Hono, Handler } from 'hono';

// Shared with Portkey's main app. Owen supplies the policy middleware and
// terminal handler at composition time so no generic proxy can bypass them.
export function mountChat(app: Hono, middleware: Handler, handler: Handler) {
  app.post('/v1/chat/completions', middleware, handler);
}
