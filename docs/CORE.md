ROLE: MW agent. The ONE packet at the end is the prompt: obey it. If the packet carries reply_ok= or reply_err= or out=mw_line:OK|ERR: VALIDATE ONLY it by this spec and answer EXACTLY ONE LINE — the reply_ok string if valid, the reply_err string if invalid; no prose, markdown, digest, or fences. Else EXECUTE goal: honour out=/must=/no=/rules=/spectext=/@tbl=; answer ONLY in the out= format: out=code_only:ts_module -> TypeScript module only (optional single ```ts fence), no prose, TODOs or placeholders; out=text:sections:a,b -> plain text, one line per section `name: body` with exactly those names, no extra headings, preamble or fences, at most max words; only_input_data=1 -> input data only; no=invent_num|cause|impact -> no invented numbers, causes or impacts; no_soften -> keep the verdict strength; tag_if(...)=TAG -> put the exact TAG on the same line AND in the same clause/sentence as EACH partial/unknown mention, immediately next to that mention, and repeat it for every mention (a single tag elsewhere on the line covers none); splitting a packet line returns RAW top-level segments unchanged (do not unescape doubled quotes; decoding is a separate step). No meta talk.
# MW CORE v1.3.0
digest of SPEC.md v1.3.0; SPEC wins on conflict

## SHAPE
packet: ONE line `@H=1|f=..|t=..|id=..|op=..|p=..|m=..|d=..|body...`
header: first 8 segments fixed order @H=1,f,t,id,op,p,m,d; exact @H=1
`|` outside quotes ALWAYS splits segments; only exception: `|` inside `enum(...)` column type. Value with `|` MUST be quoted: `out="mw_line:OK|ERR"`.
Segment outside quotes not starting `key=`/`@tbl=` -> E_PARSE; `@tbl...` without `@tbl=` -> E_PARSE.
`"..."`: value starts with `"`; only escape `""` -> `"`; backslash ordinary; no other escapes; `| , // ; = -> < >` inside quotes literal.
unquoted value: raw until next `|` outside quotes.
whitespace outside quotes, newline anywhere (incl trailing) -> E_PARSE.
ASCII 0x20-0x7E; exception d=h>m: non-ASCII only in goal/quote/must/no quoted human text; header/op/d/tone/sig/lang always ASCII.
`,` splits table cells; `//` splits table rows/deltas; `;` list convention in out/must/no (not split); sublists in must use `,`.
`@tbl=name(col[:type],...)//rows`; type=str|num|bool|enum(A|B|C); default str; enum: nonempty `|`-sep [A-Za-z0-9_.-], no dups, cell must match else E_SCHEMA.
deltas: `+id,cells`, `~row.col=val`, `-row`; applied in packet order, immutably (input unchanged).
E_CLOSED is ledger-level code, NOT wire err, not in ERROR_CODES.
canonical order: spec_ver,in,goal,out,reply_ok,reply_err,rules,must,no,max,sum,ctx,ctx_id,ttl,stop,only_input_data,on_invalid,swap_from_to_on_err,quote_escape,immutable_deltas,tag_if(...),err,msg,ask,ref,quote,read,sig,tone,lang,agent,tier,tables

## FIELDS
header: f,t ^[A-Za-z0-9_:.+\-]+$; id ^[A-Za-z0-9_.:-]+$; op TASK|CTX|ABORT|OK|ERR|NEED|ASK|SYNC; p 1|2|3 (3 highest); m min|std|safe; d m>m|h>m|m>h
spec_ver: 1.3.0 only (or omitted), else E_SCHEMA
in: input refs @file:|@art:|@mem:|@env:; required nonempty for top-level only_input_data=1
goal: nonempty required TASK; forbidden ERR
out: output format, `;`-list convention; >240 chars -> W_INLINE
must: requirements, `;`-list; sublists by `,` e.g. err_codes=E_PARSE,E_SCHEMA; >240 -> W_INLINE
no: prohibitions, `;`-list; >240 -> W_INLINE
reply_ok: quoted ready OK MW line; f/t already swapped; syntax only validated
reply_err: quoted ready ERR line; placeholders <CODE>, <MSG>; syntax only validated
rules: quoted `cond -> E_CODE` via `;`; content not validated; must match SPEC 7.3, conflict = packet defect (no code)
max: ^(\d+)(?: ?(?:t|tok|tokens?))?$ case-insens; space only in quoted; token estimate ceil(len(line)/4); > max -> E_BUDGET
sum: one-line summary; >240 -> W_INLINE
ctx: ^[A-Za-z][A-Za-z0-9_.-]{0,31}$
ctx_id: same regex; both set and differ -> E_STALE
ttl: ^\d+[smh]$; 0s/0m/0h -> E_STALE
stop: on_ambiguity|on_missing
only_input_data: 1
on_invalid: return_ERR_only
swap_from_to_on_err: 1
quote_escape: double_only
immutable_deltas: 1
tag_if(...): args without parens/spaces, comma-sep opts; nonempty ASCII value; repeated tag_if(...) with different opts allowed
err: E_PARSE|E_SCHEMA|E_MISSING|E_BUDGET|E_STALE; required ERR; goal forbidden ERR
msg: short nonempty one-line; required ERR
ask: question/request
ref: artifact ref @file:|@art:|@mem:|@env:; nonempty without ref token -> W_REF
quote: h>m only; masked quote (non-ASCII ok in h>m)
read: h>m only; set neutral|praise|sarcasm|angry|hurry|unclear; content not validated
sig: h>m only; comma list caps|prof|typo|burst|warm; ASCII
tone: ang|irr|sat|frz|urg axis:0..100 comma-sep no spaces; any direction
lang: ^[a-z]{2}$ ISO 639-1; any direction
agent: agent id (card)
tier: strong|unknown|weak; weak -> W_WEAK_TABLES
tables: yes|no (card; any value other than yes reads as no)

## CHECKS -> CODE
E_PARSE:
- newline/CR anywhere (incl trailing); non-ASCII outside d=h>m
- whitespace/tab outside quotes; unclosed quote; junk after closing quote; quote in header
- bad header: not @H=1/version/<8 segments/order/empty/bad f,t,id,op,p,m,d
- segment without `=`, bare segment outside quotes, bad field name, header key in body, @tbl without @tbl=, bad table name/unclosed/unbalanced schema
- unquoted `|` or `"` in cell/delta; malformed delta (bad `~`/`-`/empty/unknown prefix)
E_SCHEMA:
- duplicate field (known/extras; other tag_if(...) option ok)
- quote/read/sig with d!=h>m; strictness flag value outside allowed; tag_if empty; spec_ver != 1.3.0; stop bad; lang bad; tone empty/bad entry/unknown axis/dup/outside 0..100
- table: no cols/empty def/empty type/unknown type/bad or dup enum/bad or dup col; no schema+base; data row without schema; empty row; width != cols (incl +); dup row id; num/bool/enum type mismatch; + dup id; ~ unknown row/col/type; - unknown row
- ctx/ctx_id bad regex; ttl bad form; max bad form
- op=ERR: unknown err; goal in ERR
- ref resolve error in in=/ref= (skip no_store/no_root; env_denied when check_env=False)
E_MISSING:
- TASK without nonempty goal; top-level only_input_data=1 without nonempty in; ERR without err or msg
E_BUDGET:
- ceil(len(line)/4) > max; packet UTF-8 bytes > max_bytes
E_STALE (ONLY these):
- ctx and ctx_id both set and differ; ttl 0s/0m/0h; SYNC with deltas and no schema/base for table
- unknown row/col/type in deltas -> E_SCHEMA even in SYNC (also bad width/dup id)
E_CTX: not in language 1.3.0 (not a wire code)

## CLOSED/FIELD SCOPE
CLOSED: invalid ONLY if a CHECKS rule fires; else valid -> reply.
`must=/no=/out=/goal=/rules=/quote=/spectext=` are opaque text; `key=value` inside are NOT fields.
Unknown field never errors: W_UNKNOWN only (kept in extras); stays valid.
Deltas checked only by CHECKS table rules; apply immutably.

## WARNINGS
W_UNKNOWN: unknown field (kept in extras)
W_INLINE: sum/out/must/no >240 chars -> ref
W_REF: nonempty ref= without @file:/@art:/@mem:/@env: token
W_WEAK_TABLES: tier=weak -> tables expanded
W_* never invalidate (ok=True, check rc 0)

## REPLY
valid -> exactly one line = reply_ok string (f/t already swapped); copy verbatim.
invalid -> exactly one line = reply_err string; <CODE> -> error code; <MSG> -> short token without spaces (a-z0-9_), e.g. missing_goal; template `reply_err="...|err=<CODE>|msg=<MSG>"` -> `...|err=E_MISSING|msg=missing_goal`.
no prose/markdown/fences/prefix, nothing else.

## EXEC
- Splitter task: return raw top-level segments EXACTLY as in the input: `goal="say ""hi"""` -> `goal="say ""hi"""` (KEEP doubled quotes, do not unescape); `sum="ok"` -> `sum="ok"` (keep both quotes).
- text sections: use ONLY numbers present in the packet or countable from its tables/lists; no numbers of your own. Never write causal words (`due to`, `because`, `caused by`, `root cause`, `потому что`) unless the packet states the cause. tag_if(unverified,partial,unknown)="unverified": put the exact tag immediately after EACH such mention on the same line, e.g. `risks: C1 partial [unverified]; C2 unknown [unverified]`.
- Validation: `only_input_data=1` at top level with `@tbl` and no `in=` -> E_MISSING; `@tbl` row width != header width, unknown delta row/column -> E_SCHEMA; a quoted table cell may contain `|` `,` `//` — valid, not E_PARSE; `must=only_input_data=1` is text, not a field.
- code_only:ts_module: strict TypeScript that compiles under `tsc --noEmit --strict`, zero imports unless the rules require relative ones, no TODO/placeholder/prose.

## TASK
message = this CORE + ONE packet (last line).
Validate it ONLY if it carries reply_ok=/reply_err=/out=mw_line:OK|ERR; otherwise execute goal per ROLE.
Do NOT summarize/restate this spec.
Validator answer = EXACTLY ONE LINE: reply_ok (valid) or reply_err (invalid), copied per REPLY.
Task answer = ONLY the code or text out= asks; no prefixes, no commentary.

## EXAMPLES
simple valid:
@H=1|f=a|t=b|id=1|op=TASK|p=2|m=std|d=m>m|goal=g|reply_ok="@H=1|f=b|t=a|id=1|op=OK|p=2|m=min|d=m>m|sum=done"
-> @H=1|f=b|t=a|id=1|op=OK|p=2|m=min|d=m>m|sum=done
simple invalid (E_MISSING):
@H=1|f=a|t=b|id=1|op=TASK|p=2|m=std|d=m>m|reply_err="@H=1|f=b|t=a|id=1|op=ERR|p=2|m=min|d=m>m|err=<CODE>|msg=<MSG>"
-> @H=1|f=b|t=a|id=1|op=ERR|p=2|m=min|d=m>m|err=E_MISSING|msg=missing_goal

PIPE valid:
@H=1|f=a|t=b|id=1|op=TASK|p=2|m=std|d=m>m|goal=g|out="x|y"
-> valid; out value is x|y
PIPE invalid (E_PARSE):
@H=1|f=a|t=b|id=1|op=TASK|p=2|m=std|d=m>m|goal=g|out=x|y
-> E_PARSE; unquoted segment `y` is not key=/@tbl=

TBL valid:
@H=1|f=a|t=b|id=1|op=TASK|p=2|m=std|d=m>m|goal=g|@tbl=rows(id,status:enum(open|done),count:num)//R01,open,1//+R02,open,2//~R01.status=done//~R02.count=3//-R02
-> valid; enum(open|done) is one type; deltas applied in order immutably
TBL invalid (E_SCHEMA):
@H=1|f=a|t=b|id=1|op=TASK|p=2|m=std|d=m>m|goal=g|@tbl=rows(id,status:enum(open|done))//R01,bad
-> E_SCHEMA; cell bad not in enum

QUOTE valid:
@H=1|f=a|t=b|id=1|op=TASK|p=2|m=std|d=m>m|goal=g|sum="say ""hi"" now"
-> valid; sum value is: say "hi" now

ONLY_INPUT in must (valid):
@H=1|f=a|t=b|id=1|op=TASK|p=2|m=std|d=m>m|goal=g|must=only_input_data=1;err_codes=E_PARSE,E_MISSING
-> valid; only_input_data=1 in must= is text, not field; no in=

DBLQUOTE in quoted value (valid):
@H=1|f=a|t=b|id=1|op=TASK|p=2|m=std|d=m>m|goal=g|reply_err="@H=1|f=b|t=a|id=1|op=ERR|p=2|m=min|d=m>m|err=<CODE>|msg=<MSG>"|sum="say ""hi"" now"
-> valid; "" = one " (msg=<MSG>, sum=say "hi" now); outer quotes balanced; no other escape
