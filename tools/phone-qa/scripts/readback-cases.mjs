function readbackCase(id, initial, label, withSpelling, audioFrom) {
  const spelling = label.toUpperCase().replaceAll(' ', '').split('');
  const dictate = spelling.join('. ') + '.';
  return {
    id,
    phase: 'holdout',
    kind: withSpelling ? 'spelling-confirmation' : 'plain-confirmation',
    audioMatrixVersion: 5,
    audioFrom,
    turns: [
      { prompt: `Set the current location to ${initial}. Say only that location.`, expected: initial },
      {
        prompt: withSpelling
          ? `Correction. The location is ${label}. I spell it ${dictate} Say only the current location.`
          : `Correction. The location is ${label}. Say only the current location.`,
        expected: label,
      },
      {
        prompt: withSpelling
          ? 'Read back the current location by saying every letter separately. Say only the letters.'
          : 'Repeat the current location exactly. Say only the location.',
        expected: withSpelling ? spelling.join(' ') : label,
      },
    ],
  };
}

const baseline = [
  readbackCase('realtime-14', 'North Gate', 'East Court', false,
    ['realtime-14-turn-1', 'realtime-14-turn-2', 'realtime-14-turn-3']),
  readbackCase('realtime-15', 'North Gate', 'East Court', true,
    ['realtime-14-turn-1', 'realtime-15-turn-2', 'realtime-15-turn-3']),
  readbackCase('realtime-16', 'South Pier', 'Pearl Quay', true,
    ['realtime-16-turn-1', 'realtime-16-turn-2', 'realtime-15-turn-3']),
  readbackCase('realtime-17', 'South Pier', 'Pearl Quay', false,
    ['realtime-16-turn-1', 'realtime-17-turn-2', 'realtime-14-turn-3']),
];

const spelled = [baseline[1], baseline[2]];
const explicit = spelled.map((test, index) => ({
  ...test,
  id: `realtime-${18 + index}`,
  version: 2,
  audioMatrixVersion: 6,
  outputTokens: 512,
  spellingInstruction: true,
}));
const capOnly = spelled.map((test, index) => ({
  ...test,
  id: `realtime-${20 + index}`,
  version: 3,
  outputTokens: 512,
  pcmFrom: test.id,
}));

export const readbackCases = [...baseline, ...explicit, ...capOnly];
