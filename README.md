# Semburan Awal — pump.fun 6H paper sprint bot

![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/xavier015869/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/xavier015869/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)

Entry for the make.fun bounty
[u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
(agent-fun/replay/v2,
10 SOL paper, ranked by net PnL). New to make.fun? Join via my referral link:
https://make.fun/r/9d3wsaqp

## Strategy

On the dev window, a young bonding-curve coin that suddenly attracts a
**broad** burst of buying — many distinct traders, not one whale — tends to
keep rising for the next few hundred slots, then decays hard. Returns hours
later are deeply negative, so this bot never "invests": it scalps the burst
and frees the slot for the next one. Round-trip curve fees are ~2.5%, so
entries must be selective and exits must not give the move back.

**Entry** (young burst): coin age ≤ 1,500 slots, real SOL reserve 4–70 SOL,
and over the last 800 slots: net signed flow ≥ +1.5 SOL, price up ≥ 12%,
≥ 10 buys from ≥ 20 distinct traders, sell volume ≤ 70% of buy volume, and
the last 150 slots not net-negative. A secondary rule catches older coins
(reserve ≥ 15 SOL) surging again with the same crowd breadth. Candidates are
ranked by flow intensity and price change; at most 5 positions are open.

**Sizing**: first buy at the harness cap (1% of real reserve per reply),
then scale in every ≥ 25 slots while the burst is still running and the
position is not underwater, up to 1.2 SOL of cost per mint. Size is cut when
estimated equity falls (drawdown brake), and a mint is never re-chased after
its first attempt.

**Exit** (estimated net of fees and sell impact): take-profit at +9%,
stop-loss at −6%, trailing exit once peak return ≥ +6.5% and 5.5 points are
given back, any profit taken after 200 slots, hard time stop at 300 slots,
immediate exit if 150-slot flow flips strongly negative, and dead coins are
closed to free the slot. If distinct mints traded fall behind the pace the
20-mint guardrail needs, the entry bar loosens and finally tiny filler round
trips on liquid coins guarantee the minimum.

The bot is deterministic: decisions depend only on batch contents, ties are
broken by mint address, and no clock, environment, or randomness is read.

## Local backtest (dev window, kit simulator)

Parameters were swept on the dev window split into four consecutive 6-hour
slices (the final's length), preferring slice-stable settings over the best
single total. With the shipped parameters, using the kit's pilot simulator
on all dev events:

- Full 24h dev window: **+0.77 SOL** net PnL in the pilot simulator
  (217 round trips, 69 winning, max drawdown 3.0%), and **+0.62 SOL** under
  the kit's own `grade-local` (218 round trips on 218 coins, win rate 31%,
  max drawdown 3.1%, guardrails met, second execution reproduced byte for
  byte).
- Per 6h slice: −0.05, +0.33, +0.54, −0.11 SOL; 41–67 mints per slice
  (guardrail needs ≥ 20), max drawdown ≤ 2.5% per slice.

These are dev-window numbers, not a forecast: the final runs on fresh data.

## Layout

- `main.ts` — zero-dependency wire loop for agent-fun/replay/v2
  (Node 22, erasable TypeScript; the grader runs `node /bot/main.ts`).
- `strategy.ts` — the strategy and its parameters.
- `LICENSE` — MIT.
