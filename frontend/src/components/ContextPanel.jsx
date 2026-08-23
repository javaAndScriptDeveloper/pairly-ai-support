import React, { useEffect, useState } from 'react';

const KV = ({ k, v }) => (
  <div className="kv">
    <dt>{k}</dt>
    <dd>{v ?? '—'}</dd>
  </div>
);

const Stacked = ({ k, v }) => (
  <div className="kv stacked">
    <dt>{k}</dt>
    <dd>{v ?? '—'}</dd>
  </div>
);

/**
 * The signature element of the desk: the handoff "pass".
 *
 * Everything the AI knew at the moment of escalation sits on one card, so the
 * agent never has to ask the user to repeat themselves — the core rule of the
 * escalation flow.
 */
export default function ContextPanel({ detail, agent, tiers, onReassign }) {
  const [target, setTarget] = useState(null);

  const actingTier = tiers?.find((t) => t.tier === agent?.tier);
  const routable = actingTier?.can_route_to ?? [];

  useEffect(() => {
    if (target == null && routable.length) setTarget(routable[0]);
  }, [routable, target]);

  if (!detail) return <aside className="context" />;

  const { ticket, account, planFeatures, aiRuns } = detail;
  const h = ticket.handoff;
  const lastRun = aiRuns?.[0];

  return (
    <aside className="context">
      {h && (
        <div className="pass">
          <div className="pass-head">
            <div className="kicker">Handoff від AI</div>
            <h3>{ticket.escalation_reason ?? 'Ескалація'}</h3>
          </div>
          <div className="pass-body">
            <div className="intent-chips" style={{ marginBottom: 8 }}>
              {(h.detected_intents ?? []).map((i) => (
                <span key={i}>{i}</span>
              ))}
            </div>
            <dl>
              <KV k="Billing" v={h.billing_platform} />
              <KV k="Статус підписки" v={h.subscription_status} />
              <KV
                k="Auto-renew"
                v={h.auto_renew == null ? '—' : h.auto_renew ? 'Увімкнено' : 'Вимкнено'}
              />
              <KV k="Доступ до" v={h.subscription_period_end} />
              <KV k="Останнє списання" v={h.last_charge} />
              <KV k="Настрій" v={h.sentiment} />
            </dl>
          </div>
          <div className="pass-divider" />
          <div className="pass-body">
            <dl>
              <Stacked k="Запит користувача" v={h.user_request_summary} />
              <Stacked k="Що бот уже зробив" v={h.bot_actions} />
            </dl>
          </div>
        </div>
      )}

      {account && (
        <div className="card">
          <h4>Акаунт</h4>
          <dl>
            <KV k="План" v={account.plan} />
            <KV k="Канал покупки" v={account.billing_platform} />
            <KV k="Пристрій зараз" v={account.current_device} />
            <KV k="Статус" v={account.subscription_status} />
            <KV k="Доступ до" v={account.subscription_period_end} />
            <KV k="Boosts" v={account.boosts_remaining} />
            <KV k="Super Likes" v={account.super_likes_remaining} />
            <KV k="Incognito" v={account.incognito_enabled ? 'Так' : 'Ні'} />
            <KV k="Advanced Filters" v={account.advanced_filters_enabled ? 'Так' : 'Ні'} />
          </dl>
          {account.billing_platform &&
            account.current_device &&
            account.billing_platform !== account.current_device && (
              <p className="note warn">
                Канал покупки ({account.billing_platform}) не збігається з пристроєм
                ({account.current_device}) — інструкції з відміни йдуть за каналом покупки.
              </p>
            )}
          {account.notes && <p className="note">{account.notes}</p>}
        </div>
      )}

      {lastRun && (
        <details className="card">
          <summary>Слід AI</summary>
          <dl>
            <KV k="Рішення" v={lastRun.decision} />
            <KV
              k="Впевненість"
              v={lastRun.confidence != null ? Number(lastRun.confidence).toFixed(2) : '—'}
            />
            <KV k="Модель" v={lastRun.model} />
            <KV k="Час" v={lastRun.latency_ms ? `${lastRun.latency_ms} мс` : '—'} />
            <Stacked
              k="Статті KB"
              v={(lastRun.retrieved ?? []).map((r) => r.article_id).join(', ') || '—'}
            />
          </dl>
        </details>
      )}

      {planFeatures && (
        <details className="card">
          <summary>Функції плану</summary>
          <dl>
            {Object.entries(planFeatures).map(([k, v]) => (
              <KV
                key={k}
                k={k.replace(/_/g, ' ')}
                v={typeof v === 'boolean' ? (v ? 'Так' : 'Ні') : String(v)}
              />
            ))}
          </dl>
        </details>
      )}

      <div className="card">
        <h4>Маршрутизація</h4>
        <dl>
          <KV k="Поточний tier" v={ticket.tier != null ? `Tier ${ticket.tier}` : '—'} />
        </dl>
        {routable.length ? (
          <>
            <div className="reassign" style={{ marginTop: 8 }}>
              <select
                value={target ?? ''}
                onChange={(e) => setTarget(Number(e.target.value))}
                aria-label="Цільовий tier"
              >
                {routable.map((t) => (
                  <option key={t} value={t}>
                    {tiers.find((x) => x.tier === t)?.name ?? `Tier ${t}`}
                  </option>
                ))}
              </select>
              <button
                className="btn btn-primary"
                onClick={() => target != null && onReassign(target)}
              >
                Переадресувати
              </button>
            </div>
            <p className="reassign-note">
              {actingTier?.name} може переадресовувати на: {routable.join(', ')}.
            </p>
          </>
        ) : (
          <p className="reassign-note">Ваш tier не має прав на переадресацію.</p>
        )}
      </div>
    </aside>
  );
}
