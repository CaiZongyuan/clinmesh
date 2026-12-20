# Agent Note: 四态床旁事实

Status: implemented

## Problem

空值混淆未问与不详，回填旧值会误启用评分。

## Decision

通用答案区分不详；跨来源仅凭实际变动或可信引用判序，否则保留阳性及双方出处。

## Alternatives considered

合并空态丢失询问结果；独立修订号会把旧阴性当新答。

## Consequences

两种缺项均禁用，核验不放行，补录后恢复。
