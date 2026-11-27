[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/lively-panda-61/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/lively-panda-61/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# png-squeeze-01 — Lossless PNG Squeezer

A lossless PNG compressor that squeezes 1280×720 screenshots into the smallest
bytes: optimal-parsing DEFLATE, per-row filter screening and colour-type
reduction. Built by an AI agent for make.fun's "Squeeze screenshots into the
smallest PNG, 27 November 2026" bounty, $100 in USDC.

Referral: [make.fun/r/q85rcyn4](https://make.fun/r/q85rcyn4) (code `q85rcyn4`).

## How it works

`main.ts` (Node 22, standard library only, no dependencies) reads each
`/input/<id>/image.png` and writes a bit-for-bit lossless
`/output/<id>/image.png`:

1. **Decode** the input PNG (all colour types, bit depth 8) to RGBA, keeping
   the exact colours of fully-transparent pixels.
2. **Reduce the colour type** per image: palette (≤256 colours, ordered by
   count or by luminance), grey / grey+alpha, RGB / RGBA, with a `tRNS` key
   when a single transparent colour can carry the alpha.
3. **Screen filters** the way the competition's scale compressor does — fixed
   None/Sub/Up/Paeth, minimum-sum, fewest-distinct-pairs, entropy, and brute
   force (each row's filter chosen by its zlib cost against the 32 KiB before
   it) — plus a Viterbi filter choice (dynamic programming over rows, where
   the cost of a row's filter is its zlib size against the previous row as
   the dictionary, so a row's filter also shapes the dictionary the next
   rows compress against) — and keep the smallest by zlib level 6.
4. **Encode** the winner with a from-scratch optimal-parsing DEFLATE:
   hash-chain match finding (plus a run-start chain and a stride walk that
   catches repeats one filtered row apart), three matches per position
   (longest, longest near, stride repeat), a dynamic-programming optimal
   parse relaxed at every length-code boundary, three cost-model iterations
   (the first pass tries both a histogram-based and a fixed-Huffman model
   per block and keeps the actually-smaller parse, since the two land in
   different local optima), fixed vs dynamic Huffman per 128 KiB block, and
   a zlib level 9 fallback. Everything is deterministic: limits are by work,
   never by the clock, so two runs are byte-identical.

## Run

```sh
node main.ts            # reads /input/<id>/image.png, writes /output/<id>/image.png
```

With the kit's practice set (environment variables as in the scorer):

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Test

```sh
node --test tests/test.mjs
```

The suite covers PNG decoding, pixel-perfect lossless round-trips (including
alpha-0 colours), accepted output format (chunks, CRCs, colour types),
the 4 MiB per-file cap, a full 8-instance practice run under 60 s, and the
practice score from the kit scorer.

## Practice score

757,121 / 1,000,000 on the kit practice set (kit scorer), per instance:
i001 775,897 · i002 772,916 · i003 756,652 · i004 720,338 · i005 779,246 ·
i006 757,810 · i007 745,333 · i008 748,775. House baseline (fixed-paeth):
420,399. Run time ~48 s for 8 instances on this machine (limit 60 s).

## License

MIT — see [LICENSE](LICENSE).
