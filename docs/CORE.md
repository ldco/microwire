# MW CORE v1.3.0
built from SPEC.md v1.3.0; SPEC wins on conflict

## SHAPE
packet: one line `@H=1|f=..|t=..|id=..|op=..|p=..|m=..|d=..|k=v|...`; `@tbl=name(c1,c2)//r1,val//r2,val` blocks after fields
header: first 8 segments fixed order @H=1,f,t,id,op,p,m,d
ASCII 0x20-0x7E only; except d=h>m: quoted human text non-ASCII only in goal/quote/must/no; header/op/d/tone/sig/lang always ASCII
whitespace outside quotes -> E_PARSE; newline anywhere -> E_PARSE
quotes `"..."`; escapes `\"`->`"`, `""`->`"`, `\\`->`\`; other `\x` keep backslash; after closing quote only segment/cell end
`|` splits outside quotes only before recognized key/@tbl=; `,` cells in tbl; `//` tbl rows/deltas; `;` list convention in out/must/no
canonical order: spec_ver,in,goal,out,reply_ok,reply_err,rules,must,no,max,sum,ctx,ctx_id,ttl,stop,only_input_data,on_invalid,swap_from_to_on_err,quote_escape,immutable_deltas,tag_if(...),err,msg,ask,ref,quote,read,sig,tone,lang,agent,tier,tables,human

## FIELDS
f: sender - ^[A-Za-z0-9_:.+\-]+$
t: receiver - same regex
id: id - ^[A-Za-z0-9_.:-]+$
op: TASK|OK|ERR|NEED|ASK|CTX|SYNC|ABORT
p: 1|2|3 - 3 highest
m: min|std|safe
d: m>m|h>m|m>h
spec_ver: 1.2.1|1.3.0
goal: nonempty required TASK; forbidden ERR
out: output format - ;-list
must: mandatory requirements - ;-list
no: prohibitions - ;-list
max: token limit - <N>[t|tok|tokens?] case-insens
lang: response language - ^[a-z]{2}$ ISO 639-1
tone: axis:0..100 comma-sep - axes ang,irr,sat,frz,urg
reply_ok: quoted MW reply line - f/t already swapped
reply_err: quoted ERR template - <CODE>, <MSG>
err: E_PARSE|E_SCHEMA|E_MISSING|E_BUDGET|E_STALE - required ERR
msg: short one-line error msg - required ERR
quote: h>m only - masked quote (non-ASCII ok)
sig: h>m only - caps,prof,typo,burst,warm
read: h>m only - neutral|praise|sarcasm|angry|hurry|unclear
ctx: ^[A-Za-z][A-Za-z0-9_.-]{0,31}$
in: input refs - @file:|@art:|@mem:|@env:
stop: on_ambiguity|on_missing
ask: question/request
ref: artifact - @file:|@art:|@mem:|@env:
sum: one-line summary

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
empty tag_if(...) value -> E_SCHEMA
spec_ver not 1.2.1|1.3.0 -> E_SCHEMA
stop not on_ambiguity|on_missing -> E_SCHEMA
lang not ^[a-z]{2}$ -> E_SCHEMA
tone/human empty/bad entry/unknown axis/dup/not 0..100 -> E_SCHEMA
table: no cols/empty def/type/unknown type/bad|dup enum/dup|bad col -> E_SCHEMA
table: no schema+base; empty row; width!=cols; num/bool/enum type; dup id; + width/dup id; ~ unknown row/col/type; - unknown row -> E_SCHEMA
table: data row without schema; dup row id -> E_SCHEMA
ctx/ctx_id bad regex -> E_SCHEMA
ttl not ^(\d+)([smh])$ -> E_SCHEMA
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
SYNC with deltas, unknown schema/base -> E_STALE

## REPLY
valid -> one line: reply_ok= string as written (f/t already swapped)
invalid -> reply_err= string: <CODE> -> code, <MSG> -> short message (overrides default ERR)
no prefix, no prose, no markdown, nothing else

## EXAMPLE
valid:
@H=1|f=a|t=b|id=1|op=TASK|p=2|m=std|d=m>m|goal=g|reply_ok="@H=1|f=b|t=a|id=1|op=OK|p=2|m=std|d=m>m|sum=done"
-> @H=1|f=b|t=a|id=1|op=OK|p=2|m=std|d=m>m|sum=done
invalid:
@H=1|f=a|t=b|id=1|op=TASK|p=2|m=std|d=m>m|out=x|reply_err="@H=1|f=b|t=a|id=1|op=ERR|p=2|m=min|d=m>m|err=<CODE>|msg=\"<MSG>\""
-> @H=1|f=b|t=a|id=1|op=ERR|p=2|m=min|d=m>m|err=E_MISSING|msg="missing goal"
