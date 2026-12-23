---
description: Review a pull request
argument-hint: [number] [what to look at]
---
Review pull request $1.

Its description: !`gh pr view $1`
Its changes: !`gh pr diff $1 --color never`

Look closely at: $2
