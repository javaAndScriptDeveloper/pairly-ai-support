import { createApi } from './api.js';
import { startWorker } from './worker.js';

const port = Number(process.env.PORT ?? 8787);

createApi().listen(port, () => {
  console.log(`[api] listening on http://localhost:${port}`);
});

startWorker();
