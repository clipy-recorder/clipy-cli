# Third-party notices

`@clipy/cli` contains code derived from the projects below. Each file that does
says so at its top, with the source file and commit.

## Freefall

https://github.com/walidboulanouar/freefall, commit
c7435af74fcb071677eed4f248e99be0df3bfd54.

Used in `src/act/safety.ts` (risk words, back-out names and the reading of
lookalike letters, from `src/freefall/decide/local.py`) and in
`src/act/grammar.ts` (the command lines, from `src/freefall/commands.py`).

MIT License

Copyright (c) 2026 Freefall contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## agent-browser

https://github.com/vercel-labs/agent-browser, commit
4afc37cda839e2b6c6811c8967cfea98e8193492.

Used in `src/browser/snapshot.ts` (the list of interactive roles, from
`cli/src/native/snapshot.rs`, changed: rewritten in TypeScript, some roles
added and left out). The command names of `clipy browser` and the `@e1` form
of a ref follow the same project.

Copyright 2025 Vercel Inc. Licensed under the Apache License, Version 2.0. A copy
is in `LICENSE-APACHE` in this package.
