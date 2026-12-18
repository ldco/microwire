<p align="center">
  <img src="logo_readme.svg" width="220" alt="Microwire">
</p>

<h1 align="center">Microwire</h1>

<p align="center"><b>MW v1.2.1</b> — a structured working language for LLMs.<br>
Структурированный рабочий язык для LLM.</p>

---

## English

Microwire is a flat single-line text protocol for three-way exchange: `h>m` (human → machine;
transpiler input), `m>m` (agent → agent), and `m>h` (machine → human; answer rendered for a
human) — code generation, motion graphics, specs, agent pipelines. It replaces ambiguous,
emotional prose and heroic guessing with a strict contract: input, output shape, bans, error
contract. Token economy follows from the format; it is not the point.

Canon: [`docs/SPEC.md`](docs/SPEC.md) · MW v1.2.1, single standard, no profiles.

### Wire rules

- **One line, no newlines** (`\n`, `\r\n`, `\r` → `E_PARSE`); no whitespace in syntax around
  `|`, `=`, `;`, `,`, `//`.
- **Delimiters:** `|` fields · `=` key=value · `;` items in `out`/`must`/`no` · `,` table cells ·
  `//` table rows and deltas.
- **Quotes:** `"..."` keep spaces; inside, both `\"` and `""` escape a quote; `|`, `,`, `//` do
  not split the line.
- **Failure:** `half_parse` and `heroic_guess` are forbidden; a bad packet returns only `op=ERR`.

```text
@H=1|f=<from>|t=<to>|id=<id>|op=<OP>|p=<1..3>|m=<min|std|safe>|d=<m>m|h>m|m>h>
```

- `op` — `TASK CTX ABORT OK ERR NEED ASK SYNC`; `p` — priority, `3` is highest.
- `m` — strictness: `min` strong model, `std` unknown/medium, `safe` weak (one task + explicit `must`/`no`).
- `d` — direction: `m>m` agent–agent · `h>m` human → machine (transpiler input) · `m>h` machine → human (answer to human; packet carries response format in `out=` and tone in `read=`/`tone=` for `h>m`).

Optional fields (only when needed): `spec_ver`, `in` (`@file:`/`@art:`/`@mem:`, required for data
over 150–200 tokens), `goal` (mandatory for `TASK`), `out`, `must`, `no`, `max`, `sum`,
`ctx`/`ctx_id`, `ttl`, `stop`.

Anti-hallucination: `only_input_data=1`; `no=invent_num;invent_cause;invent_impact;soften`;
`tag_if(unverified|partial|unknown)="не подтверждено"`; `on_invalid=return_ERR_only`;
`quote_escape=backslash_and_double`; `immutable_deltas=1`.

### Tables, deltas, errors

`@tbl=<name>(<col>[:type],...)//<row1>//<row2>...` — types `str`, `num`, `bool`, `enum(A|B|C)`;
cell count must equal column count (`E_SCHEMA`). After `SYNC`/`CTX` only deltas travel via `//`:
`+R05,...` add row, `~R01.col=val` update cell, `-R04` delete row; unknown row/column →
`E_SCHEMA`; input table is never mutated.

ERR packet swaps `f`/`t` and drops `goal`:
`@H=1|f=<to>|t=<from>|id=<id>|op=ERR|p=<p>|m=min|d=m>m|err=<CODE>|msg="<short line>"`.
Codes: `E_PARSE` (newline, unclosed quote, broken header/delimiters), `E_SCHEMA` (table/delta),
`E_MISSING` (no `goal` on `TASK`, no `in`), `E_BUDGET` (`max` exceeded), `E_STALE` (out-of-sync `SYNC`).

### A2A compatibility

MW is a payload/status-level fit for [A2A](https://a2a-protocol.org/latest/), not an A2A
implementation: no JSON-RPC server/client, Agent Card, streaming or push; transport, discovery
and Task lifecycle stay on the A2A side.

- (a) The whole packet travels in `TextPart`; `DataPart`/`FilePart` carry binary artifacts and LLM-free services.
- (b) `op=` ↔ Task state: `TASK`/`CTX` → started/updated · `OK` → completed (+artifact) · `NEED`/`ASK` → input-required · `ABORT` → canceled · `ERR` → failed (`err=E_*`).
- (c) `ctx=`/`ctx_id=` — A2A session `contextId`; the `AgentProfile` map (`SYNC` packet, `microwire/card.py`) is the agent capability passport; terminal states (`E_CLOSED`, `ThreadLedger`, `microwire/thread.py`) close branch `#id` after OK/ERR/ABORT.

### Examples

Code task:

```text
@H=1|f=arch|t=coder|id=mw_code_01|op=TASK|p=3|m=std|d=m>m|spec_ver=1.2.1|in=@file:src/auth/session.ts|goal=fix_refresh_token_exp_check|out=code_only:ts_module;no_md_prose_outside_code|must=strict_ts=1;only_input_data=1;on_invalid=return_ERR_only;tag_if(unverified|partial|unknown)="не подтверждено"|no=full_rewrite;half_parse;heroic_guess;invent_num;invent_cause;invent_impact;soften;todos;explain_prose|max=1400t
```

Motion graphics task:

```text
@H=1|f=arch|t=motion|id=mw_motion_01|op=TASK|p=2|m=std|d=m>m|spec_ver=1.2.1|in=@art:brand_tokens_v3|goal=animate_logo_lockup_1080x1920_3s|out=keyframes_json;no_md_prose_outside_code|must=fps=30;only_input_data=1;on_invalid=return_ERR_only|no=invent_num;invent_cause;invent_impact;soften;external_assets;heroic_guess|max=1200t|@tbl=scenes(id,t_start,t_end,ease,note)//S01,0,0.8,"cubic-bezier(.2,.7,.2,1)","logo fades in"//S02,0.8,3.0,linear,"wordmark holds"
```

Delta reply:

```text
@H=1|f=motion|t=arch|id=mw_motion_01|op=SYNC|p=2|m=std|d=m>m|immutable_deltas=1|@tbl=scenes//~S02.ease="cubic-bezier(.4,0,.2,1)"//+S03,3.0,3.5,ease-out,"end card"//-S01
```

Error reply:

```text
@H=1|f=coder|t=arch|id=mw_code_01|op=ERR|p=3|m=min|d=m>m|err=E_SCHEMA|msg="row R03 has 2 cells, 3 columns declared"
```

### Repository

- [`docs/SPEC.md`](docs/SPEC.md) — canon MW v1.2.1; [`docs/SPEC-v1.7-old.md`](docs/SPEC-v1.7-old.md) — superseded line; `docs/archive/` — old drafts; `docs/BENCH.md` — token measurements.
- `microwire/` — Python engine; `tests/` — unittest suite; `examples/` — sample packets.
- Status: port of the engine from the previous multiline format to MW v1.2.1 is in progress
  (current `check` returns `W_FALLBACK` on v1.2.1 packets).

---

## Русский

Microwire — плоский однострочный протокол для обмена в трёх направлениях: `h>m` (человек → машина, вход транспилятора), `m>m` (агент–агент) и `m>h` (машина → человек, ответ человеку): генерация кода, motion
graphics, спецификации, агентные пайплайны. `out=` задаёт формат, язык и структуру выхода; пакеты `h>m` несут human-поля `read=`/`tone=` (реакция `read` и директивы тона). Заменяет размытую прозу и «героические догадки»
жёстким контрактом (вход, формат выхода, запреты, контракт ошибки); экономия токенов — следствие,
не цель. Канон: [`docs/SPEC.md`](docs/SPEC.md) (MW v1.2.1, единый стандарт).

Синтаксис и поля — как выше: одна строка без переносов; разделители `| = ; , //`; кавычки `"..."`
с экранированием `\"` и `""` (разделители внутри кавычек не режут строку); `half_parse` и
`heroic_guess` запрещены, невалидный пакет возвращает только `op=ERR` с обменом `f`/`t` и кодами
`E_PARSE`, `E_SCHEMA`, `E_MISSING`, `E_BUDGET`, `E_STALE`. Таблицы `@tbl=имя(кол:тип,...)//строки...`
с дельтами `+`/`~`/`-` (`immutable_deltas=1`). Флаги анти-галлюцинаций: `only_input_data=1`,
`no=invent_num;invent_cause;invent_impact;soften`, `tag_if(unverified|partial|unknown)="не подтверждено"`.

### Совместимость с A2A

MW — совместимость на уровне payload/статуса для [A2A](https://a2a-protocol.org/latest/), а не
реализация A2A: нет JSON-RPC сервера/клиента, Agent Card, streaming/push; транспорт, discovery
и жизненный цикл Task — на стороне A2A.

- (a) Пакет целиком едет в `TextPart`; `DataPart`/`FilePart` — бинарные артефакты и сервисы без LLM.
- (b) `op=` ↔ состояние Task: `TASK`/`CTX` → started/updated · `OK` → completed (+artifact) · `NEED`/`ASK` → input-required · `ABORT` → canceled · `ERR` → failed (`err=E_*`).
- (c) `ctx=`/`ctx_id=` — `contextId` сессии A2A; `AgentProfile`-карта (`SYNC`-пакет, `microwire/card.py`) — паспорт возможностей агента; терминальные состояния (`E_CLOSED`, `ThreadLedger`, `microwire/thread.py`) закрывают ветку `#id` после OK/ERR/ABORT.

Примеры пакетов (код, motion graphics, дельта, ошибка) — в английской части; они валидны в обеих
локалях. Движок: `microwire/` (Python, `check`/`fmt`), тесты `tests/`, примеры `examples/`; перевод
движка на MW v1.2.1 в работе. Старый формат — `docs/SPEC-v1.7-old.md`, черновики — `docs/archive/`.

## License / Лицензия

MIT — see [`LICENSE`](LICENSE).
