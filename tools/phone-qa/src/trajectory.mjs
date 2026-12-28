function normalizeWords(value) {
  const text = value.normalize('NFKC').toLowerCase();
  // A mark can encode a vowel or accent within the preceding word.
  return text.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu)?.join(' ') ?? '';
}

function containsPhrase(words, phrase) {
  const expected = normalizeWords(phrase);
  return expected !== '' && words.includes(` ${expected} `);
}
const transcriptPreviewLength = 2000;
export const turnLimits = { spokenLength: 280, phraseCount: 5, phraseLength: 90 };
export const openingObservation = Object.freeze({ say: 'This is an authorized QA call. What information or options can I ask about?', observe: true });

export function normalizePhone(value) {
  if (typeof value !== 'string' || !/^\+[1-9]\d{7,14}$/.test(value)) throw new Error('Use E.164 format including the country code');
  return value;
}

function normalizePhrases(value, label) {
  if (!Array.isArray(value) || value.length < 1 || value.length > turnLimits.phraseCount ||
      !value.every(term => typeof term === 'string' && term.length <= turnLimits.phraseLength && normalizeWords(term))) {
    throw new Error(`Enter one to five ${label} phrases of up to 90 characters each`);
  }
  return value.map(term => term.trim());
}

export function normalizeChecks({ expect, expectAny, reject }) {
  const checks = {
    ...(expect !== undefined ? { expect: normalizePhrases(expect, 'expected') } : {}),
    ...(expectAny !== undefined ? { expectAny: normalizePhrases(expectAny, 'alternative') } : {}),
  };
  if (!checks.expect && !checks.expectAny) throw new Error('Add at least one expected phrase or alternative');
  if (reject === undefined) return checks;
  const disallowed = normalizePhrases(reject, 'disallowed');
  if ([...(checks.expect ?? []), ...(checks.expectAny ?? [])].some(phrase => disallowed.some(term => matches(phrase, [term])))) {
    throw new Error('An expected phrase contains a disallowed phrase');
  }
  return { ...checks, reject: disallowed };
}

function spokenText(value) {
  if (typeof value?.say !== 'string' || !value.say.trim() || value.say.length > turnLimits.spokenLength) {
    throw new Error('Each turn needs spoken text of up to 280 characters');
  }
  return value.say.trim();
}

export function step(value) {
  return { say: spokenText(value), ...normalizeChecks(value) };
}

function normalizeTurn(value, canObserve) {
  if (value?.observe !== true) return step(value);
  if (!canObserve || value.expect !== undefined || value.expectAny !== undefined || value.reject !== undefined) {
    throw new Error('Use up to two observations at the start, without expected phrases or disallowed phrases');
  }
  return { say: spokenText(value), observe: true };
}

export function normalizeTrajectory(values) {
  if (!Array.isArray(values) || values.length < 1 || values.length > 5) throw new Error('Use one to five turns');
  const firstCheck = values.findIndex(turn => turn?.observe !== true);
  if (firstCheck < 0) throw new Error('Add a scored check after the observation');
  return values.map((turn, index) => normalizeTurn(turn, index < Math.min(firstCheck, 2)));
}

export function matches(transcript, expected) {
  const value = ` ${normalizeWords(transcript)} `;
  return expected.every(phrase => containsPhrase(value, phrase));
}

export async function runConversation({ exchange, choose, trajectory, goal, coverage = [], check, transcript = [] }) {
  const replay = trajectory !== undefined;
  const proposed = replay ? normalizeTrajectory(trajectory) : [];
  const count = replay ? proposed.length : check ? 1 : 5;
  const ordinary = !replay && !check;
  // Planner previews can omit a phrase or cut a word in half.
  const observedWords = [];
  let checked = false;
  let failedTurn;
  let proposals = 0;
  let feedback;
  for (let index = 0; index < count;) {
    const opening = ordinary && index === 0;
    if (!replay && !opening && ++proposals > count + 2) throw new Error('Discovery reached its proposal limit');
    const selected = replay ? proposed[index] : opening ? openingObservation : await choose({ goal, coverage, transcript: structuredClone(transcript),
      remaining: count - index, ...(check ? { requiredPhrases: check.expect } : {}),
      ...(check?.reject ? { disallowedPhrases: check.reject } : {}), ...(feedback ? { feedback } : {}) });
    if (selected?.finish === true) {
      if (checked) break;
      feedback = { reason: check ? 'invalid-turn' : 'check-required' };
      continue;
    }
    let next = selected;
    if (!replay) {
      try {
        if (check && selected?.observe === true) throw new Error('Custom checks require a scored reply');
        next = normalizeTurn(check ? { say: selected?.say, ...check } : selected, index < 2 && !checked);
      }
      catch { feedback = { reason: 'invalid-turn' }; continue; }
      if ([...(next.expect ?? []), ...(next.expectAny ?? [])].some(phrase => matches(next.say, [phrase]))) {
        feedback = { reason: 'expected-phrase-in-question' };
        continue;
      }
      if (next.reject?.some(phrase => matches(next.say, [phrase]))) {
        feedback = { reason: 'disallowed-phrase-in-question' };
        continue;
      }
      if (ordinary && !checked && !next.observe) {
        const heardBefore = phrase => observedWords.some(words => containsPhrase(words, phrase));
        if (next.expect?.some(phrase => !heardBefore(phrase)) || next.expectAny && !next.expectAny.some(heardBefore)) {
          feedback = { reason: 'expected-phrase-not-observed' };
          continue;
        }
      }
      feedback = undefined;
      proposed.push(next);
    }
    const heard = await exchange(next.say);
    if (typeof heard !== 'string' || !heard.trim()) throw new Error('No respondent transcript arrived');
    const receivedTruncated = heard.length > transcriptPreviewLength;
    const turn = { turn: ++index, sent: next.say, received: heard.slice(0, transcriptPreviewLength),
      ...(receivedTruncated ? { receivedTruncated } : {}) };
    if (next.observe) {
      if (ordinary) observedWords.push(` ${normalizeWords(heard)} `);
      transcript.push({ ...turn, observe: true });
      continue;
    }
    checked = true;
    const words = ` ${normalizeWords(heard)} `;
    const found = phrase => containsPhrase(words, phrase);
    const matchedExpected = next.expect?.filter(found);
    const matchedDisallowed = next.reject?.filter(found);
    const matchedAlternatives = next.expectAny?.filter(found);
    const passed = matchedExpected?.length === next.expect?.length &&
      (matchedAlternatives === undefined || matchedAlternatives.length > 0) && !matchedDisallowed?.length;
    transcript.push({ ...turn, ...(next.expect ? { expected: next.expect } : {}), passed,
      ...(receivedTruncated && matchedExpected ? { matchedExpected } : {}),
      ...(matchedAlternatives ? { expectedAny: next.expectAny, matchedAlternatives } : {}),
      ...(matchedDisallowed ? { disallowed: next.reject, matchedDisallowed } : {}) });
    if (!passed) {
      failedTurn ??= index;
      if (replay) break;
    }
  }
  return { passed: failedTurn === undefined, ...(failedTurn === undefined ? {} : { failedTurn }), trajectory: proposed, transcript };
}
