import express from 'express';
import { getAgent, getCustomer, getMessages, getTicket } from './db.js';
import { fileBugIssue, getGithubStatus } from './github.js';

/**
 * GitHub integration endpoints, kept in their own router rather than in api.ts:
 * the integration is optional and self-contained, so mounting it is a one-line
 * decision (`app.use('/api/github', githubRoutes())`) instead of a diff through
 * the middle of the agent-desk API.
 */
export function githubRoutes(): express.Router {
  const router = express.Router();
  // Idempotent — express.json() skips a body the app-level parser already read.
  router.use(express.json());

  const fail = (res: express.Response, err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[github-api]', message);
    res.status(500).json({ error: message });
  };

  /** Lets the dashboard show whether bug filing is live before offering it. */
  router.get('/status', async (_req, res) => {
    try {
      res.json(await getGithubStatus());
    } catch (err) {
      fail(res, err);
    }
  });

  /**
   * Manual filing from the agent desk. The agent may override the title and
   * body; everything else (account snapshot, verbatim message) is assembled
   * server-side so the issue never depends on what the browser sent.
   */
  router.post('/tickets/:id/bug', async (req, res) => {
    try {
      const { title, body, agent_id } = req.body ?? {};

      const ticket = await getTicket(req.params.id);
      if (!ticket) return res.status(404).json({ error: 'Тікет не знайдено' });

      const [customer, messages, agent] = await Promise.all([
        getCustomer(ticket.customer_id),
        getMessages(ticket.id),
        agent_id ? getAgent(String(agent_id)) : Promise.resolve(null),
      ]);

      const lastUser = [...messages].reverse().find((m) => m.role === 'user');

      const filed = await fileBugIssue({
        ticket,
        customer,
        title: title ? String(title) : ticket.subject,
        body: body ? String(body) : undefined,
        lastUserMessage: lastUser?.content ?? '',
        actor: agent ? { id: agent.id, name: agent.full_name } : undefined,
      });

      res.json(filed);
    } catch (err) {
      fail(res, err);
    }
  });

  return router;
}
