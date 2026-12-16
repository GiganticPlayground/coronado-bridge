import 'mocha';
import { expect } from 'chai';
import fs from 'fs';
import path from 'path';

import { behaviourCases, runBehaviourCases, IBehaviourResult } from '../helpers/behaviour-cases';

// Recorded on Express 4.22.3. The bridge must keep passing exactly these
// requests to the outbound provider and sending exactly these responses.
const fixture: { recordedWith: { express: string }; results: Record<string, IBehaviourResult> } = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'express4-behaviour.json'), 'utf8')
);

describe(`HTTP Bridge behaviour (recorded on express ${fixture.recordedWith.express})`, function () {
  this.timeout(30000);
  let results: Record<string, IBehaviourResult>;

  before(async () => {
    // tslog (used by other test files) adds Error.prototype.toJSON, which puts
    // stack traces into the 500 bodies. Run the cases without it, as recorded.
    const toJSON = Object.getOwnPropertyDescriptor(Error.prototype, 'toJSON');
    if (toJSON) delete (Error.prototype as any).toJSON;
    try {
      results = await runBehaviourCases();
    } finally {
      if (toJSON) Object.defineProperty(Error.prototype, 'toJSON', toJSON);
    }
  });

  it('covers every recorded case', () => {
    expect(Object.keys(results)).to.deep.equal(Object.keys(fixture.results));
  });

  for (const c of behaviourCases) {
    it(`${c.method} ${c.path} - ${c.name}`, () => {
      expect(results[c.name], c.name).to.deep.equal(fixture.results[c.name]);
    });
  }
});
