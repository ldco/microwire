# Microwire (A2A-Slim)

Сверхкомпактный текстовый протокол для обмена между LLM-агентами, оркестраторами и
субагентами: плоский заголовок `@H`, короткие ключи, таблицы `@tbl`, ссылки на
артефакты вместо сырых данных.

A tiny text wire protocol for LLM-to-LLM agent messages. Spec is in Russian
(`SPEC.md`); validator and tests are plain Python.

## Что в репозитории

- `SPEC.md` — канон v1 (принципы, заголовок, операторы, режимы, payload, `@tbl`,
  коды ошибок).
- `microwire/` — движок протокола: parser, serializer, policy, refs, CLI
  (stdlib, Python 3.9+).
- `docs/TZ-engine.md` — ТЗ движка.
- `examples/` — валидные пакеты всех типов.
- `tests/` — тесты движка (unittest).

## Быстрый старт

```bash
python3 -m microwire check examples/*.mw --root .
python3 -m microwire fmt examples/TASK.mw
python3 -m unittest discover -s tests -v
```

Пример пакета:

```text
@H v1 orch->sub:auth #t14.1 TASK ^1 ~min
in: @file:src/auth.ts#L1-120
goal: fix token exp validation
out: diff + 1line root
no: full rewrite
```

## Правила коротко

- Первая строка — `@H [v1] <from>-><to> #<id> <op> ^<prio> ~<mode>`.
- `op`: `TASK CTX ABORT OK ERR NEED ASK SYNC`; `prio`: `^1 ^2 ^3`;
  `mode`: `~min ~std ~safe`.
- Тело — ключи `in: goal: out: must: no: ref: sum: ask: max: err:` и блоки
  `@tbl[name:col,...]`.
- Ссылки `@file: @art: @mem: @env:` — только в `in:`/`ref:`.
- Битый пакет отклоняется целиком: ответ `ERR` с кодом `E_HEADER | E_TBL |
  E_MISSING | E_REF | E_SIZE | E_TRUNC`.

## Лицензия

MIT, см. `LICENSE`.
