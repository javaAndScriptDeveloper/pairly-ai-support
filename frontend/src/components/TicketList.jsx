import React from 'react';

/** Labels for the keys of the ticket_statuses table. */
const STATUS_LABEL = {
  pending: 'Очікує AI',
  ai_handling: 'AI обробляє',
  awaiting_user: 'Чекає на відповідь',
  escalated: 'Потрібен агент',
  in_progress: 'У роботі',
  resolved: 'Вирішено',
  closed: 'Закрито',
};

function waitedFor(iso) {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (!Number.isFinite(mins)) return '';
  if (mins < 1) return 'щойно';
  if (mins < 60) return `${mins} хв`;
  const h = Math.floor(mins / 60);
  return h < 24 ? `${h} год` : `${Math.floor(h / 24)} д`;
}

export default function TicketList({ tickets, selectedId, onSelect, scope, myTier }) {
  const heading =
    scope === 'human'
      ? `Tier ${myTier} · ${tickets.length} тікет(ів) чекають на людину`
      : scope === 'resolved'
        ? `Вирішені · ${tickets.length}`
        : `Усі тікети · ${tickets.length}`;

  return (
    <aside className="queue">
      <div className="queue-head">
        <h1>Черга</h1>
        <p>{heading}</p>
      </div>
      <div className="queue-list">
        {tickets.length === 0 && (
          <div className="empty">
            Черга порожня. Нові ескалації від AI з'являться тут автоматично.
          </div>
        )}
        {tickets.map((t) => (
          <button
            key={t.id}
            className={`tcard ${selectedId === t.id ? 'sel' : ''}`}
            onClick={() => onSelect(t.id)}
          >
            <div className="tcard-top">
              <span className="tcard-name">{t.customer?.first_name ?? 'Користувач'}</span>
              <span className="tcard-id">
                {t.customer?.external_id ?? '—'} · {t.reference}
              </span>
            </div>
            {t.escalation_reason && <div className="tcard-reason">{t.escalation_reason}</div>}
            <div className="tcard-meta">
              <span className={`pill ${t.status}`}>{STATUS_LABEL[t.status] ?? t.status}</span>
              {t.tier != null && <span className="pill tier">Tier {t.tier}</span>}
              {t.customer?.plan && <span className="pill plan">{t.customer.plan}</span>}
              {(t.sentiment === 'frustrated' || t.sentiment === 'angry') && (
                <span className="pill sentiment">
                  {t.sentiment === 'angry' ? 'Злий' : 'Роздратований'}
                </span>
              )}
              <span className="pill waited">{waitedFor(t.last_message_at)}</span>
            </div>
          </button>
        ))}
      </div>
    </aside>
  );
}
