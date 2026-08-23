import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './lib/api.js';
import ChatView from './components/ChatView.jsx';
import ContextPanel from './components/ContextPanel.jsx';
import MetricsView from './components/MetricsView.jsx';
import TicketList from './components/TicketList.jsx';

/**
 * Agents and tiers come from the database (`agents`, `support_tiers`), not from
 * a hardcoded list — support_tiers already carries the routing matrix in
 * can_route_to, so who may reassign to where is answered in one place.
 */
export default function App() {
  const [agents, setAgents] = useState([]);
  const [tiers, setTiers] = useState([]);
  const [agentId, setAgentId] = useState(null);
  const [view, setView] = useState('desk');
  const [scope, setScope] = useState('human');
  const [tickets, setTickets] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [toast, setToast] = useState(null);
  const toastTimer = useRef(null);

  const notify = useCallback((text) => {
    setToast(text);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2600);
  }, []);

  // Reference data + brand palette. The theme lives in support_config, so
  // Pairly can be rethemed without a redeploy.
  useEffect(() => {
    api.agents().then((a) => {
      setAgents(a);
      setAgentId((cur) => cur ?? a[0]?.id ?? null);
    }).catch((e) => notify(e.message));
    api.tiers().then(setTiers).catch(() => {});
    api.theme().then((theme) => {
      const root = document.documentElement;
      for (const [k, v] of Object.entries(theme ?? {})) {
        root.style.setProperty(`--pairly-${k.replace(/_/g, '-')}`, String(v));
      }
    }).catch(() => {});
  }, [notify]);

  const agent = useMemo(() => agents.find((a) => a.id === agentId) ?? null, [agents, agentId]);
  const myTier = agent?.tier ?? 1;

  const loadQueue = useCallback(async () => {
    try {
      setTickets(await api.tickets(scope));
    } catch (e) {
      console.error(e);
    }
  }, [scope]);

  const loadDetail = useCallback(async (id) => {
    if (!id) return setDetail(null);
    try {
      setDetail(await api.ticket(id));
    } catch (e) {
      console.error(e);
    }
  }, []);

  // Live queue + open-ticket refresh. The worker writes on its own cadence,
  // so the desk polls rather than waiting for a user action.
  // Both polls are scoped to the desk: the metrics tab has its own 10s cycle and
  // there is nothing on it that the queue payload feeds.
  useEffect(() => {
    if (view !== 'desk') return;
    loadQueue();
    const t = setInterval(loadQueue, 3000);
    return () => clearInterval(t);
  }, [loadQueue, view]);

  useEffect(() => {
    if (view !== 'desk') return;
    loadDetail(selectedId);
    if (!selectedId) return;
    const t = setInterval(() => loadDetail(selectedId), 3000);
    return () => clearInterval(t);
  }, [selectedId, loadDetail, view]);

  const visibleTickets = useMemo(
    () =>
      scope === 'human'
        ? tickets.filter((t) => t.tier === myTier || t.assigned_agent_id === agentId)
        : tickets,
    [tickets, myTier, agentId, scope],
  );

  const act = async (fn, okMsg) => {
    try {
      await fn();
      await Promise.all([loadQueue(), loadDetail(selectedId)]);
      if (okMsg) notify(okMsg);
    } catch (e) {
      notify(e.message);
    }
  };

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">♥</span>
          Pairly <small>Support Desk</small>
        </div>

        <div className="segmented" aria-label="Розділ">
          <button className={view === 'desk' ? 'on' : ''} onClick={() => setView('desk')}>
            Черга
          </button>
          <button className={view === 'metrics' ? 'on' : ''} onClick={() => setView('metrics')}>
            Метрики
          </button>
        </div>

        {/* Queue filter and agent picker only mean something on the desk. A
            hairline keeps the two segmented groups from reading as one. */}
        {view === 'desk' && <span className="topbar-sep" aria-hidden="true" />}
        {view === 'desk' && (
          <div className="segmented" aria-label="Фільтр черги">
            <button className={scope === 'human' ? 'on' : ''} onClick={() => setScope('human')}>
              Моя черга
            </button>
            <button className={scope === 'all' ? 'on' : ''} onClick={() => setScope('all')}>
              Усі тікети
            </button>
            <button className={scope === 'resolved' ? 'on' : ''} onClick={() => setScope('resolved')}>
              Вирішені
            </button>
          </div>
        )}

        {view === 'desk' && (
          <div className="topbar-right">
            <select
              className="agent-select"
              aria-label="Агент"
              value={agentId ?? ''}
              onChange={(e) => setAgentId(e.target.value)}
            >
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.full_name} · Tier {a.tier}
                </option>
              ))}
            </select>
          </div>
        )}
      </header>

      {view === 'metrics' ? (
        <MetricsView notify={notify} />
      ) : (
        <div className="panes">
          <TicketList
            tickets={visibleTickets}
            selectedId={selectedId}
            onSelect={setSelectedId}
            scope={scope}
            myTier={myTier}
          />

          <ChatView
            detail={detail}
            agent={agent}
            onClaim={() => act(() => api.claim(selectedId, agentId), 'Тікет взято в роботу')}
            onResolve={() => act(() => api.resolve(selectedId, agentId), 'Тікет вирішено')}
            onSend={(text) => act(() => api.reply(selectedId, text, agentId))}
          />

          <ContextPanel
            detail={detail}
            agent={agent}
            tiers={tiers}
            onReassign={(target) =>
              act(() => api.reassign(selectedId, agentId, target), `Переадресовано на Tier ${target}`)
            }
          />
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
