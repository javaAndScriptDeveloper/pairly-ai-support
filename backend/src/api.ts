import cors from 'cors';
import express from 'express';
import { getConfig, invalidateConfigCache } from './config.js';
import {
  addMessage,
  createTicket,
  findContinuableTicket,
  findOpenTicket,
  getAgent,
  getAiRuns,
  getCustomer,
  getCustomerByExternalId,
  getCustomersByIds,
  getEvents,
  getMessages,
  getPlanFeatures,
  getTicket,
  listAgents,
  listStatuses,
  listTickets,
  listTiers,
  logEvent,
  supabase,
  TABLES,
  updateTicket,
} from './db.js';
import { getMetrics, isMetricsWindow } from './metrics.js';
import { sendTelegram, telegramBlockedReason } from './telegram.js';
import { githubRoutes } from './routes-github.js';
import type { TicketStatus } from './types.js';

/**
 * REST API consumed by the agent dashboard.
 *
 * Tiers come from the `support_tiers` table, which already encodes the routing
 * matrix in `can_route_to` (Tier 2 -> [1,3]). That is strictly better than a
 * hardcoded "only Tier 2 may reassign" constant, because the rule lives in one
 * place and ops can change it without a deploy.
 */
export function createApi(): express.Express {
  const app = express();
  app.use(cors());
  app.use(express.json());

  const fail = (res: express.Response, err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[api]', message);
    res.status(500).json({ error: message });
  };

  app.get('/api/health', (_req, res) => res.json({ ok: true }));

  // -------------------------------------------------------------------------
  // Reference data
  // -------------------------------------------------------------------------
  app.get('/api/tiers', async (_req, res) => {
    try {
      res.json(await listTiers());
    } catch (err) {
      fail(res, err);
    }
  });

  app.get('/api/agents', async (_req, res) => {
    try {
      res.json(await listAgents());
    } catch (err) {
      fail(res, err);
    }
  });

  app.get('/api/statuses', async (_req, res) => {
    try {
      res.json(await listStatuses());
    } catch (err) {
      fail(res, err);
    }
  });

  /** Brand palette, so the UI can be rethemed without a redeploy. */
  app.get('/api/theme', async (_req, res) => {
    try {
      const { theme } = await getConfig();
      res.json(theme);
    } catch (err) {
      fail(res, err);
    }
  });

  // -------------------------------------------------------------------------
  // Queue
  // -------------------------------------------------------------------------
  app.get('/api/tickets', async (req, res) => {
    try {
      const scope = String(req.query.scope ?? 'human');
      const statuses: TicketStatus[] =
        scope === 'all'
          ? ['pending', 'ai_handling', 'awaiting_user', 'escalated', 'in_progress', 'resolved', 'closed']
          : scope === 'resolved'
            ? ['resolved', 'closed']
            : ['escalated', 'in_progress'];

      const tickets = await listTickets(statuses);
      const customers = await getCustomersByIds([
        ...new Set(tickets.map((t) => t.customer_id)),
      ]);

      res.json(
        tickets.map((t) => {
          const c = customers.get(t.customer_id);
          return {
            ...t,
            customer: c
              ? {
                  external_id: c.external_id,
                  first_name: c.first_name,
                  plan: c.plan,
                  billing_platform: c.billing_platform,
                  subscription_status: c.subscription_status,
                }
              : null,
          };
        }),
      );
    } catch (err) {
      fail(res, err);
    }
  });

  /** Full ticket: conversation (incl. the AI's pre-escalation messages),
   *  account data, plan entitlements, the handoff payload and the AI trace. */
  app.get('/api/tickets/:id', async (req, res) => {
    try {
      const ticket = await getTicket(req.params.id);
      if (!ticket) return res.status(404).json({ error: 'Тікет не знайдено' });

      const [messages, account, events, aiRuns] = await Promise.all([
        getMessages(ticket.id),
        getCustomer(ticket.customer_id),
        getEvents(ticket.id),
        getAiRuns(ticket.id),
      ]);
      const planFeatures = await getPlanFeatures(account?.plan ?? null);

      res.json({ ticket, messages, account, planFeatures, events, aiRuns });
    } catch (err) {
      fail(res, err);
    }
  });

  // -------------------------------------------------------------------------
  // Agent actions
  // -------------------------------------------------------------------------
  app.post('/api/tickets/:id/claim', async (req, res) => {
    try {
      const agentId = String(req.body?.agent_id ?? '');
      const agent = agentId ? await getAgent(agentId) : null;
      if (!agent) return res.status(400).json({ error: 'Невідомий агент' });

      const t = await updateTicket(req.params.id, {
        status: 'in_progress',
        assigned_agent_id: agent.id,
      });
      await logEvent(t.id, 'assigned', {
        actorType: 'agent',
        actorId: agent.id,
        actorName: agent.full_name,
        to: 'in_progress',
      });
      res.json(t);
    } catch (err) {
      fail(res, err);
    }
  });

  app.post('/api/tickets/:id/messages', async (req, res) => {
    try {
      const { content, agent_id } = req.body ?? {};
      if (!content) return res.status(400).json({ error: 'content is required' });

      const agent = agent_id ? await getAgent(String(agent_id)) : null;
      const msg = await addMessage(req.params.id, 'agent', String(content), {
        agentId: agent?.id ?? null,
        meta: { agent_name: agent?.full_name ?? null },
      });
      res.json(msg);
    } catch (err) {
      fail(res, err);
    }
  });

  app.post('/api/tickets/:id/resolve', async (req, res) => {
    try {
      const agent = req.body?.agent_id ? await getAgent(String(req.body.agent_id)) : null;
      const t = await updateTicket(req.params.id, {
        status: 'resolved',
        resolved_at: new Date().toISOString(),
      });
      await logEvent(t.id, 'resolved', {
        actorType: 'agent',
        actorId: agent?.id ?? null,
        actorName: agent?.full_name ?? null,
        to: 'resolved',
      });
      res.json(t);
    } catch (err) {
      fail(res, err);
    }
  });

  /**
   * Reassignment between tiers. Permission comes from support_tiers.can_route_to
   * of the acting agent's own tier — Tier 2 can route to 1 and 3.
   */
  app.post('/api/tickets/:id/reassign', async (req, res) => {
    try {
      const targetTier = Number(req.body?.target_tier);
      const agent = req.body?.agent_id ? await getAgent(String(req.body.agent_id)) : null;
      if (!agent) return res.status(400).json({ error: 'Невідомий агент' });

      const tiers = await listTiers();
      const actingTier = tiers.find((t) => t.tier === agent.tier);
      if (!tiers.some((t) => t.tier === targetTier)) {
        return res.status(400).json({ error: 'Невідомий tier.' });
      }
      if (!actingTier?.can_route_to?.includes(targetTier)) {
        return res.status(403).json({
          error: `Агент ${actingTier?.name ?? `Tier ${agent.tier}`} не може переадресовувати на Tier ${targetTier}.`,
        });
      }

      const before = await getTicket(req.params.id);
      const t = await updateTicket(req.params.id, {
        tier: targetTier,
        assigned_agent_id: null,
        status: 'escalated',
      });
      await logEvent(t.id, 'tier_changed', {
        actorType: 'agent',
        actorId: agent.id,
        actorName: agent.full_name,
        from: before?.tier != null ? String(before.tier) : null,
        to: String(targetTier),
      });
      res.json(t);
    } catch (err) {
      fail(res, err);
    }
  });

  // -------------------------------------------------------------------------
  // Customer side — what the mobile app would call
  // -------------------------------------------------------------------------
  app.post('/api/requests', async (req, res) => {
    try {
      const { user_id, message, new_conversation } = req.body ?? {};
      if (!message) return res.status(400).json({ error: 'message is required' });
      if (!user_id) return res.status(400).json({ error: 'user_id is required' });

      const customer = await getCustomerByExternalId(String(user_id));
      if (!customer) {
        return res.status(404).json({ error: `Немає користувача ${user_id}` });
      }

      // An explicit new_conversation always starts a fresh ticket. Otherwise a
      // follow-up continues the customer's latest AI-owned ticket, which is what
      // makes repeat detection work across turns. A ticket a human has already
      // taken is left alone: the message is appended, but the AI does not pull it
      // back out of the agent's hands.
      if (!new_conversation) {
        const humanOwned = await findOpenTicket(customer.id);
        if (humanOwned && ['escalated', 'in_progress'].includes(humanOwned.status)) {
          await addMessage(humanOwned.id, 'user', String(message));
          return res.json(humanOwned);
        }
      }

      let ticket = new_conversation ? null : await findContinuableTicket(customer.id);
      if (ticket) {
        ticket = await updateTicket(ticket.id, { status: 'pending' });
      } else {
        ticket = await createTicket(
          customer.id,
          String(message).slice(0, 80),
        );
        await logEvent(ticket.id, 'created', { actorType: 'customer', to: 'pending' });
      }

      await addMessage(ticket.id, 'user', String(message));
      res.json(ticket);
    } catch (err) {
      fail(res, err);
    }
  });

  // -------------------------------------------------------------------------
  // Analytics
  // -------------------------------------------------------------------------
  app.get('/api/metrics', async (req, res) => {
    try {
      // An unknown window silently falls back rather than 400-ing: this feeds a
      // dashboard poll, and a broken query string should not blank the charts.
      const window = isMetricsWindow(req.query.window) ? req.query.window : '24h';
      res.json(await getMetrics(window));
    } catch (err) {
      fail(res, err);
    }
  });

  // -------------------------------------------------------------------------
  // Telegram alerting (admin)
  // -------------------------------------------------------------------------
  app.get('/api/alerts/config', async (_req, res) => {
    try {
      const cfg = await getConfig();
      const blocked = await telegramBlockedReason();
      res.json({
        ...cfg.telegram,
        // The token is a secret and never leaves the server; the UI only needs
        // to know whether one is present.
        bot_token: cfg.telegramToken ? '••••••••' : '',
        token_configured: Boolean(cfg.telegramToken),
        ready: blocked === null,
        reason: blocked ?? undefined,
      });
    } catch (err) {
      fail(res, err);
    }
  });

  app.post('/api/alerts/test', async (_req, res) => {
    try {
      const blocked = await telegramBlockedReason();
      if (blocked) return res.json({ sent: false, reason: blocked });

      const sent = await sendTelegram(
        '✅ <b>Pairly Support</b>\nТестове повідомлення — канал сповіщень працює.',
      );
      res.json(
        sent
          ? { sent: true }
          : { sent: false, reason: 'Telegram відхилив запит — дивіться логи сервера' },
      );
    } catch (err) {
      fail(res, err);
    }
  });

  // -------------------------------------------------------------------------
  // Runtime config (admin)
  // -------------------------------------------------------------------------
  app.get('/api/config', async (_req, res) => {
    try {
      const { data, error } = await supabase
        .from(TABLES.config)
        .select('key, value, description, is_secret, updated_at')
        .order('key');
      if (error) throw error;
      // Never send a secret value to the browser.
      res.json(
        (data ?? []).map((r) => (r.is_secret ? { ...r, value: '••••••••' } : r)),
      );
    } catch (err) {
      fail(res, err);
    }
  });

  app.patch('/api/config/:key', async (req, res) => {
    try {
      const { error } = await supabase
        .from(TABLES.config)
        .update({ value: req.body?.value, updated_by: req.body?.agent_name ?? 'admin' })
        .eq('key', req.params.key);
      if (error) throw error;
      invalidateConfigCache();
      res.json({ ok: true });
    } catch (err) {
      fail(res, err);
    }
  });

  // Bug-to-GitHub filing lives in its own router to keep this file readable.
  app.use('/api/github', githubRoutes());

  return app;
}
