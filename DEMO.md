# Демо-сценарії

Спочатку: `cd backend && npm run dev` (API :8787 + воркер), потім `cd frontend && npm run dev`.
Обробка займає 5–15 секунд. Результат видно на дошці http://localhost:5173

## 1. Базовий cancellation — маршрутизація за каналом покупки

U007: пристрій iOS, підписку куплено на **вебі**.

```bash
curl -s -X POST localhost:8787/api/requests -H 'Content-Type: application/json' \
  -d '{"user_id":"U007","message":"Я на iPhone. Де скасувати підписку?","new_conversation":true}'
```
Очікувано: `resolved`, стаття **KB-SUB-003** (Web), а не Apple. Дата доступу з акаунта.

## 2. Status check — чи спрацювала відміна

U011: ACTIVE_CANCELED, auto_renew = false.

```bash
curl -s -X POST localhost:8787/api/requests -H 'Content-Type: application/json' \
  -d '{"user_id":"U011","message":"Моя відміна спрацювала?","new_conversation":true}'
```
Очікувано: `resolved`, пряме підтвердження + точна дата завершення доступу.

## 3. Multi-intent — cancellation, потім handoff

U014: Apple, ACTIVE_RENEWS.

```bash
curl -s -X POST localhost:8787/api/requests -H 'Content-Type: application/json' \
  -d '{"user_id":"U014","message":"Скасуйте мою підписку і поверніть сьогоднішнє списання.","new_conversation":true}'
```
Очікувано: `ANSWER_THEN_ESCALATE` — спочатку кроки Apple, потім передача refund на **Tier 2**.
Рішення щодо refund бот не ухвалює.

## 4. Ескалація — повтор того самого запиту

Два виклики поспіль, **один тікет**:

```bash
curl -s -X POST localhost:8787/api/requests -H 'Content-Type: application/json' \
  -d '{"user_id":"U016","message":"Як мені скасувати підписку?","new_conversation":true}'
# дочекатися відповіді, потім:
curl -s -X POST localhost:8787/api/requests -H 'Content-Type: application/json' \
  -d '{"user_id":"U016","message":"Де вимкнути автопродовження? Я вже питав."}'
```
Очікувано: перший — `resolved` з Web-кроками; другий — `escalated`,
причина «Той самий невирішений запит повторено двічі». Кроки не повторюються втретє.

## 5. Бонус — злий клієнт + баг: ескалація, Telegram і GitHub одночасно

```bash
curl -s -X POST localhost:8787/api/requests -H 'Content-Type: application/json' \
  -d '{"user_id":"U030","message":"Це вже знущання!!! Втретє намагаюся завантажити фото, застосунок вилітає з помилкою. Повторну спробу робив.","new_conversation":true}'
```
Очікувано: `escalated` + алерт у Telegram + автоматично створений GitHub issue.

## Повний прогін датасету

```bash
cd backend && npm run eval          # 66 кейсів, таблиця pass/fail + reports/eval-*.json
npm run eval -- --only=C013,T011    # окремі кейси
```
