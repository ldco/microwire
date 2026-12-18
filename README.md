<p align="center">
  <img src="logo_readme.svg" width="220" alt="Microwire">
</p>

<h1 align="center">Microwire</h1>

<p align="center"><b>MW v1.3.0</b> (draft — not released yet; released version: <b>1.2.1</b>) — a working language for LLMs.<br>
Рабочий язык для LLM.<br>
Черновик 1.3.0 ещё не выпущен; выпущенная версия — 1.2.1.</p>

---

## English

Microwire is a flat single-line text language for LLM messages in three directions:
`h>m` (human → machine), `m>m` (agent → agent), `m>h` (machine → human).

**The packet is the prompt.** A model receives exactly one Microwire packet — no system
prompt, no English wrapper, no explanatory instructions — reads it as code and executes it:
`goal=` is the task, `out=` is the required output shape and language, `must=` and `no=` are
the contract and the bans, `max=` is the response budget. A packet that breaks the rules is
answered with `op=ERR` only: no partial parse, no heroic guessing.

Canon: [`docs/SPEC.md`](docs/SPEC.md) · version string in `VERSION` and `microwire/types.py`.
**Released spec: 1.2.1. 1.3.0 is the draft in release preparation** — not released; it ships only
when the release gate passes on raw packets. Draft packets use `spec_ver=1.3.0`; `spec_ver=1.2.1`
stays accepted.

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
  axes 0..100 (same axes as the `h>m` `human=` scales); `axis:integer` comma-separated without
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
@H=1|f=u|t=agent|id=mw-explain-github|op=TASK|p=2|m=std|d=m>m|spec_ver=1.3.0|goal="Open https://github.com/ldco/microwire, read the README and docs/SPEC.md, then explain Microwire to a human who has never heard of it: what problem it solves, how one flat packet is built, why the wire is strict and ASCII-only, and what the op=ERR contract guarantees. Be rude and mocking: talk down to the reader, sneer at yet another protocol, no politeness, no flattery, no praise for the project"|out="plain text only; no wire dump; answer in the language from lang="|no=polite;flattery;soften;invent_num;invent_cause;wire_dump|max=350t|tone=ang:45,irr:65,sat:10,frz:15,urg:30|lang=ru
```

Explain-Microwire prompt shown on the landing hero: one packet, 10 answer locales via language= (ru en fr de es ja ko zh he ar); lang= sets the human answer language.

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
- `tools/bench_tokens.py` — token measurements.

### Status

**Released spec: MW v1.2.1.** MW v1.3.0 is an unreleased draft in preparation: its release gate
is defined in `bench/openrouter/gates.v130.json` and stays red until the thresholds are met on
raw packets; 1.3.0 ships only after that. The last full release-gate run (18.12.2026,
`--prompt core` + `packet`, 12 models) was FAIL with 8 blockers; the gate remains red.

---

## Русский

Microwire — плоский однострочный текстовый язык для сообщений LLM в трёх направлениях:
`h>m` (человек → машина), `m>m` (агент → агент), `m>h` (машина → человек).

**Пакет — это и есть промпт.** Модель получает ровно один пакет Microwire — без системного
промпта, без английской обёртки, без пояснительных инструкций — читает его как код и
исполняет: `goal=` — задача, `out=` — требуемый формат и язык ответа, `must=` и `no=` —
контракт и запреты, `max=` — бюджет ответа. Нарушенный пакет отклоняется: возвращается только
`op=ERR`, без частичного разбора и «героических догадок».

Канон: [`docs/SPEC.md`](docs/SPEC.md) · строка версии — в `VERSION` и `microwire/types.py`.
Выпущенная спецификация — **1.2.1**; **1.3.0** — черновик в подготовке к релизу (не выпущена,
выйдет после гейта на сыром пакете); в черновике `spec_ver=1.3.0`, `spec_ver=1.2.1` ещё
принимается.

Заголовок, синтаксис, поля, таблицы, дельты и коды ошибок — как в английской части: одна
строка без переносов; разделители `| = ; , //`; кавычки `"...": единственное экранирование — удвоение "" (→ "), бэкслэш — обычный символ; | вне кавычек всегда разделитель (единственное исключение — внутри enum(...))`; `tone=` и `lang=` разрешены в `h>m`, `m>m`, `m>h`
(`tone=` — числовая шкала-эквалайзер по осям `ang`, `irr`, `sat`, `frz`, `urg` 0..100, нотация
как у `human=`; незнакомая ось/дубль/вне 0..100 → `E_SCHEMA`; `lang=` — ISO 639-1, две
строчные латинские буквы); `reply_ok=`/`reply_err=` — готовые ответные MW-пакеты в кавычках (валидный/невалидный вход, в `reply_err=` плейсхолдеры `<CODE>` и `<MSG>`), любое направление, незакрытая кавычка → `E_PARSE`; `rules=` — свод правил исполнения в code-like нотации (`условие -> E_КОД` через `;`) в кавычках, любое направление, незакрытая кавычка → `E_PARSE`;
`read=`/`quote=`/`sig=` — только в `h>m`.
`quote=` — замаскированная цитата человека, допустима в h>m; машинные направления — только ASCII.
Коды ошибок: `E_PARSE`, `E_SCHEMA`, `E_MISSING`, `E_BUDGET`, `E_STALE`.

### Примеры

Промпт с лендинга (`m>m`):

```text
@H=1|f=u|t=agent|id=mw-explain-github|op=TASK|p=2|m=std|d=m>m|spec_ver=1.3.0|goal="Open https://github.com/ldco/microwire, read the README and docs/SPEC.md, then explain Microwire to a human who has never heard of it: what problem it solves, how one flat packet is built, why the wire is strict and ASCII-only, and what the op=ERR contract guarantees. Be rude and mocking: talk down to the reader, sneer at yet another protocol, no politeness, no flattery, no praise for the project"|out="plain text only; no wire dump; answer in the language from lang="|no=polite;flattery;soften;invent_num;invent_cause;wire_dump|max=350t|tone=ang:45,irr:65,sat:10,frz:15,urg:30|lang=ru
```

Explain-Microwire prompt shown on the landing hero: один пакет, 10 языков ответа через language= (ru en fr de es ja ko zh he ar); lang= задаёт язык человеческого ответа.

Совместимость с [A2A](https://a2a-protocol.org/latest/) — на уровне payload/статуса, не
реализация транспорта: пакет едет в `TextPart`, `op=` маппится на состояние Task, `ctx=`/
`ctx_id=` — на `contextId`; JSON-RPC, Agent Card, streaming/push отсутствуют.

Состав репозитория — как в английской части; движок `microwire/` (Python, stdlib), тесты
`tests/`, примеры `examples/`, бенч и гейт v1.3.0 — `bench/openrouter/`. Статус: **выпущена 1.2.1**;
1.3.0 — черновик, гейт `bench/openrouter/gates.v130.json` красный, пока пороги не взяты на
сыром пакете. Последний полный прогон релизного гейта (18.12.2026, `--prompt core` + `packet`,
12 моделей) — FAIL, 8 блокеров; гейт остаётся красным.

## License / Лицензия

MIT — see [`LICENSE`](LICENSE).
