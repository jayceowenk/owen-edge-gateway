import { serve } from '@hono/node-server';
import { local, path } from './development';
const { app } = local(undefined, path);
serve(
  {
    fetch: app.fetch,
    hostname: '127.0.0.1',
    port: Number(process.env.PORT ?? 8787),
    overrideGlobalObjects: false,
  },
  ({ port }) => {
    console.log(
      'Owen mock gateway at http://127.0.0.1:' + port + ' | ledger ' + path
    );
  }
);
