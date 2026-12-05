# STATUS — Two Dollars, One Replay (BACKUP, -v1-main)

- **Slug:** `u-quick-wren-74-4139-two-dollars-one-replay-4c63010b`
- **Repo:** `two-dollars-one-replay-v1-main` (backup; watch builder owns
  `two-dollars-one-replay-v1/`)
- **Commit:** `db240cdc26fe15b2ba63c7e2e3767f370913a712` (v2-restored)
- **Deadline:** 05:06 WIB 6 Dec 2026.

## Per-dimension local scores (kit grade-local, --driver process, dev window)

| Dimension | v1 | v2 (FINAL) | v3 | Kit pilot |
|---|---:|---:|---:|---:|
| Net PnL (SOL) | −4.199 | **−0.110** | −0.135 | −9.480 |
| Return | −42.0% | −1.10% | −1.35% | −94.8% |
| Sharpe | −0.528 | −0.986 | −1.118 | −0.583 |
| Max drawdown | 44.2% | 1.10% | 1.35% | 95.8% |
| Win rate | 11.7% | 5.6% | 3.0% | 6.5% |
| Round trips | 257 | 54 | 66 | 77 |
| Fills | 1057 | 108 | 132 | 411 |
| Distinct mints | 164 | 46 | 53 | 46 |
| Fees (SOL) | 1.559 | 0.097 | 0.104 | 1.024 |
| Tx fees (SOL) | 0.114 | 0.012 | 0.014 | 0.044 |
| Guardrail compliant | true | **true** | true | FALSE (DD 95.8%) |
| Valid / status | true / finished | **true / finished** | true / finished | true / finished |
| 90% interval (SOL) | [−6.07, −2.53] | [−0.153, −0.070] | [−0.184, −0.094] | [−14.08, −5.42] |

- v2 reproduced exactly twice (grade3 + grade5): identical net PnL
  (−109,791,206 lamports) and identical action_log_sha256
  `41dc484618c18dbce1f46c6e5d889162b7c4563d8097ae08ed3fd2887cf37c72`.
  Determinism 2x: PASS.
- v2 best single coin: +0.0061 SOL. Median per-coin PnL: −0.0023 SOL.
  Gross trading ≈ breakeven; the loss is fees.
- --stress (5 rebuilt copies): DONE. Median −0.110 SOL, p10 −0.118,
  p90 −0.041; ALL 5 copies lost money (5/5, failed 0); dev rank 3 of copies.
  Warning: "half or more of the rebuilt copies lost money". Gains
  concentrated in 3 coins (+0.0116 SOL total); net without them −0.121 SOL.
  Conclusion: robustly slightly negative — final 6h window very likely also
  slightly negative (~−0.01 to −0.03 SOL). Almost certainly does NOT win.

## Gates

- [x] Code fresh in-session, straight into final path (no cp/mv/retype)
- [x] No eval/Function/base64-blob; no rmSync on output dir; env-default I/O
- [x] MIT LICENSE + SPDX; README 3 link-wrapped badges (competition first)
- [x] .makefun/owner.json present (wallet only)
- [x] grade-local valid + compliant; determinism reproduced exactly
- [ ] Multi-model consultation — FAILED (all 3 gateways down at build time;
  CrowLLM 503/429, HCNSEC 400/422, OpenRouter 429). Strategy from own data
  analysis instead. Parent may retry if a gateway recovered.
- [ ] Positive dev PnL — NOT achieved (−0.110 SOL). Prize needs >0 SOL.
  Entry is a near-breakeven BACKUP, not a proven winner.
- [x] --stress result — DONE (median −0.110 SOL, all 5 copies lost money;
  robustly slightly negative, not window luck).

## Verdict

BUILD COMPLETE, ready for parent finish IF no watch entry exists.
Do NOT submit as if it were a winning entry — it is not positive on dev.
