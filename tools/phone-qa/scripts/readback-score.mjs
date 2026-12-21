// Offline scoring is independent of the live provider harness.
import { createHash } from 'node:crypto';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const digitWord = { zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9' };
function normalizeValue(value, kind) {
  const punctuation = kind === 'spelling-confirmation' ? /[-.,!?:;–—]/g : /[-.,!?]/g;
  const text = value.toLowerCase().replace(punctuation, ' ').trim().replace(/\s+/g, ' ');
  if (kind === 'digits') return text.split(' ').map(word => digitWord[word] ?? word).join('');
  if (kind === 'corrected-date') return text.replace(/\b(12(?:th)?|21(?:st)?|twelfth|twenty first)\b/g,
    token => ['12', '12th', 'twelfth'].includes(token) ? 'twelve' : 'twenty one');
  return text;
}

export function score(test, record) {
  const brief = value => value ? sha256(value).slice(0, 20) : null;
  const created = record.events.filter(event => event.direction === 'in' && event.data.type === 'response.created');
  const duplicateTurns = created.reduce((groups, event) => {
    const turn = event.data.response?.metadata?.qa_turn ?? 'uncorrelated';
    groups.set(turn, (groups.get(turn) ?? 0) + 1);
    return groups;
  }, new Map());
  const turns = test.turns.map((turn, index) => {
    const captured = record.turns[index];
    const id = captured?.value?.requestId;
    const output = captured?.value?.output ?? '';
    const events = record.events.filter(event => event.direction === 'in' &&
      event.data.response_id === id && typeof id === 'string');
    const audio = events.filter(event => event.data.type === 'response.output_audio.delta');
    const bytes = audio.reduce((total, event) => total + Buffer.from(event.data.delta, 'base64').length, 0);
    const inputItem = captured?.value?.itemId;
    const committed = record.events.find(event => event.data.type === 'input_audio_buffer.committed' && event.data.item_id === inputItem);
    const inputTranscript = record.events.find(event => event.data.type === 'conversation.item.input_audio_transcription.completed' && event.data.item_id === inputItem);
    const outputDone = events.some(event => event.data.type === 'response.output_audio.done');
    const interruption = turn.interrupt && record.variant === 'audio';
    return { requestRef: brief(id), itemRef: brief(inputItem), receivedAudioBytes: bytes,
      inputTranscriptionObserved: Boolean(inputTranscript), inputCommitObserved: Boolean(committed),
      finishedAudio: outputDone, clipBytes: captured?.clipBytes ?? null, firstAudioMs: audio.length ? audio[0].atMs - captured.finishedSendingMs : null,
      correct: turn.expected === null ? interruption ? captured?.value?.interrupted === true : Boolean(output) :
        normalizeValue(output, test.kind) === normalizeValue(turn.expected, test.kind),
      transportValid: Boolean(id) && (record.variant === 'text' || Boolean(committed && bytes > 0 && (interruption ? captured.value.interrupted : outputDone))) };
  });
  const valid = record.connection === 'completed' && turns.every(turn => turn.transportValid);
  const duplicates = [...duplicateTurns].reduce((count, [turn, n]) => count + (turn === 'uncorrelated' ? n : Math.max(0, n - 1)), 0);
  const latencies = turns.map(turn => turn.firstAudioMs).filter(Number.isFinite).sort((a, b) => a - b);
  const middle = Math.floor(latencies.length / 2);
  return { valid, pass: valid && duplicates === 0 && turns.every(turn => turn.correct), duplicates, turns,
    latency: latencies.length ? { n: latencies.length, medianMs: (latencies[middle] + latencies[Math.floor((latencies.length - 1) / 2)]) / 2,
      rangeMs: [latencies[0], latencies.at(-1)] } : null,
    transport: record.transport ?? 'native ws', route: 'wss://api.openai.com/v1/realtime', sentAt: record.startedAt,
    sessionRef: brief(record.sessionId), reportedModel: record.reportedModel ?? null, connection: record.connection };
}
