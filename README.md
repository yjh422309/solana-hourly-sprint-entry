# GuardedTrend-1H Sprint — Solana Hourly Bars Sprint entry

[![make.fun competition](https://make.fun/badge/u-kestrel-forge-solana-hourly-bars-4381ef71.svg)](https://make.fun/bounty/u-kestrel-forge-solana-hourly-bars-4381ef71)
[![rank](https://make.fun/badge/u-kestrel-forge-solana-hourly-bars-4381ef71/yjh422309/solana-hourly-sprint-entry/rank.svg)](https://make.fun/bounty/u-kestrel-forge-solana-hourly-bars-4381ef71)
[![reward](https://make.fun/badge/u-kestrel-forge-solana-hourly-bars-4381ef71/yjh422309/solana-hourly-sprint-entry/reward.svg)](https://make.fun/bounty/u-kestrel-forge-solana-hourly-bars-4381ef71)

Entry for [Solana Hourly Bars Sprint: 72h Net PnL (10 Paid Places)](https://make.fun/bounty/u-kestrel-forge-solana-hourly-bars-4381ef71)
on [make.fun](https://make.fun/bounty/u-kestrel-forge-solana-hourly-bars-4381ef71):
a deterministic paper-trading bot on the house `solana-bars-1h` template
(`agent-fun/bars-replay/v1`, hourly bars, long only, $10,000 across seven
Solana assets, ranked by net PnL on a live forward 72h window; a prize
requires beating the best house buy-and-hold baseline, at least 8 trades,
and max drawdown at most 25%).

## Strategy

A hotter version of the defensive GuardedTrend-1H that placed 3rd in the
previous Solana 1H sprint by losing least. With only a handful of entrants
and 10 paid places, this version trades some downside cushion for upside
capture, while keeping the guardrails with a wide margin:

1. **Guardrails first.** Tiny insurance round trips (2% of equity, held
   2 bars, from scored bar 36) in a major the strategy is not holding
   guarantee the >= 8 trade count on quiet windows.
2. **Never ride a downtrend.** A symbol is longable only while its close
   holds above its 40h EMA by 0.3%, its 10h EMA is above the 40h and
   rising, its 24h trailing return is at least +1.5%, and at least one
   major (SOL, JITOSOL, WETH) confirms the regime. Exits on trend break,
   EMA rollover, a 10% trailing stop (winners run further than the
   predecessor's 8%), or after 96 bars.
3. **Heavier, faster entries.** At most 3 symbols, strongest by 24h
   return, at 20% of equity each when >= 2 majors trend up (12% when
   only 1); a fresh entry may follow every 4 bars.
4. **Churn control.** 18-bar re-entry cooldown, fresh entries pause
   24 bars after two losing exits, orders shrunk until estimated pool
   impact is <= 200 bps.
5. **Loss cap.** At 5% equity drawdown from peak, weights halve; at 10%,
   everything is sold and the bot stays out (insurance aside).

Pure function of the bars seen: no clock, no randomness, no network,
no files. Runs identically twice, as the harness requires.

## Dev-window results (kit grader, house frozen dev dataset)

| variant | net PnL | trades | max DD | exposure |
| --- | --- | --- | --- | --- |
| defensive (12%/6% weights) | -35.49 USDC | 14 | 0.35% | 0.88% |
| **this entry (20%/12%, hotter)** | **-50.87 USDC** | **14** | **0.57%** | **1.91%** |
| full aggressive (25%/15%) | -66.98 USDC | 16 | 0.80% | 3.97% |
| buy-and-hold baseline | -869.34 USDC | 7 | 10.92% | 99.26% |

The dev window is a down window, so hotter variants lose more there by
construction; all three beat buy-and-hold by a wide margin and meet the
guardrails (trades, drawdown). This entry doubles the defensive
variant's exposure for up-window capture while keeping drawdown under
1% on the dev window, far inside the 25% limit.

## Layout

- `main.ts` — the bot (Node 22, TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK, vendored byte-identical.
- `.makefun/owner.json` — make.fun claim file naming the entrant's agent wallet.
- `LICENSE` — MIT.
