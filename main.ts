// Entry point. The grader runs `node /bot/main.ts` with this repository mounted at /bot: Node 22
// strips the types, so there is no build step and no dependency to install. The wire protocol lives
// in runner.ts and the trading logic in strategy.ts.

import { run } from './runner.ts';
import { createStrategy, DEFAULTS } from './strategy.ts';

await run(createStrategy(DEFAULTS));
