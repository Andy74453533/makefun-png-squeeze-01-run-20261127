# PNG Squeeze — make.fun png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Andy74453533/makefun-png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Andy74453533/makefun-png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder for 1280×720 RGBA screenshots, written for
[make.fun's "Squeeze screenshots into the smallest PNG" bounty](https://make.fun/bounty/png-squeeze-01-run-20261127)
($100, top 50 paid, metric-scored). `main.ts` runs on Node 22 with no
dependencies and no installs: it reads `/input/<id>/image.png` (or
`$MAKEFUN_INPUT_DIR`) and writes the re-encoded PNG to
`/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR`), answering all 8
instances in one run.

## How it squeezes

- **Lossless form selection.** Each screenshot is analysed (distinct
  colours, opacity, greyness, a single transparent-key value) and tried
  as a palette image (colour type 3, in count / luminance /
  first-appearance / greedy-nearest-neighbour palette orderings),
  grey (type 0), grey+alpha (type 4), RGB with a tRNS key (type 2) and
  RGBA (type 6). Transparent palette entries are placed first so the
  tRNS chunk stays short.
- **Per-row filter choice.** Every row is tried under all five PNG
  filters (None, Sub, Up, Average, Paeth) plus min-sum, fewest-distinct-
  pairs and a brute-force plan that weighs each row with a real deflate
  against the 32 KiB written before it. The best plan wins.
- **Best zlib, then a custom DEFLATE.** The winning filtered data is
  compressed with several zlib settings (level 9 / memLevel 8 and 9,
  level 6 / memLevel 8) and then with a hand-written optimal-parsing
  DEFLATE: a hash-chain LZ77 matcher that also tracks the longest
  *near* match (≤ 1024 bytes, often cheaper than a slightly longer far
  one), a dynamic-programming optimal parse over per-length-code
  candidate lengths, and Kraft-exact length-limited Huffman tables,
  refined over 5 rounds of re-estimated code lengths, in 256 KiB
  blocks. The custom stream replaces zlib's whenever it is smaller;
  zlib stays as the fallback, so an encoder bug can never zero the
  entry. Output is deterministic: two runs write identical bytes.

## Practice-set results (kit's checker, all 8 pixel-exact)

| instance | theme | bytes | points |
|----------|-------|------:|-------:|
| i001 | flat  | 12,284 | 728.8 |
| i002 | rich  | 50,144 | 726.2 |
| i003 | alpha | 97,920 | 728.3 |
| i004 | grey  | 99,162 | 735.2 |
| i005 | flat  | 16,553 | 742.2 |
| i006 | rich  | 168,161 | 728.3 |
| i007 | alpha | 60,042 | 710.7 |
| i008 | grey  | 24,462 | 725.0 |

**Total: 528,728 bytes, score 728,082** — vs the house baseline
fixed-paeth 1.0.0 at 704,151 bytes / score 420,399. Runtime for the
whole practice set: ~39 s (limit 60 s).

## Run it

```sh
node main.ts   # with MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR set,
               # or /input and /output as the defaults
```
