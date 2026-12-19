<p align="center">
  <img src="logo_readme.svg" width="220" alt="Microwire">
</p>

<h1 align="center">Microwire</h1>

<p align="center"><b>MW v1.3.0</b> (draft — not released yet; released version: <b>1.2.1</b>) — a message contract for LLMs: the result is set in the packet.<br>
Язык сообщений для LLM: результат задан в пакете.<br>
Черновик 1.3.0 ещё не выпущен; выпущенная версия — 1.2.1.</p>

---

## English

Microwire is a flat single-line text language for LLM messages in three directions:
`h>m` (human → machine), `m>m` (agent → agent), `m>h` (machine → human).

**The packet is the whole prompt, and the answer is the contract.** One Microwire packet
carries everything: who sends to whom (`f=`, `t=`), which operator runs (`op=`), the task
(`goal=`), the required shape and language of the answer (`out=`), what is mandatory
(`must=`), what is banned (`no=`), the response budget (`max=`), and what to return on a
broken input (`reply_err=`). No system prompt, no English wrapper, no explanatory
instructions.

**Predictability, not token count.** The point of Microwire is that the result is specified
in the message and can be checked: `python3 -m microwire check` validates a packet before it
is sent, and a packet that breaks the rules is rejected with `op=ERR` only (`E_PARSE`,
`E_SCHEMA`, `E_MISSING`, `E_BUDGET`, `E_STALE`) — no partial parse, no heroic guessing.
Length measurements live in [`docs/BENCH.md`](docs/BENCH.md); they are a by-product, not the
claim.

Canon: [`docs/SPEC.md`](docs/SPEC.md) · version string in `VERSION` and `microwire/types.py`.
**Released spec: 1.2.1. 1.3.0 is the draft in release preparation** — not released; it ships only
when the release gate passes on raw packets. Draft packets use `spec_ver=1.3.0` (the field is optional; any other value → `E_SCHEMA`).

### Header

```text
@H=1|f=<from>|t=<to>|id=<id>|op=<OP>|p=<1..3>|m=<min|std|safe>|d=<m>m|h>m|m>h>
```

- `op` — `TASK CTX ABORT OK ERR NEED ASK SYNC`
- `p` — priority, `3` is highest
- `m` — strictness: `min` strong model · `std` unknown/medium · `safe` weak model (one task plus
  explicit `must`/`no`)
- `d` — direction: `m>m` agent–agent · `h>m` human → machine · `m>h` machine → human

### Wire rules

- **One line, no newlines**: `\n`, `\r\n`, `\r` in the packet → `E_PARSE`.
- **No whitespace in syntax** around `|`, `=`, `;`, `,`, `//`.
- **Quotes**: `"..."` keeps spaces; inside quotes the only escape is doubling `""` → `"`;
  a backslash is an ordinary character and escapes nothing; outside quotes `|` is ALWAYS the
  segment separator (the only exception is `|` inside `enum(...)`); `,` and `//` inside
  quotes are not separators.
- **Failure**: a bad packet returns only `op=ERR` — no partial parse, no heroic guess.

### Fields (only when needed)

`spec_ver` · `in` (`@file:`/`@art:`/`@mem:`; for data over 150–200 tokens a reference is
recommended by the author; `in=` is required with top-level `only_input_data=1`, else
`E_MISSING`) · `goal` (mandatory for `op=TASK`) · `out` · `must` · `no` · `max` · `sum` ·
`ctx`/`ctx_id` · `ttl` · `stop` · `tone` · `lang` · `reply_ok`/`reply_err` · `rules` · `read`/`quote`/`sig` (only in
`h>m`, otherwise `E_SCHEMA`).

- `tone=` — response tone equalizer, allowed in `h>m`, `m>m`, `m>h`: numeric scale over the
  `ang` (anger), `irr` (irritation), `sat` (satisfaction), `frz` (frustration), `urg` (urgency)
  axes 0..100; `axis:integer` comma-separated without
  spaces (e.g. `ang:0,irr:0,sat:60,frz:0,urg:20`); unknown axis, duplicate axis, value outside
  0..100, empty value or spaces → `E_SCHEMA`.
- `lang=` — language of the human answer, allowed in `h>m`, `m>m`, `m>h`: ISO 639-1, exactly
  two lowercase Latin letters (e.g. `ru`, `en`); otherwise `E_SCHEMA`.
- `reply_ok=`/`reply_err=` — quoted ready answer MW packets (response contract in the packet), allowed in `h>m`, `m>m`, `m>h`: copy the line as-is for a valid/invalid input and substitute `<CODE>` and `<MSG>` in `reply_err=`; stored as-is, unclosed quote → `E_PARSE`.
- `rules=` — quoted execution-rules block in code-like notation (`condition -> E_CODE`, separated by `;`), any direction: stored as-is, unclosed quote → `E_PARSE`.

Strictness flags:

- Anti-hallucination: `only_input_data=1` · `no=invent_num;invent_cause;invent_impact;soften` ·
  `tag_if(unverified|partial|unknown)="unverified"`.
- Error and coding contract: `on_invalid=return_ERR_only` · `swap_from_to_on_err=1` ·
  `quote_escape=double_only` · `immutable_deltas=1`.

### Tables and deltas

`@tbl=<name>(<col>[:type],...)//<row1>//<row2>...` — column types `str`, `num`, `bool`,
`enum(A|B|C)`; a row must have exactly as many cells as the header has columns (`E_SCHEMA`).
Once a table is synced (`SYNC`/`CTX`), only deltas travel via `//`: `+R05,...` adds a row,
`~R01.col=val` updates a cell, `-R04` deletes a row; unknown row/column or wrong width →
`E_SCHEMA`; the input table is never mutated.

### Errors (`op=ERR`)

```text
@H=1|f=<to>|t=<from>|id=<id>|op=ERR|p=<p>|m=min|d=m>m|err=<CODE>|msg="<short line>"
```

`f` and `t` are swapped relative to the input; `goal` is dropped.

- `E_PARSE` — newline, unclosed quote, broken header or delimiters
- `E_SCHEMA` — table/delta mismatch (column count, unknown row/column, bad `tone=`/`lang=`, field
  used outside `h>m`)
- `E_MISSING` — a mandatory field is absent (`goal` on `TASK`, `in` with top-level
  `only_input_data=1`)
- `E_BUDGET` — `max=` exceeded
- `E_STALE` — out-of-sync `SYNC`

### A2A compatibility

MW is a payload/status-level fit for [A2A](https://a2a-protocol.org/latest/), not an A2A
implementation: no JSON-RPC server/client, Agent Card, streaming or push; transport, discovery
and Task lifecycle stay on the A2A side.

- The whole packet travels in `TextPart`; `DataPart`/`FilePart` carry binary artifacts and
  LLM-free services.
- `op=` ↔ Task state: `TASK`/`CTX` → started/updated · `OK` → completed (+artifact) · `NEED`/`ASK`
  → input-required · `ABORT` → canceled · `ERR` → failed (`err=E_*`).
- `ctx=`/`ctx_id=` ↔ A2A `contextId`; the `AgentProfile` map (`SYNC` packet, `microwire/card.py`)
  is the agent capability passport; `ThreadLedger` (`microwire/thread.py`) closes branch `#id`
  after `OK`/`ERR`/`ABORT` (`E_CLOSED`).

### Examples

Code task:

```text
@H=1|f=arch|t=coder|id=mw_code_01|op=TASK|p=3|m=std|d=m>m|spec_ver=1.3.0|in=@file:src/auth/session.ts|goal=fix_refresh_token_exp_check|out=code_only:ts_module;no_md_prose_outside_code|must=strict_ts=1;only_input_data=1;on_invalid=return_ERR_only;tag_if(unverified|partial|unknown)="unverified"|no=full_rewrite;half_parse;heroic_guess;invent_num;invent_cause;invent_impact;soften;todos;explain_prose|max=1400t
```

Table task:

```text
@H=1|f=arch|t=motion|id=mw_motion_01|op=TASK|p=2|m=std|d=m>m|spec_ver=1.3.0|in=@art:brand_tokens_v3|goal=animate_logo_lockup_1080x1920_3s|out=keyframes_json;no_md_prose_outside_code|must=fps=30;only_input_data=1;on_invalid=return_ERR_only|no=invent_num;invent_cause;invent_impact;soften;external_assets;heroic_guess|max=1200t|@tbl=scenes(id,t_start,t_end,ease,note)//S01,0,0.8,"cubic-bezier(.2,.7,.2,1)","logo fades in"//S02,0.8,3.0,linear,"wordmark holds"
```

Delta reply:

```text
@H=1|f=motion|t=arch|id=mw_motion_01|op=SYNC|p=2|m=std|d=m>m|immutable_deltas=1|@tbl=scenes//~S02.ease="cubic-bezier(.4,0,.2,1)"//+S03,3.0,3.5,ease-out,"end card"//-S01
```

Error reply:

```text
@H=1|f=coder|t=arch|id=mw_code_01|op=ERR|p=3|m=min|d=m>m|err=E_SCHEMA|msg="row R03 has 2 cells, 3 columns declared"
```

Human input (`h>m`):

```text
@H=1|f=u|t=hermes|id=t88|op=TASK|p=2|m=std|d=h>m|sig=warm|quote="о, молодец, то что надо, спассибо"|goal="confirm result matches expectation"|tone=ang:0,irr:0,sat:60,frz:0,urg:20|lang=ru|out="ack 1line"
```

`quote=` is a masked human quote, allowed in `h>m`; machine directions are ASCII-only.

Landing hero prompt (`m>m`):

```text
@H=1|f=u|t=agent|id=mw-explain-github|op=TASK|p=2|m=std|d=m>m|spec_ver=1.3.0|goal=explain_mw:https://raw.githubusercontent.com/ldco/microwire/master/README.md;read_README+https://raw.githubusercontent.com/ldco/microwire/master/docs/SPEC.md;def+why+limits;if_unreachable:say_cant_open_no_guess|out=htext;no_wire_dump|no=polite;flattery;soften;invent_num;invent_cause;guess_unread|max=350t|tone=ang:45,irr:65,sat:10,frz:15,urg:30|lang=ru
```

Explain-Microwire prompt shown on the landing hero: one packet, 10 answer locales via `lang=` (ru en fr de es ja ko zh he ar); lang= sets the human answer language.

### Repository

- [`docs/SPEC.md`](docs/SPEC.md) — canon (MW v1.3.0). Also `docs/TZ-engine.md`,
  `docs/TZ-transpiler.md`, `docs/ROADMAP.md`, `docs/BENCH.md`; `docs/SPEC-v1.7-old.md` and
  `docs/archive/` — superseded material.
- `microwire/` — Python engine (stdlib only): `parser`, `types`, `serializer`, `policy`,
  `refs`, `transpile`, `humanize`, `card`, `thread`, `harness`, `cli`.
  `python3 -m unittest discover -s tests`; `python3 -m microwire check examples/*.mw`.
- `examples/` — sample packets (`TASK`, `OK`, `ERR`, `ASK`, `NEED`, `CTX`, `SYNC`, `ABORT`,
  `TASK_H2M`).
- `bench/openrouter/` — standalone zero-dependency Node 26 harness: runs packets against
  OpenRouter (or the offline mock), audits replies by rule ids, and builds the MW v1.3.0
  release gate (`gates.v130.json`, `--gate`, `--runs-per-case >= 2`). Comprehension is measured
  on the raw packet only: `--prompt raw` sends the packet text alone, with no system message and
  no wrapper.
- `tools/bench_tokens.py` — token length measurements (historical; not a product claim).

### Status

**Released spec: MW v1.2.1.** MW v1.3.0 is an unreleased draft; its release gate is
`bench/openrouter/gates.v130.json` and stays red until its thresholds are met on raw packets
(`--prompt core` = `docs/CORE.md` + one raw packet, no wrapper).

Gate design: 12 models in two tiers (tier1 — 6, tier2 — 6), 22 cases — 15 `protocol`
(validate a packet, answer `reply_ok`/`reply_err` or `op=ERR`), 3 `code`
(`out=code_only:ts_module`, type-checked with `tsc`), 4 `text` (`out=text:sections`, section
lines only), 2 runs per case → 528 requests. Tier1 thresholds: all pass ≥ 0.95, `err_exact`
1.0, leaks 0, invented 0, unverified tags ≥ 0.95, `tsc_pass` 1.0; code pass 1.0; text pass
0.95. Tier2: pass ≥ 0.8, `err_exact` ≥ 0.85, leaks/inventions ≤ 0.05, tags ≥ 0.85, `tsc` ≥ 0.85.

Latest gate run (19.12.2026, `--prompt core`, cheap roster): **FAIL** — tier1 `protocol`
pass 0.922 (`err_exact` 0.958), `code` 0.556, `text` 0.646. The run is not a clean
measurement: 118 of 528 requests were rejected by OpenRouter with HTTP 402 (credit hold for
`max_tokens × completion price` on in-flight requests); balance at the end $0.21. Per-model
tier1: `openai/gpt-6.1-terra` 1.00 (44/44); `deepseek/deepseek-v4.1-flash` 0.91;
`openai/gpt-6-luna-pro` 0.89; `qwen/qwen3.7-plus` 0.84; `moonshotai/kimi-k3.1-pro` 0.73
(9/44 — HTTP 402); `z-ai/glm-5.3` 0.57 (16 empty responses: reasoning consumes `max_tokens`).

Draft changes driven by the runs:
- `docs/CORE.md` ROLE dispatch: validate ONLY packets carrying `reply_ok=` / `reply_err=` /
  `out=mw_line:OK|ERR`; otherwise execute `goal` per `out=`/`must=`/`no=`. Effect: tier1
  `protocol` 0.483 → 0.922, `text` 0 → 0.854, `CODE_ONLY` findings 192 → 49, unexpected
  `ERR` 24 → 3, `TAG_UNVERIFIED` 10 → 0.
- `docs/CORE.md` EXEC block: raw field splitting (a splitter returns top-level segments
  unchanged; doubled quotes are not unescaped there), text without invented numbers or
  causes, `tag_if` immediately after each unverified mention, validation edge cases
  (`only_input_data` with `@tbl`, quoted table cells), `code_only:ts_module` must compile
  under `tsc --noEmit --strict`.
- `bench/openrouter`: per-model `"reasoning": "default"` override (`GateConfig.modelReasoning`,
  `reasoningByModel`, CLI wiring, tests) for endpoints that reject `reasoning: false`.
- Cheaper roster: removed `claude-sonnet-5.5` ($2/$10 per 1M), `gemini-4-hydrogen`
  ($1.5/$7.5), `gemini-3.8-flash` ($0.825/$4.125); added `gpt-6-luna-pro`, `qwen3.7-plus`,
  `glm-5.3-flash`. Estimated full-run cost ~$0.58 vs ~$2.1.

What the gate shows about models:
1. LLMs normalise literals instead of preserving them: unescaping doubled quotes in a
   splitter (`deepseek`, `glm-5.3`), stripping quotes (`sum="ok"` → `sum=ok`, `qwen3.7-plus`),
   repairing an invalid packet instead of answering `op=ERR` (`kimi`, `luna-pro`, `deepseek`).
   Literal semantics must be anchored with examples.
2. Reasoning-mandatory models (`glm-5.3`, `sonnet`, `gemini-4-hydrogen`) spend `max_tokens` on
   reasoning: empty responses at 1600–2000 tokens; at 8000 tokens `glm-5.3` burned 170k
   completion tokens in a single run.
3. OpenRouter holds `max_tokens × completion price` per in-flight request; with balance below
   ~3× run cost and large `max_tokens`, the provider replies HTTP 402 (73 and 118 of 528 in
   two runs; $4.54 spent across two runs on 19.12).
4. Cost is not accuracy: `gpt-6.1-terra` — 1.00 at ~$0.18/run; `glm-5.3` — 0.57 at ~$0.12/run.
   `err_exact = 1.0` across 6 heterogeneous models is a ceiling: models score 0.84–1.00, and
   one model below the line fails the tier.

Next: top up OpenRouter, drop `glm-5.3` from tier1, reconcile the exactness thresholds
(100% is not reachable across heterogeneous models), one clean run → tag MW v1.3.0;
then ROADMAP: live test mode.

---

## Русский

Microwire — плоский однострочный текстовый язык для сообщений LLM в трёх направлениях:
`h>m` (человек → машина), `m>m` (агент → агент), `m>h` (машина → человек).

**Пакет — это весь промпт, а ответ — контракт.** В одной строке Microwire собрано всё: кто
отправитель и получатель (`f=`, `t=`), какой оператор (`op=`), задача (`goal=`), требуемый
формат и язык ответа (`out=`), что обязательно (`must=`), что запрещено (`no=`), бюджет
ответа (`max=`) и что вернуть на битый вход (`reply_err=`). Ни системного промпта, ни
английской обёртки, ни пояснений.

**Предсказуемость результата, а не экономия токенов.** Смысл Microwire в том, что результат
задан в сообщении и его можно проверить: `python3 -m microwire check` проверяет пакет до
отправки; нарушивший правила пакет отклоняется как `op=ERR` (`E_PARSE`, `E_SCHEMA`,
`E_MISSING`, `E_BUDGET`, `E_STALE`) — без частичного разбора и «героических догадок».
Замеры длины лежат в [`docs/BENCH.md`](docs/BENCH.md) — это побочный факт, не заявление
продукта.

Канон: [`docs/SPEC.md`](docs/SPEC.md) · строка версии — в `VERSION` и `microwire/types.py`.
Выпущенная спецификация — **1.2.1**; **1.3.0** — черновик в подготовке к релизу (не выпущена,
выйдет после гейта на сыром пакете); в черновике `spec_ver=1.3.0` (поле опционально; любое иное значение → `E_SCHEMA`).

Заголовок, синтаксис, поля, таблицы, дельты и коды ошибок — как в английской части: одна
строка без переносов; разделители `| = ; , //`; кавычки `"...": единственное экранирование — удвоение "" (→ "), бэкслэш — обычный символ; | вне кавычек всегда разделитель (единственное исключение — внутри enum(...))`; `tone=` и `lang=` разрешены в `h>m`, `m>m`, `m>h`
(`tone=` — числовая шкала-эквалайзер по осям `ang`, `irr`, `sat`, `frz`, `urg` 0..100, нотация `ось:число`; незнакомая ось/дубль/вне 0..100 → `E_SCHEMA`; `lang=` — ISO 639-1, две
строчные латинские буквы); `reply_ok=`/`reply_err=` — готовые ответные MW-пакеты в кавычках (валидный/невалидный вход, в `reply_err=` плейсхолдеры `<CODE>` и `<MSG>`), любое направление, незакрытая кавычка → `E_PARSE`; `rules=` — свод правил исполнения в code-like нотации (`условие -> E_КОД` через `;`) в кавычках, любое направление, незакрытая кавычка → `E_PARSE`;
`read=`/`quote=`/`sig=` — только в `h>m`.
`quote=` — замаскированная цитата человека, допустима в h>m; машинные направления — только ASCII.
Коды ошибок: `E_PARSE`, `E_SCHEMA`, `E_MISSING`, `E_BUDGET`, `E_STALE`.

### Примеры

Промпт с лендинга (`m>m`):

```text
@H=1|f=u|t=agent|id=mw-explain-github|op=TASK|p=2|m=std|d=m>m|spec_ver=1.3.0|goal=explain_mw:https://raw.githubusercontent.com/ldco/microwire/master/README.md;read_README+https://raw.githubusercontent.com/ldco/microwire/master/docs/SPEC.md;def+why+limits;if_unreachable:say_cant_open_no_guess|out=htext;no_wire_dump|no=polite;flattery;soften;invent_num;invent_cause;guess_unread|max=350t|tone=ang:45,irr:65,sat:10,frz:15,urg:30|lang=ru
```

Explain-Microwire prompt shown on the landing hero: один пакет, 10 языков ответа через `lang=` (ru en fr de es ja ko zh he ar); lang= задаёт язык человеческого ответа.

Совместимость с [A2A](https://a2a-protocol.org/latest/) — на уровне payload/статуса, не
реализация транспорта: пакет едет в `TextPart`, `op=` маппится на состояние Task, `ctx=`/
`ctx_id=` — на `contextId`; JSON-RPC, Agent Card, streaming/push отсутствуют.

Состав репозитория — как в английской части; движок `microwire/` (Python, stdlib), тесты
`tests/`, примеры `examples/`, бенч и гейт v1.3.0 — `bench/openrouter/`. Статус: **выпущена
1.2.1**; 1.3.0 — черновик, гейт `bench/openrouter/gates.v130.json` красный, пока пороги не
взяты на сыром пакете. Устройство гейта: 12 моделей (tier1 — 6, tier2 — 6), 22 кейса
(15 protocol, 3 code `out=code_only:ts_module` с проверкой `tsc`, 4 text), 2 прогона на кейс
→ 528 запросов; порог tier1: pass ≥ 0.95, `err_exact` 1.0, утечки 0, выдумки 0, теги ≥ 0.95,
`tsc` 1.0; tier2 — мягче. Последний прогон (19.12.2026, дешёвый состав): FAIL — protocol
0.922 (`err_exact` 0.958), code 0.556, text 0.646; 118 из 528 запросов отбиты OpenRouter с
HTTP 402 (резерв `max_tokens × цена`), баланс на конце $0.21; по моделям tier1: terra 1.00
(44/44), deepseek 0.91, luna-pro 0.89, qwen3.7-plus 0.84, kimi 0.73 (9/44 — 402), glm-5.3
0.57 (16 пустых — reasoning съедает лимит). Что дал прогон: (1) ROLE-диспетчер в CORE —
валидировать только пакеты с `reply_ok`/`reply_err`/`out=mw_line:OK|ERR`, иначе исполнять
`goal`: protocol 0.483 → 0.922, text 0 → 0.854, CODE_ONLY 192 → 49; (2) EXEC-блок CORE —
сырые сегменты сплиттера, цифры и причины только из пакета, тег у каждого упоминания, края
валидации, `tsc --strict`; (3) per-model `reasoning: default` в bench; (4) дешёвый состав:
убраны sonnet-5.5, gemini-4-hydrogen, gemini-3.8-flash, добавлены gpt-6-luna-pro,
qwen3.7-plus, glm-5.3-flash — прогон ~$0.58 вместо ~$2.1. Наблюдения: LLM нормализуют
литералы (снимают кавычки, разэкранируют `""`) вместо буквального чтения; reasoning-модели
дают пустые ответы при лимите 1600–2000; OpenRouter резервирует `max_tokens × цена` за
in-flight — при балансе меньше ~3× цены прогона идёт шквал 402. Дальше: пополнить
OpenRouter, убрать glm-5.3 из tier1, сверить пороги точности (100% на разнородных моделях
не достигается), один чистый прогон → тег 1.3.0; затем по ROADMAP — живой тест-режим.

## License / Лицензия

MIT — see [`LICENSE`](LICENSE).
