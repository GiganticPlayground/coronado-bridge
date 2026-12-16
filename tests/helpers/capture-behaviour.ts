/**
 * Records the bridge's current request/response behaviour into
 * tests/fixtures/express4-behaviour.json. Run only when a behaviour change is
 * intended: npx tsx tests/helpers/capture-behaviour.ts
 */
import fs from 'fs';
import path from 'path';
import { runBehaviourCases } from './behaviour-cases';

(async () => {
  const results = await runBehaviourCases();
  const express = require('express/package.json').version;
  const file = path.join(__dirname, '..', 'fixtures', 'express4-behaviour.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ recordedWith: { express }, results }, null, 2) + '\n');
  console.log(`Recorded ${Object.keys(results).length} cases with express ${express} to ${file}`);
})();
