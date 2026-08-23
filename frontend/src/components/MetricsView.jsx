import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { BarList, ChartEmpty, Donut, SparkArea } from './Charts.jsx';

const nf = new Intl.NumberFormat('uk-UA');
const nf1 = new Intl.NumberFormat('uk-UA', { maximumFractionDigits: 1 });
const pf = new Intl.NumberFormat('uk-UA', { style: 'percent', maximumFractionDigits: 0 });

const count = (v) => (v == null ? '—' : nf.format(v));
const percent = (v) => (v == null ? '—' : pf.format(v));

/**
 * Raw milliseconds are an engineering unit; the desk speaks about waiting time
 * the way an agent would.
 */
function duration(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return '—';
  const s = Number(ms) / 1000;
  if (s < 1) return '<1 с';
  if (s < 60) return `${nf.format(Math.round(s))} с`;
  const m = s / 60;
  if (m < 60) return `${nf1.format(m)} хв`;
  return `${nf1.format(m / 60)} год`;
}

const clock = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? null
    : d.toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' });
};

const WINDOWS = [
  ['1h', 'Остання година'],
  ['24h', 'Сьогодні'],
  ['7d', '7 днів'],
];

/** Intent and reason slugs arrive machine-shaped; make them read as sentences. */
const humanise = (s) => {
  const t = String(s ?? '—').replace(/_/g, ' ').trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
};

const Tile = ({ label, value, hint }) => (
  <div className="stat">
    <div className="stat-value">{value}</div>
    <div className="stat-label">{label}</div>
    {hint && <div className="stat-hint">{hint}</div>}
  </div>
);

const ChartCard = ({ title, aside, wide, children }) => (
  <section className={`chart-card${wide ? ' wide' : ''}`}>
    <header className="chart-card-head">
      <h4>{title}</h4>
      {aside && <span className="chart-card-aside">{aside}</span>}
    </header>
    {children}
  </section>
);

/* ---------- alerts ------------------------------------------------------- */

const RULE_LABEL = {
  escalation_spike: 'Сплеск ескалацій',
  escalation_rate: 'Частка ескалацій',
  queue_backlog: 'Черга накопичується',
  backlog: 'Черга накопичується',
  open_now: 'Відкритих тікетів зараз',
  low_confidence: 'Низька впевненість AI',
  angry_user: 'Злий користувач',
  negative_sentiment: 'Негативний настрій',
  slow_response: 'Повільна відповідь',
  high_latency: 'Повільна відповідь AI',
  ai_failure: 'Збій AI',
  worker_stalled: 'Воркер зупинився',
};

const FIELD_LABEL = {
  threshold: 'поріг',
  threshold_ms: 'поріг',
  min_tickets: 'мін. тікетів',
  window_minutes: 'вікно',
  count: 'кількість',
  rate: 'частка',
};

/** The rule schema is owned by the backend, so render whatever shape arrives. */
function ruleDetail(value) {
  if (value == null) return null;
  if (typeof value === 'boolean' || typeof value === 'number') return null;
  if (typeof value !== 'object') return String(value);

  const parts = [];
  for (const [k, v] of Object.entries(value)) {
    if (k === 'enabled' || v == null || typeof v === 'object') continue;
    // The unit is spelled out by the value, so drop it from the field name.
    const name = FIELD_LABEL[k] ?? k.replace(/_(ms|minutes?|seconds?)$/, '').replace(/_/g, ' ');
    let shown = String(v);
    if (typeof v === 'number') {
      // A sub-1 threshold is always a share in this config, never a count.
      if (v > 0 && v < 1) shown = pf.format(v);
      else if (/_ms$/.test(k)) shown = duration(v);
      else if (/minutes?$/.test(k)) shown = `${nf.format(v)} хв`;
      else shown = nf.format(v);
    } else if (typeof v === 'boolean') {
      shown = v ? 'так' : 'ні';
    }
    parts.push(`${name} ${shown}`);
  }
  return parts.join(' · ') || null;
}

const ruleOn = (value) =>
  typeof value === 'boolean' ? value : value?.enabled !== false;

function AlertsCard({ notify }) {
  const [config, setConfig] = useState(null);
  const [error, setError] = useState(null);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    let alive = true;
    api
      .alertsConfig()
      .then((c) => {
        if (!alive) return;
        setConfig(c);
        setError(null);
      })
      .catch((e) => {
        if (alive) setError(e.message);
      });
    return () => {
      alive = false;
    };
  }, []);

  const test = async () => {
    setSending(true);
    try {
      const r = await api.alertsTest();
      notify(
        r?.sent
          ? 'Тестове сповіщення надіслано в Telegram'
          : `Не надіслано: ${r?.reason ?? 'причина невідома'}`,
      );
    } catch (e) {
      notify(`Не надіслано: ${e.message}`);
    } finally {
      setSending(false);
    }
  };

  if (error) {
    return (
      <section className="chart-card alerts-card">
        <header className="chart-card-head">
          <h4>Сповіщення в Telegram</h4>
        </header>
        <ChartEmpty text={`Налаштування сповіщень недоступні (${error})`} />
      </section>
    );
  }

  const rules = Object.entries(config?.alerts ?? {});
  const enabled = config?.enabled === true;
  const unlinked = config != null && config.chat_id == null;

  return (
    <section className="chart-card alerts-card">
      <header className="chart-card-head">
        <h4>Сповіщення в Telegram</h4>
        <span className={`pill ${enabled ? 'resolved' : 'closed'}`}>
          {enabled ? 'Увімкнено' : 'Вимкнено'}
        </span>
      </header>

      {config == null ? (
        <ChartEmpty text="Завантаження…" />
      ) : (
        <>
          {unlinked && (
            <p className="note warn alerts-warn">
              Правила сповіщень налаштовані, але чат ще не підключено. Напишіть боту
              <b> @love_reminder_channel_bot</b> у Telegram і запустіть резолвер chat_id —
              після цього сповіщення почнуть надходити.
            </p>
          )}

          {rules.length === 0 && <div className="chart-empty">Правил не налаштовано</div>}
          <dl className="alerts-rules">
            {rules.map(([key, value]) => {
              const detail = ruleDetail(value);
              return (
                <div className="kv" key={key}>
                  <dt>{RULE_LABEL[key] ?? humanise(key)}</dt>
                  <dd>
                    {ruleOn(value) ? (detail ?? 'увімкнено') : 'вимкнено'}
                  </dd>
                </div>
              );
            })}
          </dl>

          <div className="alerts-foot">
            <span className="alerts-cooldown">
              {config.cooldown_minutes != null
                ? `Пауза між однаковими сповіщеннями — ${nf.format(config.cooldown_minutes)} хв`
                : 'Паузу між сповіщеннями не задано'}
            </span>
            <button className="btn btn-primary" onClick={test} disabled={sending}>
              {sending ? 'Надсилаємо…' : 'Надіслати тестове'}
            </button>
          </div>
        </>
      )}
    </section>
  );
}

/* ---------- the view ----------------------------------------------------- */

export default function MetricsView({ notify }) {
  const [win, setWin] = useState('24h');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(
    async (signal) => {
      try {
        const m = await api.metrics(win);
        if (signal?.aborted) return;
        setData(m);
        setError(null);
      } catch (e) {
        if (signal?.aborted) return;
        // The last good snapshot stays on screen; a failed poll is a note, not a wipe.
        setError(e.message);
      }
    },
    [win],
  );

  useEffect(() => {
    const ac = new AbortController();
    load(ac.signal);
    const t = setInterval(() => load(ac.signal), 10000);
    return () => {
      ac.abort();
      clearInterval(t);
    };
  }, [load]);

  const t = data?.totals ?? {};
  const l = data?.latency ?? {};
  const updated = data?.generated_at ? clock(data.generated_at) : null;

  return (
    <main className="metrics">
      <div className="metrics-head">
        <div>
          <h1>Метрики</h1>
          <p>
            {updated ? `оновлено о ${updated}` : 'очікуємо на перші дані'}
            {error && data && ' · останнє оновлення не вдалося'}
          </p>
        </div>
        <div className="segmented" aria-label="Період">
          {WINDOWS.map(([key, label]) => (
            <button key={key} className={win === key ? 'on' : ''} onClick={() => setWin(key)}>
              {label}
            </button>
          ))}
        </div>
      </div>

      {!data && error && (
        <section className="chart-card wide">
          <ChartEmpty
            text={`Метрики поки недоступні. Сервіс аналітики не відповідає (${error}). Дані з'являться, щойно він запрацює.`}
          />
        </section>
      )}

      {!data && !error && (
        <section className="chart-card wide">
          <ChartEmpty text="Завантажуємо метрики…" />
        </section>
      )}

      {data && (
        <>
          <div className="stat-row">
            <Tile label="Запитів" value={count(t.tickets)} />
            <Tile label="Вирішено AI" value={count(t.ai_resolved)} />
            <Tile
              label="Ескальовано"
              value={count(t.escalated)}
              hint={t.escalation_rate != null ? percent(t.escalation_rate) : null}
            />
            <Tile
              label="У черзі зараз"
              value={count(t.open_now)}
              hint={t.awaiting_user != null ? `${count(t.awaiting_user)} чекають відповіді` : null}
            />
            <Tile label="Автоматизація" value={percent(t.ai_resolution_rate)} />
            <Tile label="Сер. час до відповіді" value={duration(l.avg_first_response_ms)} />
            <Tile
              label="Медіана вирішення"
              value={duration(l.p50_resolution_ms)}
              hint={l.p90_resolution_ms != null ? `p90 ${duration(l.p90_resolution_ms)}` : null}
            />
          </div>

          <ChartCard
            title="Обсяг запитів"
            aside={l.avg_ai_latency_ms != null ? `AI відповідає за ${duration(l.avg_ai_latency_ms)}` : null}
            wide
          >
            <SparkArea data={data.volume ?? []} title="Обсяг запитів" />
          </ChartCard>

          <div className="metrics-grid">
            <ChartCard title="Наміри">
              <BarList
                title="Наміри"
                items={(data.intents ?? []).map((i) => ({
                  label: humanise(i.intent),
                  count: i.count,
                }))}
              />
            </ChartCard>

            <ChartCard title="Настрій">
              <Donut
                title="Настрій"
                segments={(data.sentiment ?? []).map((s) => ({
                  label: s.sentiment,
                  tone: s.sentiment,
                  count: s.count,
                }))}
              />
            </ChartCard>

            <ChartCard title="Причини ескалації">
              <BarList
                title="Причини ескалації"
                items={(data.escalation_reasons ?? []).map((r) => ({
                  label: humanise(r.reason),
                  count: r.count,
                }))}
              />
            </ChartCard>

            <ChartCard title="Розподіл по тірах">
              {(data.tiers ?? []).length === 0 ? (
                <ChartEmpty />
              ) : (
                <div className="tier-pills">
                  {data.tiers.map((x) => (
                    <span className="pill tier" key={x.tier}>
                      Tier {x.tier} · {count(x.count)}
                    </span>
                  ))}
                </div>
              )}
              <dl className="tier-conf">
                <div className="kv">
                  <dt>Середня впевненість AI</dt>
                  <dd>{percent(data.confidence?.avg)}</dd>
                </div>
                <div className="kv">
                  <dt>Нижче порогу</dt>
                  <dd>{count(data.confidence?.below_threshold)}</dd>
                </div>
              </dl>
            </ChartCard>
          </div>
        </>
      )}

      <AlertsCard notify={notify} />
    </main>
  );
}
