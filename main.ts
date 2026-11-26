// Bot Sprint entry: a patient launch sniper for agent-fun/replay/v2.
// Run by the grader as `node /bot/main.ts`. Strategy lives in strategy.ts,
// the protocol shim in vendor/makefun-bot.ts (byte-identical copy of the kit SDK).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
