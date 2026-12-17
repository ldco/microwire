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

- **Fewer tokens on long chains.** Single-character markers (`@ # ^ ~`), short
  English keys and comma tables instead of prose or repeated JSON keys.
- **Survives messy model output.** Markdown fences are stripped, `@H` is found
  after an intro line, and free text becomes a fallback packet instead of an error.
- **Predictable failure.** A packet that fails validation is rejected as a whole
  with an error code — never half-parsed.
- **Safe references.** `@env:` only by allowlist, `@file:` never leaves the root.

> Token savings depend on the tokenizer and the model pair: measure on yours
> instead of trusting a multiplier.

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

### Wire format in short

- **Header** — `@H [v1] <from>-><to> #<id> <op> ^<prio> ~<mode>` (`<>` for peer-to-peer).
- **Operators** — down: `TASK CTX ABORT`; up: `OK ERR NEED`; sideways: `ASK SYNC`.
- **Priority** — `^1` critical, `^2` normal, `^3` background.
- **Mode** — `~min` for your own strong agent, `~std` for an unknown model,
  `~safe` for a weak one (adds `must:` checklist and `no:` bans).
- **Body keys** — `in goal out must no ref sum ask max err`; unknown keys go to
  `extras`, they don't break the parser.
- **Tables** — `@tbl[name:col1,col2,...]`; cells split on `,`, escape with
  `\,` `\\` `\n`, CSV quotes supported; field count must match the columns.
- **References** — `@file:<path>[#Lx-y]`, `@art:<id>`, `@mem:<key>`,
  `@env:<VAR>`; recognized only in `in:` and `ref:` (plain text stays plain).
- **Errors** — `E_HEADER | E_TBL | E_MISSING | E_REF | E_SIZE | E_TRUNC`.

### Python engine

The `microwire/` package has no dependencies beyond Python 3.9+ stdlib: parser
with fallback, serializer, mode policy, reference resolver and a CLI validator.

```bash
git clone https://github.com/ldco/microwire.git
cd microwire

python3 -m microwire check examples/*.mw --root .   # validate packets, exit 0 = ok
python3 -m microwire fmt examples/TASK.mw           # normalize via the serializer
python3 -m unittest discover -s tests -v            # 59 tests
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
SPEC.md                 protocol canon, v1
docs/TZ-engine.md       engine brief (what the implementation must do)
microwire/              Python engine: types, parser, serializer, policy, refs, cli
examples/*.mw           one valid packet per operator
tests/                  unittest suite (round-trip, dirty output, refs, policy, cli)
logo_readme.svg         README banner
```

### Status

v1 draft canon. The wire format is small enough to read in one sitting; changes
come through PRs and are recorded in the `Изменения` section of `SPEC.md`.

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

- **Меньше токенов на длинных цепочках.** Односимвольные маркеры (`@ # ^ ~`),
  короткие английские ключи и таблицы через запятую вместо прозы и повторяющихся
  JSON-ключей.
- **Не ломается от мусора в ответе модели.** Markdown-обёртка снимается, `@H`
  находится после вводной фразы, а свободный текст превращается в fallback-пакет,
  а не в исключение.
- **Предсказуемый отказ.** Пакет, не прошедший проверку, отклоняется целиком с
  кодом ошибки — никогда не разбирается наполовину.
- **Безопасные ссылки.** `@env:` только по allowlist, `@file:` не выходит из корня.

> Экономия токенов зависит от токенизатора и пары моделей: мерьте на своих,
> не верьте множителю на слово.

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

### Формат коротко

- **Заголовок** — `@H [v1] <from>-><to> #<id> <op> ^<prio> ~<mode>` (`<>` — пир-ту-пир).
- **Операторы** — вниз: `TASK CTX ABORT`; вверх: `OK ERR NEED`; поперёк: `ASK SYNC`.
- **Приоритет** — `^1` критично, `^2` норма, `^3` фон.
- **Режим** — `~min` для своего сильного агента, `~std` для неизвестной модели,
  `~safe` для слабой (добавляет чек-лист `must:` и запреты `no:`).
- **Ключи тела** — `in goal out must no ref sum ask max err`; неизвестные ключи
  уходят в `extras` и не ломают парсер.
- **Таблицы** — `@tbl[name:col1,col2,...]`; ячейки через `,`, экранирование
  `\,` `\\` `\n`, поддержаны CSV-кавычки; число полей строки = числу колонок.
- **Ссылки** — `@file:<path>[#Lx-y]`, `@art:<id>`, `@mem:<key>`, `@env:<VAR>`;
  распознаются только в `in:` и `ref:` (в обычном тексте — просто текст).
- **Ошибки** — `E_HEADER | E_TBL | E_MISSING | E_REF | E_SIZE | E_TRUNC`.

Канон: [`SPEC.md`](SPEC.md). ТЗ движка: [`docs/TZ-engine.md`](docs/TZ-engine.md).

### Движок на Python

Пакет `microwire/` без зависимостей, только стандартная библиотека Python 3.9+:
парсер с fallback, сериализатор, политика режимов, резолвер ссылок и CLI-валидатор.

```bash
git clone https://github.com/ldco/microwire.git
cd microwire

python3 -m microwire check examples/*.mw --root .   # проверка пакетов, exit 0 = ок
python3 -m microwire fmt examples/TASK.mw           # нормализация сериализатором
python3 -m unittest discover -s tests -v            # 59 тестов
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
SPEC.md                 канон протокола, v1
docs/TZ-engine.md       ТЗ движка (что обязан делать)
microwire/              движок: types, parser, serializer, policy, refs, cli
examples/*.mw           по валидному пакету на оператор
tests/                  тесты unittest (round-trip, мусорный вывод, ссылки, политика, cli)
logo_readme.svg         баннер README
```

### Статус

Черновик-канон v1. Формат читается за один присест; правки — через PR и раздел
«Изменения» в `SPEC.md`.

## License / Лицензия

MIT — see [`LICENSE`](LICENSE).
