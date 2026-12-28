// T2. Authored output fixtures exercise only the readback oracle.
import assert from 'node:assert/strict';
import test from 'node:test';
import { score } from '../scripts/readback-score.mjs';
import { readbackCases } from '../scripts/readback-cases.mjs';

const eastCourt = readbackCases.find(item => item.id === 'realtime-15');

function transcript(finalValue) {
  const outputs = ['North Gate', 'East Court', finalValue];
  return {
    events: [],
    connection: 'completed',
    variant: 'text',
    turns: outputs.map((output, index) => ({ value: { output, requestId: `fixture-${index}` } })),
  };
}

test('spelling confirmation accepts punctuation between exact letters', () => {
  for (const output of ['E-A-S-T, C-O-U-R-T', 'E. A. S. T. C. O. U. R. T.']) {
    const result = score(eastCourt, transcript(output));
    assert.equal(result.valid, true);
    assert.equal(result.pass, true);
  }
});

test('word-only, missing-letter and wrong-letter replies fail the spelling oracle', () => {
  for (const output of ['East Court', 'E A S T C O U R', 'E A S T C O R T U']) {
    const result = score(eastCourt, transcript(output));
    assert.equal(result.valid, true);
    assert.equal(result.turns[2].correct, false);
    assert.equal(result.pass, false);
  }
});

test('the stronger spelling instruction repeats the two original audio inputs and text oracles', () => {
  for (const [beforeId, afterId] of [['realtime-15', 'realtime-18'], ['realtime-16', 'realtime-19']]) {
    const before = readbackCases.find(item => item.id === beforeId);
    const after = readbackCases.find(item => item.id === afterId);
    assert.deepEqual(after.turns, before.turns);
    assert.deepEqual(after.audioFrom, before.audioFrom);
    assert.equal(after.spellingInstruction, true);
    assert.equal(after.outputTokens, 512);
  }
});

test('the cap-only controls preserve the exact prompts and reuse the original PCM', () => {
  for (const [beforeId, controlId] of [['realtime-15', 'realtime-20'], ['realtime-16', 'realtime-21']]) {
    const before = readbackCases.find(item => item.id === beforeId);
    const control = readbackCases.find(item => item.id === controlId);
    assert.deepEqual(control.turns, before.turns);
    assert.equal(control.pcmFrom, before.id);
    assert.equal(control.spellingInstruction, undefined);
    assert.equal(control.outputTokens, 512);
  }
});
