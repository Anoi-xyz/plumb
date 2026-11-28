import * as fs from 'fs';

const appJs = fs.readFileSync('web/app.js', 'utf-8');
const walletJs = fs.readFileSync('web/wallet.js', 'utf-8');
const gameHtml = fs.readFileSync('web/game.html', 'utf-8');

const code = appJs + '\n' + walletJs;

// 1. Match getElementById('...') or getElementById("...")
const getElemMatches = [...code.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g)].map(m => m[1]);

// 2. Match querySelector('#...')
const qsMatches = [...code.matchAll(/querySelector(?:All)?\(['"]#([a-zA-Z0-9_-]+)/g)].map(m => m[1]);

const allIds = Array.from(new Set([...getElemMatches, ...qsMatches])).sort();
const htmlIds = new Set([...gameHtml.matchAll(/id=['"]([^'"]+)['"]/g)].map(m => m[1]));

console.log(`========================================`);
console.log(`DOM ID & SELECTOR AUDIT REPORT`);
console.log(`========================================`);
console.log(`Total IDs referenced in app.js + wallet.js: ${allIds.length}`);

const missing = allIds.filter(id => !htmlIds.has(id));

if (missing.length > 0) {
  console.error(`FAILED: Missing ${missing.length} IDs:`, missing);
  process.exit(1);
} else {
  console.log(`SUCCESS: All ${allIds.length} IDs are present in web/game.html!`);
  for (const id of allIds) {
    console.log(`  ✓ #${id}`);
  }
}
