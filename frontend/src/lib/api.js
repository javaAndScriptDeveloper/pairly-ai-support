const j = (r) => {
  // A route that does not exist yet answers with Vite's HTML fallback, not JSON.
  // Parsing that would surface "Unexpected token '<'" to the agent, so the status
  // line is the fallback message.
  if (!r.ok) {
    return r
      .json()
      .catch(() => ({}))
      .then((b) => Promise.reject(new Error(b.error || `${r.status} ${r.statusText}`)));
  }
  return r.json();
};

const post = (url, body) =>
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  }).then(j);

export const api = {
  tiers: () => fetch('/api/tiers').then(j),
  agents: () => fetch('/api/agents').then(j),
  theme: () => fetch('/api/theme').then(j),
  tickets: (scope = 'human') => fetch(`/api/tickets?scope=${scope}`).then(j),
  ticket: (id) => fetch(`/api/tickets/${id}`).then(j),

  claim: (id, agentId) => post(`/api/tickets/${id}/claim`, { agent_id: agentId }),
  reply: (id, content, agentId) =>
    post(`/api/tickets/${id}/messages`, { content, agent_id: agentId }),
  resolve: (id, agentId) => post(`/api/tickets/${id}/resolve`, { agent_id: agentId }),
  reassign: (id, agentId, targetTier) =>
    post(`/api/tickets/${id}/reassign`, { agent_id: agentId, target_tier: targetTier }),

  // Analytics. The window is a server-side bucketing hint (1h | 24h | 7d), so the
  // dashboard never aggregates raw tickets in the browser.
  metrics: (window = '24h') => fetch(`/api/metrics?window=${window}`).then(j),

  // Telegram alerting. The bot token comes back masked — the raw one never
  // leaves the server.
  alertsConfig: () => fetch('/api/alerts/config').then(j),
  alertsTest: () => post('/api/alerts/test'),
};
