// Vytvoří FALEŠNÝ .rofl soubor pro zápas z databáze – jen pro testování nahrávání výsledku.
//   node scripts/make-test-rofl.js <matchId> <BLUE|RED vítěz> [výstup.rofl]
// (Na webu to samé umí admin u zápasu s boty.)
const fs = require('fs');
const { buildTestRofl } = require('../src/testrofl');

const [matchId, winner = 'BLUE', out = `test-match-${matchId}.rofl`] = process.argv.slice(2);
if (!matchId) { console.log('Použití: node scripts/make-test-rofl.js <matchId> <BLUE|RED> [soubor]'); process.exit(1); }
try {
  fs.writeFileSync(out, buildTestRofl(Number(matchId), winner.toUpperCase()));
  console.log(`Vytvořeno ${out} – vítěz ${winner.toUpperCase()}`);
} catch (e) { console.log(e.message); process.exit(1); }
