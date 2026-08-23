import React, { useEffect, useRef, useState } from 'react';

/** messages.role — 'assistant' is the AI, and its pre-escalation replies are
 *  deliberately shown so the agent inherits the whole conversation. */
const ROLE_TAG = {
  user: null,
  assistant: 'AI · до ескалації',
  agent: 'Агент',
  system: null,
};

function fmtTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export default function ChatView({ detail, agent, onClaim, onResolve, onSend }) {
  const [draft, setDraft] = useState('');
  const endRef = useRef(null);
  const count = detail?.messages?.length ?? 0;

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [count, detail?.ticket?.id]);

  if (!detail) {
    return (
      <main className="chat">
        <div className="placeholder">
          <div className="inner">
            <div className="mark">♥</div>
            <p>
              Виберіть тікет зліва — тут з'явиться повна історія розмови, включно з
              відповідями AI до ескалації.
            </p>
          </div>
        </div>
      </main>
    );
  }

  const { ticket, messages, account } = detail;
  const mine = ticket.assigned_agent_id === agent?.id;
  const canReply = ticket.status === 'in_progress' && mine;

  const send = () => {
    const text = draft.trim();
    if (!text) return;
    onSend(text);
    setDraft('');
  };

  return (
    <main className="chat">
      <div className="chat-head">
        <div>
          <h2>
            {account?.first_name ?? 'Користувач'} · {account?.external_id ?? '—'}
          </h2>
          <div className="sub">
            {ticket.reference}
            {ticket.status === 'in_progress' && !mine ? ' · веде інший агент' : ''}
          </div>
        </div>
        <div className="chat-actions">
          {ticket.status === 'escalated' && (
            <button className="btn btn-primary" onClick={onClaim}>
              Взяти в роботу
            </button>
          )}
          {ticket.status === 'in_progress' && mine && (
            <button className="btn btn-quiet" onClick={onResolve}>
              Вирішено
            </button>
          )}
        </div>
      </div>

      <div className="msgs">
        {messages.map((m) => (
          <div key={m.id} className={`bubble-row ${m.role}`}>
            {ROLE_TAG[m.role] && <span className="bubble-tag">{ROLE_TAG[m.role]}</span>}
            <div className="bubble">{m.content}</div>
            <span className="bubble-time">{fmtTime(m.created_at)}</span>
          </div>
        ))}
        <div ref={endRef} />
      </div>

      <div className="composer">
        {canReply ? (
          <>
            <textarea
              value={draft}
              placeholder="Відповідь користувачу…"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  send();
                }
              }}
              rows={1}
            />
            <button className="btn btn-primary" onClick={send} disabled={!draft.trim()}>
              Надіслати
            </button>
          </>
        ) : (
          <span className="hint">
            {ticket.status === 'escalated'
              ? 'Натисніть «Взяти в роботу», щоб відповісти користувачу.'
              : ticket.status === 'in_progress'
                ? 'Тікет веде інший агент.'
                : 'Тікет не в роботі — відповіді вимкнені.'}
          </span>
        )}
      </div>
    </main>
  );
}
