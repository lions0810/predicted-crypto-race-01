// Sandbox entrypoint for predicted-crypto-race-01 (Node 22, stdlib only).
//
// The make.fun grading sandbox has no network and no env secrets, so this
// entrypoint does exactly one thing: copy the bind receipt PREDICTED.json
// from the repository directory to the output directory. The live trading
// bot (node/bot.mjs) runs on the entrant's own machine during the race.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
  console.log(`Copied PREDICTED.json to ${join(outputDir, 'PREDICTED.json')}`);
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${botDir}: ${(err as Error).message}`);
  process.exit(1);
}
