# ТЗ: движок протокола Microwire (A2A-Slim)

Этот документ — техническое задание для реализации движка протокола **Microwire
(A2A-Slim, Micro-Wire)**. Спецификация протокола — `SPEC.md` (канон v1); при
расхождении ТЗ и SPEC.md приоритет у SPEC.md.

---

## 1. Цель и границы системы

Реализовать промежуточный слой (middleware/harness), который:

1. **Форматирует** исходящие сообщения между агентами в компактный текстовый пакет
   Microwire.
2. **Парсит и валидирует** входящие текстовые ответы от LLM.
3. **Управляет адаптивным режимом «вежливости»** (`~min`, `~std`, `~safe`) на основе
   профиля модели-получателя.
4. **Разрешает ссылки на артефакты** (`@file:`, `@art:`, `@mem:`, `@env:`) на стороне
   рантайма, не прогоняя тяжёлые данные через контекст LLM.
5. **Обеспечивает безопасный fallback**, если модель ответила обычным текстом вместо
   пакета.

Язык: Python 3.9+, только стандартная библиотека. Пакет `microwire/`, тесты
`tests/test_microwire.py` (unittest), запуск `python3 -m unittest discover -s tests -v`.

---

## 2. Формальная грамматика пакета

Пакет = строка заголовка (первая непустая) + тело (payload).

### 2.1. Заголовок

```text
@H [v1] <from>-><to> #<id> <op> ^<prio> ~<mode>
```

`v1` опционален (отсутствие = v1). Для пир-ту-пир допускается `<>` вместо `->`.

* `@H` — литерал начала пакета.
* `<from>`, `<to>` — `[a-zA-Z0-9_:-]+` (`orch`, `sub:auth`, `ext:legal`, `nikita+lad`).
* `#<id>` — `[a-zA-Z0-9_.-]+` (`#t42`, `#t42.1`; точка — иерархия).
* `<op>` — `TASK CTX ABORT OK ERR NEED ASK SYNC`.
* `^<prio>` — `^1` критично, `^2` норма, `^3` фон.
* `~<mode>` — `~min`, `~std`, `~safe`.

### 2.2. Тело

Плоские пары `key: value` (по одной на строку) и/или табличные блоки `@tbl[...]`.

Ключи: `in`, `goal`, `out`, `must`, `no`, `ref`, `sum`, `ask`, `max`, `err`.
Неизвестные ключи не ломают парсер: сохраняются в `extras` + предупреждение.

Строка без префикса ключа/таблицы в обычном режиме — продолжение значения
предыдущего ключа (многострочные `sum`, `ask`, `out`, `err`), склеивается через `\n`.

Табличный блок:

```text
@tbl[name:col1,col2,col3]
val1,val2,val3
```

* `name` опционален: `@tbl[col1,col2]` и `@tbl[items:col1,col2]` валидны.
* Экранирование в ячейках (SPEC.md §6): `\,` — запятая, `\\` — слэш, `\n` — перевод
  строки; также поддержать CSV-кавычки (`"a,b"`) при разборе.
* Блок кончается на пустой строке, строке ключа, новой `@tbl[` или EOF.
* Число полей в строке обязано совпадать с заголовком; иначе ошибка `E_TBL`.
* Пустые ячейки допустимы.

---

## 3. Модули (пакет `microwire/`)

### 3.1. `types.py`

Типизированные структуры (dataclasses):
* `WireHeader` (`from_`, `to`, `direction` `->`/`<>`, `task_id`, `op`, `priority`,
  `mode`, `version`)
* `WireTable` (`name`, `columns[]`, `rows[][]`)
* `WirePacket` (`header`, `fields`, `tables`, `extras`, `raw`, `warnings`)
* `ParseResult` (`ok`, `packet`, `errors[]`, `warnings[]`, `used_fallback`)
* `AgentProfile` (`id`, `tier`: `strong|unknown|weak`, `max_safe_tokens`,
  `supports_tables`)

### 3.2. `parser.py`

1. Снять markdown-обёртку (```` ```text … ``` ```` / ```` ``` … ``` ````), если сообщение
   целиком в ней.
2. Убрать ведущие/замыкающие пустые строки.
3. Если первая строка не `@H ` — поискать `@H ` в первых 3 непустых строках (сдвиг с
   предупреждением `W_SHIFT`).
4. Если `@H ` не найден — `fallback`: не падать; вернуть `ParseResult(ok=False,
   used_fallback=True, ...)` с синтетическим пакетом `op=OK`, `sum` = обрезанный текст,
   `raw` = весь текст, предупреждение `W_FALLBACK`.
5. Разобрать заголовок и провалидировать все поля; ошибки — коды SPEC §8
   (`E_HEADER`, `E_TBL`, `E_MISSING`, `E_REF`, `E_SIZE`, `E_TRUNC`).
6. Построчно разобрать тело.
7. Семантические проверки (SPEC §8): `TASK` требует `out`; `OK` — `sum` или `ref`;
   `ERR` — `err` или `sum`; `NEED`/`ASK` — `ask` или `sum`. Нарушение → `E_MISSING`
   (для `TASK`/`OK`/`ERR`) или предупреждение (для `NEED`/`ASK`, мягче).

### 3.3. `serializer.py`

`serialize(packet: WirePacket, profile: AgentProfile | None = None) -> str`
* Порядок полей заголовка фиксирован: `@H [v1] from->to #id OP ^p ~mode`.
* Пустые/незаданные поля опускаются; `v1` пишется только если `version == 1` и
  `include_version=True` (по умолчанию писать `v1`).
* Таблицы — `@tbl[...]` с экранированием; если `profile.supports_tables` False —
  таблица разворачивается в маркированный список `- col1: a; col2: b` в поле `sum`
  или отдельной строкой ключа `ref` (выбрать `sum` с префиксом `tbl:`; описать).
* Round-trip: `parse(serialize(p))` даёт эквивалентный пакет.

### 3.4. `policy.py`

`choose_mode(profile: AgentProfile) -> str` и `apply_policy(packet, profile) -> WirePacket`:
* `strong` → `~min`.
* `unknown` (или внешний) → `~std`; обязательно `out:` и `max:` (если нет — добавить
  `max: 120 tok` и `out: short summary + refs`).
* `weak` → `~safe`; требовать явные `must:` и `no:`, таблицы разворачивать в список
  (`supports_tables=False`).
* Явно заданный отправителем `mode` не перетирается, кроме случая `weak` + таблицы:
  тогда предупреждение `W_WEAK_TABLES`.

### 3.5. `refs.py`

Резолвер ссылок; распознаёт ссылки **только в значениях полей `in` и `ref`**
(SPEC §5) — в тексте и прочих полях `@file:` — обычный текст.
* `@file:<path>[#L<start>-<end>]` — чтение файла/строк относительно `root`.
  Защита от path traversal: резолвнутый realpath обязан быть внутри `root`, иначе
  `E_REF` (или `RefError('traversal')`).
* `@art:<id>` — из хранилища артефактов (интерфейс `ArtifactStore`; для тестов —
  `InMemoryStore`).
* `@mem:<key>` — из памяти (интерфейс `MemoryStore`, in-memory заглушка).
* `@env:<VAR>` — только по allowlist (`allow_env`), иначе отказ (не читать!).
* Порог объёма: `max_tokens=200` (≈ `max_chars = max_tokens*4`); если больше —
  вернуть краткую сводку/ссылку, а не весь текст.
* API: `class Refs(flags)`, `resolve(value: str) -> ResolvedRef`.

### 3.6. `cli.py` / `__main__.py`

`python3 -m microwire check <file> [--root DIR] [--max-bytes N] [--json]` —
валидатор пакета (код возврата 1 при ошибках, вывод `file:line: CODE message`).
`python3 -m microwire fmt <file>` — нормализация через serializer.

---

## 4. Отказоустойчивость и fallback

1. Снятие markdown-обёртки.
2. Сдвиг к `@H ` в первых 3 строках (с предупреждением).
3. Plain-text fallback (см. §3.2) — без исключений.

---

## 5. Тесты (критерии приёмки)

Обязательно покрыть:
1. Round-trip для всех 8 операторов (`TASK CTX ABORT OK ERR NEED ASK SYNC`).
2. Иерархия `#t14`, `#t14.1`, `#t14.1.2`; направления `->` и `<>`.
3. `@tbl`: несколько строк, пустые ячейки, значения в кавычках, `\,`, `\n`.
4. Многострочные поля `sum:`, `ask:`.
5. Грязный вывод LLM: пакет в code fence; вводная фраза перед `@H`; полностью
   свободный текст → `used_fallback=True`.
6. Политика: `strong` → `~min`, `unknown` → `~std` (+ `out`/`max`), `weak` → `~safe`
   (+ `must`/`no`, таблицы списком).
7. Безопасность ссылок: `@env:` вне allowlist — отказ; `@file:../` — отказ (traversal);
   `@file` в `sum:` не считается ссылкой.
8. Валидатор: битый заголовок → `E_HEADER`; несовпадение колонок → `E_TBL`;
   `TASK` без `out` → `E_MISSING`; размер > `--max-bytes` → `E_SIZE`.

---

## 6. Порядок сборки

1. `types.py` — контракты.
2. `parser.py` + fallback.
3. `serializer.py`.
4. `policy.py`.
5. `refs.py` (in-memory заглушки).
6. `cli.py` + `__main__.py`.
7. Тесты из §5; прогнать `python3 -m unittest discover -s tests -v`.
8. `examples/` — по одному валидному пакету на оператор (`examples/*.mw`).
