# Спецификация MW v1.1 (профили `MW-Core`, `MW-Data`, `MW-A2A`)

Плоский текстовый протокол компактного обмена сообщениями между агентами (`m->m`) с жёстким контрактом и опциональным наложением поверх транспорта A2A (`a2a-protocol.org/latest/`).

---

## 1. Профиль `MW-Core` (обязательный минимум)

### 1.1 Заголовок (первая строка)
```text
@H v1 <from>-><to> #<id> <OP> ^<p> ~<mode> <dir>
```
* `v1` — версия протокола.
* `<from>-><to>` — отправитель и получатель (`lad->sub:explain`).
* `#<id>` — уникальный идентификатор пакета/задачи (`#asf1`).
* `<OP>` — операция: `TASK` | `CTX` | `ABORT` | `OK` | `ERR` | `NEED` | `ASK` | `SYNC`.
* `^<p>` — приоритет (`^1`..`^3`, где `^3` — высший).
* `~<mode>` — профиль строгости:
  * `min` — сильная модель (минимум подсказок);
  * `std` — неизвестная/средняя модель;
  * `safe` — слабая модель (одна задача + явные `must`/`no`).
* `<dir>` — направление: `m>m` (агент-агент) | `h>m` (ответ человеку).

### 1.2 Тело (контракт, пары `key:val`)
* `in:` — входные ссылки (`@file:...`, `@art:...`, `@mem:...`). Для данных > 150–200 токенов ссылка обязательна.
* `goal:` — одно предложение с целью.
* `out:` — требуемый формат, язык и структура выхода.
* `must:` — обязательные требования (через `;`).
* `no:` — строгие запреты (через `;`).
* `max:` — лимит ответа (например, `1500 tok`).
* `sum:` — сжатое резюме контекста (1 строка).

### 1.3 Ошибки и отказоустойчивость
Частичный разбор (`half-parse`) и догадки запрещены. При нарушении схемы, бюджета или нехватке данных возвращается:
```text
@H v1 <to>-><from> #<id> ERR ^<p> ~min m>m
err: <CODE>
msg: <1 short line>
```
Базовые коды:
* `E_PARSE` — неверный синтаксис заголовка или тела;
* `E_SCHEMA` — несоответствие колонок/типов `@tbl`;
* `E_BUDGET` — превышен `max:`;
* `E_STALE` — устаревшая версия контекста (`SYNC` рассинхронизирован);
* `E_MISSING` — отсутствует обязательный вход (`in:` или поле контракта).

---

## 2. Профиль `MW-Data` (таблицы и дельты)

### 2.1 Типизированные таблицы
```text
@tbl[<name>:<col1>[:type],<col2>[:type],...]
row1_val1,row1_val2,...
```
Допустимые опциональные типы: `str`, `num`, `bool`, `enum(A|B|C)`. Значения с запятыми заключаются в `"..."`.

### 2.2 Дельта-обновления (для цепочек `m->m`)
Если таблица уже синхронизирована (`SYNC`), повторная пересылка запрещена — передаются только изменения:
* `+R01,...` — добавить строку;
* `~C01.note:"..."` — обновить ячейку;
* `-C18` — удалить строку.

---

## 3. Профиль `MW-A2A` (совместимость с A2A)

### 3.1 Поля корреляции (добавляются в тело `MW-Core`)
* `ctx_id:` — идентификатор сессии/контекста A2A;
* `ttl:` — время актуальности пакета (например, `300s`);
* `stop:` — условие остановки (`on_ambiguity` | `on_missing`).

### 3.2 Размещение в A2A-сообщении
* `TextPart` — содержит MW-пакет (`@H ...`).
* `DataPart` / `FilePart` — опционально несёт строгий JSON или артефакт для детерминированных сервисов без LLM.

### 3.3 Маппинг операций MW <-> статусы A2A
| MW `OP` | Статус / действие A2A |
|---|---|
| `TASK` / `CTX` | Запуск или обновление `Task` |
| `OK` | `completed` (+ артефакт при наличии) |
| `NEED` / `ASK` | `input-required` |
| `ABORT` | `canceled` |
| `ERR E_*` | `failed` (с кодом `E_*`) |

---

## 4. Эталонный пример (`#asf1` в формате MW v1.1)

```text
@H v1 lad->sub:explain #asf1 TASK ^2 ~std m>m
ctx_id: asf-2026-q4
ttl: 600s
stop: on_ambiguity
in: @file:LAD/store/aisalesflow-analysis.md
goal: explain AI Sales Flow critique to non-technical human
out: ru 700-1200w: verdict; findings w/ numbers; 3 questions; numbers from @tbl only
must: mark unverified as "заявлено в питче"; keep P0/P1 apart; talk in examples
no: invent numbers; soften gaps; code/deploy; call prototype proof of demand
max: 1500 tok
sum: model checks pass; P0 = commodity; money trigger = paid pilot not prototype
@tbl[crit:id:str,sev:enum(H|M|L),tag:str,ev:str,note:str]
C01,H,cash,"no T2: M3 369k<500k reserve; M5 -87k; min -262k M7; w/ T2 min 706k M2","2M start = 2 months; T2 = survival not bonus"
C02,H,founder,"no founder pay in model; 1.02M/yr = 0.25 eng + 0.25 prod = 85k/mo","owner unpaid until named; hits ""no money - no grind"""
C03,H,scope,"""1500 post-call min"" + overdue-tracking = P1; P0 = voice + deal + task only","P0 is commodity; premium unsupported"
C04,H,price,"1000 min: ours 23.9k vs GarageOK 14.99k vs Alloline 9.9k; BitrixGPT 1-6k/mo","why pay x2? no P0 answer"
C05,H,demand,"0 interviews; 0 LOI; 0 payers; deck: demo != conversion","prototype won't buy investor"
C19,L,next,"trigger = paid pilot STO 1-2 prepay 30-50k; 5-10 owner talks; deck-10; task status in P0 or drop premium; name roles+rate","converts ""bag after proto"" into real deal"
C20,L,good,"checks 324/324=0; rev 2027-29 5.85/28.29/70.82M; EBITDA -0.76/13.50/40.57; peak 2.26+0.50=2.76M","model honest; problem is demand + offer"
```

*(Показана усечённая выборка строк `@tbl` из исходного `#asf1` для компактности примера; в рабочем пакете передаются все `C01`–`C20`.)*