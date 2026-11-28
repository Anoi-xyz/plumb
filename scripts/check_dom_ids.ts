import * as fs from 'fs';

const appJs = fs.readFileSync('web/app.js', 'utf-8');
const walletJs = fs.readFileSync('web/wallet.js', 'utf-8');
const gameHtml = fs.readFileSync('web/game.html', 'utf-8');

const code = appJs + '\n' + walletJs;

// Match getElementById('...') or getElementById("...")
const getElemMatches = [...code.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g)].map(m => m[1]);

// Match querySelector('#...')
const qsMatches = [...code.matchAll(/querySelector(?:All)?\(['"]#([a-zA-Z0-9_-]+)/g)].map(m => m[1]);

const allIds = Array.from(new Set([...getElemMatches, ...qsMatches])).sort();

const htmlIds = new Set([...gameHtml.matchAll(/id=['"]([^'"]+)['"]/g)].map(m => m[1]));

console.log(`Total IDs looked up in JS: ${allIds.length}`);
const missing = allIds.filter(id => !htmlIds.has(id));
console.log(`Missing IDs in game.html: ${JSON.stringify(missing)}`);

for (const id of allIds) {
  console.log(`  ${id}: ${htmlIds.has(id) ? 'FOUND' : 'MISSING'}`);
}
