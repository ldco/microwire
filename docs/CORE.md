# MW CORE v1.3.0
built from SPEC.md v1.3.0; SPEC wins on conflict

## SHAPE
packet: one line `@H=1|f=..|t=..|id=..|op=..|p=..|m=..|d=..|k=v|...`; `@tbl=name(c1,c2)//r1,val//r2,val` blocks after fields
@tbl=name(col[:type],...)//rows; type=str|num|bool|enum(A|B|C) (default str)
| in enum(...) is part of column type NOT field/segment separator (never E_PARSE); enum: nonempty |-sep [A-Za-z0-9_.-], no dups, cell in list else E_SCHEMA
header: first 8 segments fixed order @H=1,f,t,id,op,p,m,d
ASCII 0x20-0x7E only; except d=h>m: quoted human text non-ASCII only in goal/quote/must/no; header/op/d/tone/sig/lang always ASCII
whitespace outside quotes -> E_PARSE; newline anywhere -> E_PARSE
quotes `"..."`; escapes `\"`->`"`, `""`->`"`, `\\`->`\`; other `\x` keep backslash; after closing quote only segment/cell end
`|` splits outside quotes only before recognized key/@tbl=; `,` cells in tbl; `//` tbl rows/deltas; `;` list convention in out/must/no
LEX: scan L->R; outside quotes a | splits ONLY when followed by a known field key + '=' (spec_ver,in,goal,out,reply_ok,reply_err,rules,must,no,max,sum,ctx,ctx_id,ttl,stop,only_input_data,on_invalid,swap_from_to_on_err,quote_escape,immutable_deltas,tag_if,err,msg,ask,ref,quote,read,sig,tone,lang,agent,tier,tables) or '@tbl='; any other | stays inside the value (out=x|y, err_codes=A|B, tag_if(a|b)="c" are ONE value).
`@tbl` deltas: `+row(...)` add, `~row.col=val` update, `-row` delete; applied immutably
E_CLOSED is ledger-level code (SPEC 9), NOT in ERROR_CODES, not allowed in `err=`
canonical order: spec_ver,in,goal,out,reply_ok,reply_err,rules,must,no,max,sum,ctx,ctx_id,ttl,stop,only_input_data,on_invalid,swap_from_to_on_err,quote_escape,immutable_deltas,tag_if(...),err,msg,ask,ref,quote,read,sig,tone,lang,agent,tier,tables

## FIELDS
f: sender - ^[A-Za-z0-9_:.+\-]+$
t: receiver - same regex
id: id - ^[A-Za-z0-9_.:-]+$
op: TASK|OK|ERR|NEED|ASK|CTX|SYNC|ABORT
p: 1|2|3 - 3 highest
m: min|std|safe
d: m>m|h>m|m>h
spec_ver: 1.3.0 only (or omitted)
in: input refs - @file:|@art:|@mem:|@env:
goal: nonempty required TASK; forbidden ERR
out: output format - ;-list
must: mandatory requirements - ;-list
no: prohibitions - ;-list
max: token limit - <N>[t|tok|tokens?] case-insens
sum: one-line summary
ctx: ^[A-Za-z][A-Za-z0-9_.-]{0,31}$
ctx_id: same regex as ctx; differs ctx -> E_STALE
ttl: ^\d+[smh]$; 0s/0m/0h -> E_STALE
stop: on_ambiguity|on_missing
only_input_data: 1
on_invalid: return_ERR_only
swap_from_to_on_err: 1
quote_escape: backslash_and_double
immutable_deltas: 1
tag_if(<opts>): nonempty ASCII tag
err: E_PARSE|E_SCHEMA|E_MISSING|E_BUDGET|E_STALE - required ERR
msg: short one-line error msg - required ERR
ask: question/request
ref: artifact - @file:|@art:|@mem:|@env:
reply_ok: quoted MW reply line
reply_err: quoted ERR template - <CODE>, <MSG>
rules: quoted ;-list `cond -> E_CODE`; must match SPEC 7.3; conflict = packet defect (no code)
quote: h>m only - masked quote (non-ASCII ok)
sig: h>m only - caps,prof,typo,burst,warm
read: h>m only - neutral|praise|sarcasm|angry|hurry|unclear
tone: axis:0..100 comma-sep - axes ang,irr,sat,frz,urg
lang: response language - ^[a-z]{2}$ ISO 639-1
agent: agent id (card)
tier: strong|unknown|weak; weak -> W_WEAK_TABLES
tables: yes|no

## CHECKS -> CODE
newline in packet (incl trailing) -> E_PARSE
non-ASCII outside d=h>m -> E_PARSE
whitespace/tab outside quotes; unclosed/junk-after-closing quote -> E_PARSE
bad header: not @H=1, version, <8 segments, order/key, empty/quote -> E_PARSE
bad header f/t/id/op/p/m/d -> E_PARSE
segment without =; bad field name; header key in body -> E_PARSE
@tbl segment without @tbl= -> E_PARSE
broken quoted value (reply_ok/reply_err/rules/etc) -> E_PARSE
bad table name/unclosed cols/unbalanced schema parens -> E_PARSE
unquoted | or " in cell/delta; bad ~/-/empty delta/unknown prefix -> E_PARSE
duplicate field (known/extras; other tag_if(..) option ok) -> E_SCHEMA
quote/read/sig with d!=h>m -> E_SCHEMA
strictness flag outside allowed -> E_SCHEMA
tag_if empty -> E_SCHEMA
spec_ver not 1.3.0 -> E_SCHEMA
stop not on_ambiguity|on_missing -> E_SCHEMA
lang not ^[a-z]{2}$ -> E_SCHEMA
tone empty/bad entry/unknown axis/dup/outside 0..100 -> E_SCHEMA
table: no cols/empty def/type/unknown type/bad|dup enum/dup|bad col -> E_SCHEMA
table: no schema+base; empty row; width!=cols; num/bool/enum type; dup id; + width/dup id; ~ unknown row/col/type; - unknown row -> E_SCHEMA
table: data row without schema; dup row id -> E_SCHEMA
ctx/ctx_id bad regex -> E_SCHEMA
bad ttl -> E_SCHEMA
max bad form -> E_SCHEMA
op=ERR: unknown err; goal in ERR -> E_SCHEMA
ref resolve error in in/ref (skip no_store/no_root/env_denied if check_env=False) -> E_SCHEMA
TASK without nonempty goal -> E_MISSING
top-level only_input_data=1 w/o nonempty in -> E_MISSING
ERR without err; ERR without msg -> E_MISSING
ceil(len(line)/4) > max -> E_BUDGET
packet UTF-8 bytes > max_bytes -> E_BUDGET
ctx and ctx_id set and differ -> E_STALE
ttl=0s/0m/0h -> E_STALE
E_STALE ONLY: ctx!=ctx_id; ttl 0s/0m/0h; SYNC with deltas and NO schema/base for the table. Unknown row/col/type, bad width, dup id in + ~ - -> E_SCHEMA even in SYNC.

## CLOSED
VALIDITY IS CLOSED: invalid ONLY by CHECKS rules; don't invent checks (unknown-field/dup/table-delta/strictness). If none -> reply_ok.
FIELD SCOPE: checks apply ONLY to top-level fields (@H line, @tbl args). must/no/out/goal/rules/quote/spectext values are opaque - never fields; key=value inside ignored.
Example: |must=on_invalid=return_ERR_only;err_codes=E_PARSE|E_SCHEMA;only_input_data=1| -> in must= these are plain text NOT fields; never report unknown field/missing in.
Unknown field name is NEVER an error: W_UNKNOWN only (kept in extras), packet stays valid -> reply_ok.
deltas per SHAPE; only CHECKS delta rules apply.

## WARNINGS
W_UNKNOWN: unknown field name -> kept in extras
W_INLINE: sum/out/must/no value >240 chars -> reference instead
W_REF: nonempty ref= without @file:/@art:/@mem:/@env: token
W_WEAK_TABLES: tier=weak -> tables expanded to list
W_* do not invalidate packet (ok=True, check rc 0)

## REPLY
valid -> one line: reply_ok= string as written (f/t already swapped)
invalid -> reply_err= string: <CODE> -> code, <MSG> -> short message (overrides default ERR)
substitution inside existing quotes: `msg="<MSG>"` -> `msg="missing goal"`; placeholder only, no added/escaped quotes; final line has normal unescaped quotes
no prefix/prose/markdown, nothing else

## EXAMPLE
valid:
@H=1|f=a|t=b|id=1|op=TASK|p=2|m=std|d=m>m|goal=g|reply_ok="@H=1|f=b|t=a|id=1|op=OK|p=2|m=std|d=m>m|sum=done"
-> @H=1|f=b|t=a|id=1|op=OK|p=2|m=std|d=m>m|sum=done
invalid:
@H=1|f=a|t=b|id=1|op=TASK|p=2|m=std|d=m>m|out=x|reply_err="@H=1|f=b|t=a|id=1|op=ERR|p=2|m=min|d=m>m|err=<CODE>|msg=\"<MSG>\""
-> @H=1|f=b|t=a|id=1|op=ERR|p=2|m=min|d=m>m|err=E_MISSING|msg="missing goal"

## TASK
message = this CORE + ONE packet (the last line).
validate the packet with CHECKS; answer with ONLY the reply line:
valid -> the packet's reply_ok string (f/t swapped as already written); invalid -> the packet's reply_err string with <CODE>/<MSG> substituted.
your ENTIRE answer = that one line: no words, no markdown, no code fences, no quotes around it.

## PIPE EXAMPLE
@H=1|f=a|t=b|id=1|op=TASK|p=2|m=std|d=m>m|goal=g|out=x|y|must=brief;err_codes=E_PARSE|E_SCHEMA|E_MISSING|tag_if(unverified|partial|unknown)="unverified"|sum="say \"hi\" now"
-> valid: |x|y is ONE out value; E_PARSE|E_SCHEMA|E_MISSING is ONE must value; tag_if(unverified|partial|unknown) is one key; split only before |sum= (known key + =).
segments (13): @H=1 ; f=a ; t=b ; id=1 ; op=TASK ; p=2 ; m=std ; d=m>m ; goal=g ; out=x|y ; must=brief;err_codes=E_PARSE|E_SCHEMA|E_MISSING ; tag_if(unverified|partial|unknown)="unverified" ; sum="say \"hi\" now"

## TBL EXAMPLE
@H=1|f=a|t=b|id=1|op=TASK|p=2|m=std|d=m>m|goal=g|@tbl=rows(id,status:enum(open|done),count:num)//R01,open,1//+R02,open,2//~R01.status=done//~R02.count=3//-R02
-> valid: enum(open|done) is ONE column type (| inside enum is not a cell split); +R02,open,2 adds row; ~R01.status=done updates cell; ~R02.count=3 updates; -R02 deletes row added in the same packet; all deltas applied in order, immutably (original table unchanged); delta row/col/type problems -> E_SCHEMA (never E_STALE, never E_PARSE).
