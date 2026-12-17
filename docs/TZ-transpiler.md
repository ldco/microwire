# ТЗ: транспилятор `h>m` (человеческий текст → пакет Microwire)

Канон — `SPEC.md` §10 и §2.1. Здесь — что именно писать. Движок уже есть
(`microwire/`: `parse`, `serialize`, `WireHeader`, `WirePacket`, `HUMAN_STATE_KEYS`,
`SIGNALS`); транспилятор — новый модуль поверх него.

## 1. Граница ответственности

- **Код (stdlib, детерминированно):** `!u[...]` шкалы, `sig:`, `quote:`
  (с маскированием мата), сборка пакета, валидация ответа модели, fallback.
- **Локальная модель (ollama, `qwen2.5:0.5b`):** только смысл — `goal`, `out`,
  `must`, `no`, `read`, `tone`. Числа модель не считает. Никаких новых
  зависимостей: HTTP к ollama — через `urllib.request`, таймаут 10 с.

## 2. Файлы

- `microwire/transpile.py` — анализатор + промпт/клиент ollama + сборка.
- `microwire/cli.py` — подкоманда `transpile` (рядом с `check` и `fmt`).
- `microwire/__init__.py` — экспорт публичных имён.
- `tests/test_transpile.py` — тесты (отдельный файл, `unittest`).
- `README.md` — короткая секция «Transpiler» / «Транспилятор» (два абзаца + пример
  CLI; можно без полного дублирования).

## 3. Публичный API (`microwire.transpile`)

```python
@dataclass
class Analysis:
    scales: Dict[str, int]      # ровно ang, irr, sat, frz, urg (0..100)
    signals: List[str]          # подмножество caps, prof, typo, burst, warm (в этом порядке)
    quote: str                  # ≤240, мат замаскирован
    prof: bool

@dataclass
class Meaning:
    goal: str = ""
    out: str = ""

@dataclass
class TranspileResult:
    text: str                   # готовый текст пакета
    packet: WirePacket          # результат parse(text)
    analysis: Analysis
    used_model: bool            # False = fallback
    raw_meanings: Optional[dict] = None

def analyze(text: str) -> Analysis
def meaning_from_model(text: str, *, host="http://127.0.0.1:11434",
                       model="qwen2.5:0.5b", timeout=10.0) -> Meaning
def transpile(text: str, *, sender="u", receiver="hermes", task_id="t1",
              op="TASK", priority=2, mode="std", model="qwen2.5:0.5b",
              host="http://127.0.0.1:11434", timeout=10.0,
              use_model=True, meaning_fn=None) -> TranspileResult
```

`meaning_fn` — инъекция для тестов: `callable(text) -> dict | None` (вместо
ollama). `use_model=False` или `meaning_fn`, вернувший `None`/битое → fallback.

## 4. Алгоритм (ровно как SPEC §10.1)

Нормализация: текст ≤2000 символов (длиннее — обрезать по последнему пробелу
до лимита). `letters`, `upper`, `caps_ratio = upper/letters` (0 если букв нет),
`excl`, `ques`, `burst` (число серий одинаковых `!`/`?` длиной ≥2).

Словари (нижний регистр; слева — граница слова `(?<!\w)`; для `WARM` и
`URGENT` также справа `(?!\w)`; основы `PROF` ловят словоформы через `\w*`,
справа `(?!\w)` оставлен только у отдельного слова `бля`; эмодзи — просто
вхождение):
- `PROF`: `бля(?!\w)`, `бля[дт]\w*`, `ху[йеёи]\w*`, `пизд\w*`, `[её]б\w*`,
  `сук[аиеоу]\w*`, `fuck\w*`, `shit\w*`, `bitch\w*`;
- `WARM`: `молодц\w*`, `спас+ибо`, `отличн\w*`, `супер`, `крут\w*`, `класс`,
  `здоров\w*`, `благодар\w*`, `умниц\w*`, `то что надо`, `👍`, `🙏`, `❤`;
- `URGENT`: `срочн\w*`, `немедл\w*`, `быстр\w*`, `сейчас`, `бегом`, `скорее`,
  `asap`, `горит`.

Сигналы:
- `prof` = 1 при любом совпадении `PROF`, иначе 0;
- `warm_hits` = число совпадений `WARM` (каждое вхождение считается, фразы — как
  одна);
- `urgent_hits` = число совпадений `URGENT`;
- `typo_events` — по словам/местам: (а) слово с двумя одинаковыми буквами подряд;
  (б) слово со смесью кириллицы и латиницы; (в) `, . ; :` без пробела после
  (когда следом не пробел, не конец строки и не цифра); (г) серия `!`/`?` длиной
  ≥3. Слово считается максимум один раз.

Шкалы (int, clamp 0..100):
- `ang = 60*prof + 25*min(1, excl/3) + 15*min(1, caps_ratio/0.5)`
- `irr = 35*min(1, ques/2) + 25*min(1, caps_ratio/0.4) + 20*min(1, excl/2)`
- `sat = 0 if prof else min(100, 35*warm_hits)`
- `frz = min(100, 15*typo_events + 10*burst)`
- `urg = min(100, 35*min(1,urgent_hits) + 25*min(1, excl/2) + 20*min(1, caps_ratio/0.5) + 15*min(1, burst))`

`signals` (порядок `caps, prof, typo, burst, warm`):
`caps` — `(caps_ratio >= 0.5 and letters >= 4)` OR есть слово целиком из
заглавных букв длиной >= 4 (у контрольной фразы «СРОЧНО!!! всё сломалось»
`caps_ratio = 6/18 = 0.333`, но слово «СРОЧНО» даёт `caps`); `prof` — `prof == 1`;
`typo` — `typo_events >= 1`; `burst` — `burst >= 1`; `warm` — `warm_hits >= 1`.

`quote`: первая строка текста, пробелы сжаты в один, ≤240 символов (обрезка по
последнему пробелу, иначе по символу); каждое совпадение `PROF` заменяется на
первую букву совпадения + `***` (регистр первой буквы сохраняется).

Контрольные примеры (тесты обязаны это подтверждать):
- «СРОЧНО!!! всё сломалось» → `urg >= 60`, `sig` содержит `caps` и `burst`, `prof=False`;
- «о, молодец, то что надо, спассибо» → `sat >= 60`, `sig` содержит `warm` и `typo`
  (двойная «с» в «спассибо»), `ang == 0`, `irr == 0`;
- «ты что, бля, сделал?» → `prof=True`, `ang >= 60`, `sat == 0`, в `quote` нет
  «бля» (есть «б***»); `sig` содержит `prof`;
- «ок» → все шкалы 0, `sig` пуст.

## 5. Модель (SPEC §10.2)

`POST {host}/api/chat`, тело JSON:
`{"model": model, "stream": false, "format": "json", "options": {"temperature": 0, "num_predict": 200, "num_ctx": 2048}, "messages": [{"role": "system", "content": SYSTEM_PROMPT}, {"role": "user", "content": text}]}`.

`SYSTEM_PROMPT` (русский, короткий): транспилятор в Microwire; вернуть ТОЛЬКО
JSON `{"goal": "...", "out": "...", "must": [...], "no": [...], "read": "neutral|praise|sarcasm|angry|hurry|unclear", "tone": "..."}`;
`goal` ≤120 символов — что человек хочет; `out` ≤120 — что вернуть; `must` ≤3
обязательных ограничений; `no` ≤3 запретов; `read` — одно слово из списка;
`tone` — директивы тона через запятую из `[a-z_]` (пример `no_fluff,action_first`);
числа не считать; пояснений не добавлять.

Чтение ответа: `json.loads(choices[0]["message"]["content"])` → dict.
Пост-обработка: строки `" ".join(s.split())`, обрезка до лимитов (goal/out 120,
read 100, tone 60); `must`/`no` — списки строк ≤3, склейка `"; "`; `read`
привести к lower, не из словаря → `unclear`; `tone` почистить
`re.sub(r"[^a-z_,]", "", tone)` и схлопнуть лишние запятые.

Ошибки (URLError, timeout, не-200, битый JSON, пустой goal) →
`Meaning(goal="", out="")`-сценарий fallback: `goal` = первая фраза текста
(до первого `.`/`!`/`?`/`\n`, пробелы сжаты, ≤120 по пробелу), `out: "ack"`.
`read`/`tone`/`must`/`no` в fallback не пишутся. Пакет обязан пройти `parse()`.

## 6. Сборка пакета

Header: `WireHeader(from_=sender, to=receiver, task_id=task_id, op=op,
priority=priority, mode=mode, dir_mode="h>m")`.

Тело (порядок): `!u[ang:..,irr:..,sat:..,frz:..,urg:..]` (всегда, все пять),
`sig:` (если не пуст), `quote:`, `goal:`, `out:`, `must:` (если есть), `no:`
(если есть), `read:` (если есть), `tone:` (если есть).

Лучше собирать `WirePacket` (`header`, `fields`, `human=scales`) и отдавать
`serialize()`; затем `parse(result_text)` — проверить `result.ok` (иначе
бросить `RuntimeError` с ошибками parse: невалидный пакет наружу не выходит).

`op`: по умолчанию `TASK`. Если `op` не входит в `OPERATORS` — `ValueError`.

## 7. CLI

```
python3 -m microwire transpile --from u --to hermes --id t88 [--op TASK]
    [--prio 2] [--mode std] [--model qwen2.5:0.5b]
    [--host http://127.0.0.1:11434] [--timeout 10] [--no-model] <файл|->
```

- `--from/--to/--id` обязательны (`--to` можно по умолчанию `hermes` — нет,
  обязателен, чтобы CLI не угадывал).
- `--no-model` → `use_model=False`.
- Читает файл или stdin (`-`), печатает текст пакета в stdout + `\n`, код 0.
- Ошибка ввода (нет файла) → сообщение в stderr, код 2.
- `--json` не нужен.

## 8. Тесты (`tests/test_transpile.py`)

Обязательные кейсы:
1. `analyze` на 4 контрольных фразах из §4 — точные пороги.
2. `typo`/`frz`: «спассибо» даёт `typo`; «слово,слово» даёт `typo`;
   «cлово» (латинская c) даёт `typo`; «!!!» даёт `burst`.
3. Маскирование: `quote` не содержит ни одного совпадения `PROF`, длина ≤240,
   многоточие/обрезка по границе слова.
4. `transpile(..., meaning_fn=lambda t: {...})` → пакет, `parse(text).ok is True`,
   поля на месте, `packet.human` равен шкалам, `used_model is True`.
5. `meaning_fn`, вернувший `None`/не-словарь/битый JSON-строку → fallback:
   `used_model is False`, `parse.ok`, `goal` = первая фраза, `out == "ack"`.
6. `transpile(..., use_model=False)` → fallback без обращения к сети.
7. `read` не из словаря → `unclear`; `tone` с мусором → очищен.
8. CLI: `python3 -m microwire transpile --from u --to hermes --id t1 --no-model -`
   на stdin «сделай отчёт» → exit 0, stdout начинается с `@H u->hermes #t1 TASK`.
9. Живой тест на ollama: если `GET {host}/api/tags` не отвечает за 2 с —
   `unittest.SkipTest("ollama not available")`; иначе `transpile("сделай отчёт
   по продажам за неделю")` → `used_model is True`, `parse.ok`, `goal` не пуст.

Гейты после правки (из корня репо):

```bash
python3 -m unittest discover -s tests -v
python3 -m microwire check examples/*.mw --root .
```

Оба — зелёные (было 68 тестов; станет 68 + N).

## 9. Чего не делать

- Не менять существующие `parser.py`, `serializer.py`, `policy.py`, `refs.py`
  (кроме добавления экспорта в `__init__.py` и подкоманды в `cli.py`).
- Не добавлять зависимостей (никаких `requests`, `ollama`-пакетов).
- Не считать шкалы через модель и не доверять её числам.
- Не писать `.pyc`/`__pycache__` в коммит (`.gitignore` уже есть).
