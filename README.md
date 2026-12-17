<p align="center">
  <img src="logo_readme.svg" width="220" alt="Microwire">
</p>

<h1 align="center">Microwire</h1>

<p align="center"><b>Start saving!</b> · <b>Начни экономить!</b><br>
A compact text wire protocol for LLM agents, orchestrators and subagents.<br>
Компактный текстовый протокол для LLM-агентов, оркестраторов и субагентов.</p>

---

## English

Microwire replaces polite prose and JSON envelopes with one flat text packet:

```text
@H v1 orch->sub:auth #t14.1 TASK ^1 ~min
in: @file:src/auth.ts#L1-120
goal: fix token exp validation
out: diff + 1line root
no: full rewrite
```

One header line sets who talks to whom, the task id, the operator, priority and
compatibility mode. The body is `key: value` lines or a `@tbl[...]` table. Big
data stays out of the context — it travels as a reference (`@file:`, `@art:`,
`@mem:`, `@env:`) that the runtime resolves.

### Why

- **Fewer tokens than JSON and verbose prompts — measured, not claimed.** On the same content Microwire is 9–24% shorter than compact JSON (up to 50% vs pretty-printed JSON) and ~23% shorter than a realistic Russian task prompt; against terse telegraphic prose it breaks even. `h>m` packets cost more than the raw human message — that is the price of telemetry (`!u`). Numbers, method and tokenizers: [docs/BENCH.md](docs/BENCH.md).
- **Survives messy model output.** Markdown fences are stripped, `@H` is found
  after an intro line, and free text becomes a fallback packet instead of an error.
- **Predictable failure.** A packet that fails validation is rejected as a whole
  with an error code — never half-parsed.
- **Safe references.** `@env:` only by allowlist, `@file:` never leaves the root.

> Token savings depend on the tokenizer and the model pair: measure on yours
> instead of trusting a multiplier.

### Microwire and A2A

Microwire is not a competitor to [A2A](https://a2a-protocol.org/) (Agent2Agent, the
open standard under the Linux Foundation, v1.0.0) — it lives on a different layer
and is meant to travel with it. **Microwire goes hand in hand with A2A, in step
with the standard, not apart from it.** A2A carries the task between systems;
Microwire keeps what the model reads short.

- **A2A** is the network and inter-system contract: agent discovery via Agent Card,
  task lifecycle (`submitted` / `working` / `input-required` / `completed` /
  `failed` / `canceled`), status streaming, artifacts, security over
  HTTPS/JSON-RPC/gRPC/REST.
- **Microwire** is the dense text inside the message: header `@H`, operators
  `TASK` / `OK` / `NEED` (plus `CTX ABORT ERR ASK SYNC`), fields
  `in:` / `goal:` / `must:` / `no:` / `out:`, tables, mode markers
  `~min/~std/~safe`, directions `h>m / m>h / m>m`. Its target is token economy
  and predictability inside agent loops — what the model actually reads and
  writes.

A Microwire packet fits an A2A `TextPart` as `mediaType: text/x-microwire`, or
an A2A `Artifact`, and its operators map onto the A2A task lifecycle:
`TASK`/`CTX` → submitted/working, `NEED` → input-required, `OK` + `ref:`/`@art:`
→ completed + Artifact, `ERR` → failed, `ABORT` → canceled. On the wire it can
be declared as an A2A extension (`AgentCard.extensions`, versioned URI) so peers
opt in via `A2A-Extensions`.

What we take from A2A (in step with the standard, not against it): terminal states
close a task, artifacts by reference by default, a capability passport (our
`AgentProfile`), separate context and task ids. What stays A2A's job: transport,
discovery, streaming, auth.

Alignment with A2A (implemented in the engine, v1.2):

- **terminal states** — implemented in the engine: after `OK` / `ERR` / `ABORT`
  the `#id` branch is closed (`ThreadLedger`, `E_CLOSED`; CLI `microwire thread`),
  and children `#id.N` are closed with it; new packets go to a new `#id` (or `#id.N`);
- **artifacts by reference by default** — implemented in the engine: `W_INLINE`
  warns on `sum:`/`out:`/`must:`/`no:` over 240 chars and `W_REF` warns on a
  `ref:` without an `@file:`/`@art:`/`@mem:`/`@env:` token (warnings never fail
  `check`); `@art:` links carry big bodies (A2A's `includeArtifacts: false` default);
- **capability passport** — implemented in the engine: `microwire/card.py` turns
  `AgentProfile` (id, tier, max tokens, tables) into a short `SYNC` card packet
  (`profile_to_packet` / `profile_from_packet`) an orchestrator can query instead of guessing;
- **context vs task ids** — implemented in the engine: the `ctx:` field names a
  chain context separately from the task `#id` (validated, `E_CTX`), so retries
  and branches do not lose the link.

### A request and a report

```text
@H v1 orch->ext:legal #t14.2 ASK ^2 ~std
in: @art:policy_draft_v2 (text, 4p)
goal: check 152-fz consent clause presence
out: status(ok|miss) + exact missing fields
max: 120 tok
```

```text
@H v1 sub:lint->orch #t15 OK ^2 ~min
sum: 2 errors, 1 warn
ref: @art:lint_report_42
@tbl[lint:f,l,sev,msg]
a.ts,12,E,unused_var
b.ts,88,E,null_deref
c.ts,4,W,any_type
```

### Direction modes: human in the loop (v1.1)

v1.1 adds an optional direction marker after `~mode` — who is talking to whom:

- `h>m` — human → machine: meaning (`goal`/`must`/`no`/`out`) plus telemetry
  `!u[...]`, `sig:`, `read:`, `tone:`. `quote:` is an optional debug field,
  omitted by the transpiler by default.
- `m>h` — machine → human: short `sum:` and `ref:` links; no human fields.
- `m>m` — machine → machine: plain contract (`in`/`goal`/`out`/`ref`).
- omitted — treated as `m>m`; any other marker is `E_MODE`.

Human fields (`!u[...]`, `quote:`, `sig:`, `read:`, `tone:`) are allowed **only**
in `h>m`, otherwise `E_MODE`. They live in the body, not in the header.

```text
@H u->hermes #t88 TASK ^2 ~std h>m
!u[ang:0,irr:0,sat:92,frz:15]
sig: warm
goal: confirm result matches expectation
tone: warm
out: ack 1line
```

- **`!u[...]` — human-state scales, 0..100.** A measurement, not an
  interpretation: share of caps, density of `!`/`?`, profanity and typos are
  counted by code (deterministic, no LLM). Scales: `ang` (anger), `irr`
  (irritation), `sat` (satisfaction), `frz` (chaos/typos/rush), `urg`
  (urgency). Integers 0..100; a duplicate, an unknown scale or an out-of-range
  value is `E_U`.
- **`sig:` — text signatures** from a closed vocabulary: `caps`, `prof`,
  `typo`, `burst`, `warm` (comma-separated); unknown signature is `E_U`.
  Profanity itself is never carried in the packet — only `sig:prof` plus scales.
- **`quote:` — optional debug quote.** One line of the human's masked raw text
  (up to 240 chars). The transpiler does not emit it by default — raw human
  text is not carried in the packet; enable it explicitly for debugging
  (`include_quote=True` / `--with-quote`).
- **`read:` — transpiler hypothesis** about the human's reaction (one line).
  Marked as a hypothesis; the receiver may override it. The transpiler always
  emits it (model value when valid, otherwise derived from the scales).
- **`tone:` — reply tone directive**, e.g. `no_fluff,action_first`. The
  transpiler keeps only `calm|action_first|no_fluff|warm|hurry` tokens; when
  the model gives none, it is derived from `read:`.

**Rule of understanding.** Understanding the reaction is the receiver's job: it
reads `sig:`, `!u[...]`, `read:`, the meaning fields and its own context and
picks the action and tone. A light transpiler supplies the meaning and the
hypothesis `read:`; code supplies the scales and signatures. The raw human
text stays out of the packet by default.

### Transpiler

`python3 -m microwire transpile` turns a human message into a validated `h>m`
packet: it extracts the meaning instead of copying the human text. Code — not
the model — measures the human state: `!u[...]` scales (`ang`, `irr`, `sat`,
`frz`, `urg`) and `sig:`; the raw quote is an optional debug field. A small
local model (`qwen2.5:0.5b` via ollama) only supplies meaning — `goal`, `out`,
`must`, `no`, `read`, `tone` — and never computes numbers. `goal`, `out`,
`must` and `no` stay in the source language (never translated: Russian input
stays Russian, English stays English); `read` and `tone` are Latin tokens.

A model goal is accepted only when it shares at least one content word with the
input text, so hallucinated goals are rejected. Every model field is sanitized
before it reaches the packet: profanity is masked everywhere (`goal`, `out`,
`must`, `no`, `read`, `tone`); `out` is at most 60 chars and any digit absent
from the input turns it into `ack`; `must`/`no` items are capped at 3 items of
60 chars and dropped unless they share a content word with the input; `read` is
always resolved — a valid non-`neutral`/non-`unclear` value is kept, otherwise
it is derived/overridden deterministically from the scales (`angry`/`hurry`/
`praise`/`neutral`), and `tone` is filtered to the allowed vocabulary or
derived from `read`. If the model is unavailable, returns broken JSON or a
rejected goal, the transpiler falls back to deterministic code: the first
phrase of the source text becomes `goal`, `out: ack`, and `read`/`tone` come
from the scales. `--no-model` forces that offline path; `--with-quote` adds the
masked debug `quote:`; every packet is re-parsed and validated before it is
printed.

```bash
echo "СРОЧНО!!! всё сломалось" | python3 -m microwire transpile \
    --from u --to hermes --id t88 --no-model -
```

### Reverse (`m>h`) and the Hermes harness

`python3 -m microwire m2h FILE.mw` (alias `untranspile`) renders a packet as a
compact Russian line for a human: for `h>m` it is the `goal` plus a `read`/`tone`
hint, e.g. `(тон: злой; ответ: спокойно, по делу) Доделай уже наконец`; other
packets become `Задача #t14.1 от orch к sub:auth, приоритет 1, режим min:
<goal>; вернуть: <out>; нельзя: <no>` with `@tbl` tables as comma-separated
rows. Raw human profanity is never reproduced.

`microwire/harness.py` is the Hermes harness adapter: it recognizes the chat
test prefixes `#мв` / `#mw` (`TEST_PREFIXES`, `is_test_message`,
`strip_prefix`; leading whitespace ok, case-insensitive), `incoming()` turns a
prefixed message into an offline `h>m` packet (or uses a supplied `meaning_fn`
hook), and `packet_to_agent_prompt()` builds a compact agent instruction from a
packet (`goal` + humanized tone hint).

### Wire format in short

- **Header** — `@H [v1] <from>-><to> #<id> <op> ^<prio> ~<mode> [dir]` (`<>` for
  peer-to-peer).
- **Operators** — down: `TASK CTX ABORT`; up: `OK ERR NEED`; sideways: `ASK SYNC`.
- **Priority** — `^1` critical, `^2` normal, `^3` background.
- **Mode** — `~min` for your own strong agent, `~std` for an unknown model,
  `~safe` for a weak one (adds `must:` checklist and `no:` bans).
- **Direction (v1.1)** — optional `h>m`, `m>h`, `m>m` after `~mode`; omitted = `m>m`.
- **Body keys** — `in ctx goal out must no ref sum ask max err`; card keys
  `agent tier tables`; in `h>m` also `sig read tone` and optional debug `quote`;
  unknown keys go to `extras`, they don't break the parser.
- **Tables** — `@tbl[name:col1,col2,...]`; cells split on `,`, escape with
  `\,` `\\` `\n`, CSV quotes supported; field count must match the columns.
- **References** — `@file:<path>[#Lx-y]`, `@art:<id>`, `@mem:<key>`,
  `@env:<VAR>`; recognized only in `in:` and `ref:` (plain text stays plain).
- **Errors** — `E_HEADER | E_TBL | E_MISSING | E_REF | E_SIZE | E_TRUNC | E_MODE | E_U | E_CTX`; `E_CLOSED` in `thread`; warnings `W_INLINE` / `W_REF` never fail `check`.

### Python engine

The `microwire/` package has no dependencies beyond Python 3.9+ stdlib: parser
with fallback, serializer, mode policy, reference resolver, h>m transpiler,
m>h humanizer (`humanize.py`), Hermes harness adapter (`harness.py`) and a CLI.

```bash
git clone https://github.com/ldco/microwire.git
cd microwire

python3 -m microwire check examples/*.mw --root .   # validate packets, exit 0 = ok
python3 -m microwire fmt examples/TASK.mw           # normalize via the serializer
python3 -m unittest discover -s tests -v            # 225 tests
```

Library use:

```python
from microwire import parse, serialize, AgentProfile, choose_mode

result = parse(open("examples/TASK.mw").read())
assert result.ok and not result.used_fallback
print(result.packet.header.op, result.packet.fields["out"])
print(serialize(result.packet))

print(choose_mode(AgentProfile(id="ext:legal", tier="unknown")))  # ~std
```

### Repository layout

```text
docs/SPEC.md            protocol canon, v1.2.1 (single standard, one-line @H=1|f=..|t=..)
docs/SPEC-v1.7-old.md   previous v1.0-v1.7 line (format the engine currently implements)
docs/TZ-engine.md       engine brief (what the implementation must do)
docs/TZ-transpiler.md   transpiler brief (h>m algorithm, prompt, CLI, tests)
microwire/              Python engine: types, parser, serializer, policy, refs, transpile, humanize, harness, cli
tools/bench_tokens.py   token benchmark from docs/BENCH.md (S1-S7)
examples/*.mw           one valid packet per operator; TASK_H2M.mw — h>m packet
tests/                  unittest suite (round-trip, dirty output, refs, policy, cli, direction modes, transpiler, humanize, harness, bench)
logo_readme.svg         README banner
```

### Status

Canon is MW v1.2.1 (`docs/SPEC.md`): one-line packets `@H=1|f=..|t=..|op=TASK|...|@tbl=name(cols)//rows`,
deltas `+`/`~`/`-`, ERR codes `E_PARSE|E_SCHEMA|E_MISSING|E_BUDGET|E_STALE`.
The Python engine and the 225 tests still implement the previous v1.7-old format
(`docs/SPEC-v1.7-old.md`; `check` of a v1.2.1 packet returns `W_FALLBACK`, exit 1) until
the port to v1.2.1 lands. Superseded drafts: `docs/archive/`.

---

## Русский

Microwire заменяет вежливую прозу и JSON-обёртки одним плоским текстовым пакетом:

```text
@H v1 orch->sub:auth #t14.1 TASK ^1 ~min
in: @file:src/auth.ts#L1-120
goal: fix token exp validation
out: diff + 1line root
no: full rewrite
```

Одна строка заголовка задаёт, кто с кем говорит, id задачи, оператор, приоритет и
режим совместимости. Тело — строки `ключ: значение` или таблица `@tbl[...]`.
Большие данные не идут в контекст: они передаются ссылкой (`@file:`, `@art:`,
`@mem:`, `@env:`), которую разрешает рантайм.

### Зачем

- **Меньше токенов, чем JSON и многословный промпт — замерено, не заявлено.** На одном и том же смысле Microwire короче компактного JSON на 9–24% (до 50% против pretty-printed JSON) и на ~23% короче реалистичного русского промпта; против телеграфной прозы — паритет. Пакет `h>m` дороже сырого сообщения — это плата за телеметрию (`!u`). Цифры, метод и токенизаторы: [docs/BENCH.md](docs/BENCH.md).
- **Не ломается от мусора в ответе модели.** Markdown-обёртка снимается, `@H`
  находится после вводной фразы, а свободный текст превращается в fallback-пакет,
  а не в исключение.
- **Предсказуемый отказ.** Пакет, не прошедший проверку, отклоняется целиком с
  кодом ошибки — никогда не разбирается наполовину.
- **Безопасные ссылки.** `@env:` только по allowlist, `@file:` не выходит из корня.

> Экономия токенов зависит от токенизатора и пары моделей: мерьте на своих,
> не верьте множителю на слово.

### Microwire и A2A

Microwire — не конкурент [A2A](https://a2a-protocol.org/) (Agent2Agent, открытый
стандарт под Linux Foundation, v1.0.0), а слой рядом: он живёт внутри сообщения
и рассчитан на то, чтобы идти с A2A вместе. **Microwire идёт с A2A нога в ногу —
в шаг со стандартом, а не отдельно от него.** A2A несёт задачу между системами,
Microwire держит коротким то, что читает модель.

- **A2A** — сетевой и межсистемный контракт: discovery через Agent Card, жизненный
  цикл задачи (`submitted` / `working` / `input-required` / `completed` /
  `failed` / `canceled`), стриминг статусов, артефакты, безопасность поверх
  HTTPS/JSON-RPC/gRPC/REST.
- **Microwire** — плотный текст внутри сообщения: заголовок `@H`, операторы
  `TASK` / `OK` / `NEED` (плюс `CTX ABORT ERR ASK SYNC`), поля
  `in:` / `goal:` / `must:` / `no:` / `out:`, таблицы, маркеры режима
  `~min/~std/~safe`, направления `h>m / m>h / m>m`. Цель — экономия токенов и
  предсказуемость в агентных циклах: то, что модель реально читает и пишет.

Пакет Microwire помещается в A2A `TextPart` с `mediaType: text/x-microwire` или
в `Artifact`, а операторы ложатся на жизненный цикл A2A: `TASK`/`CTX` →
submitted/working, `NEED` → input-required, `OK` + `ref:`/`@art:` → completed +
Artifact, `ERR` → failed, `ABORT` → canceled. В сети его можно объявить
расширением A2A (`AgentCard.extensions`, версионированный URI) — пиры
подключаются через `A2A-Extensions`.

Что берём у A2A (в шаг со стандартом, не против него): терминальное состояние
закрывает задачу, артефакты по ссылке по умолчанию, паспорт возможностей агента
(наш `AgentProfile`), отдельные context и task id. Что остаётся на стороне A2A:
транспорт, discovery, стриминг, auth.

Согласование с A2A (реализовано в движке, v1.2):

- **терминальные состояния** — реализовано в движке: после `OK` / `ERR` / `ABORT`
  ветка `#id` закрыта (`ThreadLedger`, `E_CLOSED`; CLI `microwire thread`), вместе
  с ней закрыты и дочерние `#id.N`; новые пакеты — в новый `#id` (или `#id.N`);
- **артефакты по ссылке по умолчанию** — реализовано в движке: `W_INLINE`
  предупреждает о `sum:`/`out:`/`must:`/`no:` длиннее 240 символов, `W_REF` — о
  `ref:` без токена `@file:`/`@art:`/`@mem:`/`@env:` (предупреждения не валят
  `check`); большие тела несут `@art:`-ссылки (как `includeArtifacts: false` у A2A);
- **паспорт возможностей** — реализовано в движке: `microwire/card.py` превращает
  `AgentProfile` (id, tier, max токенов, таблицы) в короткий `SYNC`-пакет-карту
  (`profile_to_packet` / `profile_from_packet`): оркестратор спрашивает, а не угадывает;
- **context vs task id** — реализовано в движке: поле `ctx:` называет контекст
  цепочки отдельно от `#id` задачи (валидация, `E_CTX`), чтобы ретраи и ветки
  не теряли связку.

### Запрос и отчёт

```text
@H v1 orch->ext:legal #t14.2 ASK ^2 ~std
in: @art:policy_draft_v2 (text, 4p)
goal: check 152-fz consent clause presence
out: status(ok|miss) + exact missing fields
max: 120 tok
```

```text
@H v1 sub:lint->orch #t15 OK ^2 ~min
sum: 2 errors, 1 warn
ref: @art:lint_report_42
@tbl[lint:f,l,sev,msg]
a.ts,12,E,unused_var
b.ts,88,E,null_deref
c.ts,4,W,any_type
```

### Направления: человек в контуре (v1.1)

v1.1 добавляет в заголовок необязательный маркер направления после `~mode` — кто кому пишет:

- `h>m` — человек → машина: смысл (`goal`/`must`/`no`/`out`) плюс телеметрия
  `!u[...]`, `sig:`, `read:`, `tone:`. Поле `quote:` опционально и отладочное:
  транспилятор по умолчанию его не пишет.
- `m>h` — машина → человек: короткий `sum:` и ссылки `ref:`; человеческих полей нет.
- `m>m` — машина → машина: сухой контракт (`in`/`goal`/`out`/`ref`).
- без маркера — трактуется как `m>m`; любой другой маркер — `E_MODE`.

Человеческие поля (`!u[...]`, `quote:`, `sig:`, `read:`, `tone:`) допустимы
**только** при `h>m`, иначе `E_MODE`. Идут в теле пакета, не в заголовке.

```text
@H u->hermes #t88 TASK ^2 ~std h>m
!u[ang:0,irr:0,sat:92,frz:15]
sig: warm
goal: confirm result matches expectation
tone: warm
out: ack 1line
```

- **`!u[...]` — шкалы состояния человека, 0..100.** Измерение, а не
  интерпретация: долю капса, плотность `!`/`?`, мат и опечатки считает код
  (детерминированно, без LLM). Шкалы: `ang` (злость), `irr` (раздражение),
  `sat` (удовлетворение), `frz` (хаос/опечатки/спешка), `urg` (срочность).
  Целые 0..100; дубль, неизвестная шкала или выход из диапазона — `E_U`.
- **`sig:` — сигнатуры текста** из закрытого словаря: `caps`, `prof`, `typo`,
  `burst`, `warm` (через запятую); неизвестная сигнатура — `E_U`. Сам мат в
  пакет не переносится — только `sig:prof` и шкалы.
- **`quote:` — отладочная цитата (опционально).** Одна строка замаскированного
  сырого текста человека (до 240 символов). Транспилятор по умолчанию её не
  пишет — сырой текст человека в пакет не переносится; включается явно
  (`include_quote=True` / `--with-quote`).
- **`read:` — гипотеза транспилятора** о реакции человека (одна строка).
  Помечена как гипотеза: получатель вправе переопределить. Транспилятор пишет
  её всегда (валидное значение модели либо вывод из шкал).
- **`tone:` — директива тона ответа**, например `no_fluff,action_first`.
  Транспилятор пропускает только токены
  `calm|action_first|no_fluff|warm|hurry`; если модель не дала тон, он
  выводится из `read:`.

**Правило понимания.** Понимание реакции — обязанность агента-получателя: он
читает `sig:`, `!u[...]`, `read:`, поля смысла и свой контекст и сам выбирает
действие и тон. Лёгкий транспилятор даёт смысл и гипотезу `read:`, код — шкалы
и сигнатуры. Сырой текст человека по умолчанию в пакет не попадает.

### Транспилятор

`python3 -m microwire transpile` превращает сообщение человека в проверенный
пакет `h>m`: извлекает смысл, а не копирует текст человека. Шкалы состояния
человека `!u[...]` (`ang`, `irr`, `sat`, `frz`, `urg`) и `sig:` считает код, а
не модель; сырая цитата — отладочное поле. Лёгкая локальная модель
(`qwen2.5:0.5b` через ollama) даёт только смысл — `goal`, `out`, `must`, `no`,
`read`, `tone` — и никогда не считает числа. `goal`, `out`, `must` и `no`
остаются на языке исходного текста (без перевода: русский текст — по-русски,
английский — по-английски); `read` и `tone` — латинские токены.

Цель модели принимается, только если делит хотя бы одно содержательное слово
с входным текстом, поэтому выдуманные цели отклоняются. Каждое поле модели
санируется до попадания в пакет: мат маскируется везде (`goal`, `out`, `must`,
`no`, `read`, `tone`); `out` — не длиннее 60 символов, и любая цифра, которой
нет во входном тексте, превращает его в `ack`; элементы `must`/`no` — до 3
пунктов по 60 символов, без общего содержательного слова с входом
выбрасываются; `read:` разрешается всегда — валидное значение не из
`neutral`/`unclear` сохраняется, иначе выводится/согласуется детерминированно
со шкалами (`angry`/`hurry`/`praise`/`neutral`), а `tone` фильтруется по
словарю или выводится из `read`. Если модель недоступна, вернула битый JSON или
отклонённый `goal`, транспилятор переходит на детерминированный fallback:
`goal` — первая фраза текста, `out: ack`, `read`/`tone` из шкал. Флаг
`--no-model` включает этот офлайн-путь принудительно, `--with-quote` добавляет
замаскированное отладочное `quote:`; перед выводом каждый пакет заново
прогоняется через `parse()`.

```bash
echo "СРОЧНО!!! всё сломалось" | python3 -m microwire transpile \
    --from u --to hermes --id t88 --no-model -
```

### Обратный `m>h` и харнесс Hermes

`python3 -m microwire m2h FILE.mw` (алиас `untranspile`) выводит пакет
компактной русской строкой: для `h>m` это `goal` и подсказка `read`/`tone`,
например `(тон: злой; ответ: спокойно, по делу) Доделай уже наконец`; для
остальных пакетов — `Задача #t14.1 от orch к sub:auth, приоритет 1, режим min:
<goal>; вернуть: <out>; нельзя: <no>`, таблицы `@tbl` — строками через
запятую. Сырой мат человека не воспроизводится.

`microwire/harness.py` — адаптер харнесса Hermes: распознаёт тест-префиксы чата
`#мв` / `#mw` (`TEST_PREFIXES`, `is_test_message`, `strip_prefix`; пробелы в
начале ок, регистр не важен), `incoming()` превращает сообщение с префиксом в
офлайн-пакет `h>m` (или использует переданный хук `meaning_fn`), а
`packet_to_agent_prompt()` собирает компактную инструкцию агенту из пакета
(`goal` + очеловеченная подсказка тона).

### Формат коротко

- **Заголовок** — `@H [v1] <from>-><to> #<id> <op> ^<prio> ~<mode> [dir]` (`<>` — пир-ту-пир).
- **Операторы** — вниз: `TASK CTX ABORT`; вверх: `OK ERR NEED`; поперёк: `ASK SYNC`.
- **Приоритет** — `^1` критично, `^2` норма, `^3` фон.
- **Режим** — `~min` для своего сильного агента, `~std` для неизвестной модели,
  `~safe` для слабой (добавляет чек-лист `must:` и запреты `no:`).
- **Направление (v1.1)** — необязательный `h>m`, `m>h`, `m>m` после `~mode`; нет маркера = `m>m`.
- **Ключи тела** — `in ctx goal out must no ref sum ask max err`; ключи карты
  `agent tier tables`; в `h>m` ещё `sig read tone` и опциональное отладочное
  `quote`; неизвестные ключи уходят в `extras` и не ломают парсер.
- **Таблицы** — `@tbl[name:col1,col2,...]`; ячейки через `,`, экранирование
  `\,` `\\` `\n`, поддержаны CSV-кавычки; число полей строки = числу колонок.
- **Ссылки** — `@file:<path>[#Lx-y]`, `@art:<id>`, `@mem:<key>`, `@env:<VAR>`;
  распознаются только в `in:` и `ref:` (в обычном тексте — просто текст).
- **Ошибки** — `E_HEADER | E_TBL | E_MISSING | E_REF | E_SIZE | E_TRUNC | E_MODE | E_U | E_CTX`; `E_CLOSED` в `thread`; предупреждения `W_INLINE` / `W_REF` не валят `check`.

Канон: [`docs/SPEC.md`](docs/SPEC.md) (MW v1.2.1, единый стандарт). Прошлая линия
v1.0–v1.7 (под неё написан нынешний движок): [`docs/SPEC-v1.7-old.md`](docs/SPEC-v1.7-old.md).
ТЗ движка: [`docs/TZ-engine.md`](docs/TZ-engine.md).

### Движок на Python

Пакет `microwire/` без зависимостей, только стандартная библиотека Python 3.9+:
парсер с fallback, сериализатор, политика режимов, резолвер ссылок, транспилятор h>m,
очеловечивание m>h (`humanize.py`), адаптер харнесса Hermes (`harness.py`) и CLI.

```bash
git clone https://github.com/ldco/microwire.git
cd microwire

python3 -m microwire check examples/*.mw --root .   # проверка пакетов, exit 0 = ок
python3 -m microwire fmt examples/TASK.mw           # нормализация сериализатором
python3 -m unittest discover -s tests -v            # 225 тестов
```

Как библиотека:

```python
from microwire import parse, serialize, AgentProfile, choose_mode

result = parse(open("examples/TASK.mw").read())
assert result.ok and not result.used_fallback
print(result.packet.header.op, result.packet.fields["out"])
print(serialize(result.packet))

print(choose_mode(AgentProfile(id="ext:legal", tier="unknown")))  # ~std
```

### Что где лежит

```text
docs/SPEC.md            канон протокола, v1.2.1 (единый стандарт, однострочный @H=1|f=..|t=..)
docs/SPEC-v1.7-old.md   прошлая линия v1.0–v1.7 (формат, который пока реализует движок)
docs/TZ-engine.md       ТЗ движка (что обязан делать)
docs/TZ-transpiler.md   ТЗ транспилятора h>m (алгоритм, промпт, CLI, тесты)
microwire/              движок: types, parser, serializer, policy, refs, transpile, humanize, harness, cli
tools/bench_tokens.py   замер токенов из docs/BENCH.md (S1-S7)
examples/*.mw           по валидному пакету на оператор; TASK_H2M.mw — пакет h>m
tests/                  тесты unittest (round-trip, мусорный вывод, ссылки, политика, cli, направления, транспилятор, humanize, harness, bench)
logo_readme.svg         баннер README
```

### Статус

Канон — MW v1.2.1 (`docs/SPEC.md`): однострочные пакеты `@H=1|f=..|t=..|op=TASK|...|@tbl=имя(кол)//строки`,
дельты `+`/`~`/`-`, коды `E_PARSE|E_SCHEMA|E_MISSING|E_BUDGET|E_STALE`. Движок на Python
и 225 тестов пока на прошлом формате v1.7-old (`docs/SPEC-v1.7-old.md`; `check` пакета
v1.2.1 даёт `W_FALLBACK`, exit 1) — до перевода движка на v1.2.1. Отменённые черновики — `docs/archive/`.

## License / Лицензия

MIT — see [`LICENSE`](LICENSE).
