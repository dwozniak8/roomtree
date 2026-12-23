// Started as a child process by service.test.ts. The root `pnpm test` builds dist first.
import { runService } from '../../dist/index.js';

await runService({
  name: 'fixture',
  version: '1.0.0',
  routes: () => async (app) => {
    app.get('/v1/slow', { config: { access: 'public' } }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return { ok: true };
    });
    if (process.env.FAIL_ON_CLOSE) {
      app.addHook('onClose', async () => {
        throw Object.assign(new Error('secret detail'), { query: 'select 1' });
      });
    }
  },
});
