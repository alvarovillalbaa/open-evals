import { randomUUID } from 'node:crypto';

function answer(instructions, input) {
  const matches = input.startsWith('follow-up:')
    ? instructions.includes('Add a routing hint.')
    : instructions.includes('Include a category.') && instructions.includes('Include urgency.');
  return JSON.stringify({ value: Number(matches) });
}

export function openaiRuntime({ model, budgetMicrousd, append }) {
  let liability = 0;
  return {
    get liabilityMicrousd() { return liability; },
    async call({ role, instructions, input, maxOutputTokens, signal }) {
      signal.throwIfAborted();
      if (role !== 'candidate' || maxOutputTokens !== 64 || liability + 1 > budgetMicrousd) {
        throw new Error('Unexpected optimizer probe call');
      }
      const id = randomUUID();
      liability += 1;
      await append({ type: 'provider-reservation', id, model, amount: 1, liability });
      const text = answer(instructions, input);
      await append({ type: 'provider-usage', id, model, responseId: id, estimatedMicrousd: 1, liability });
      return { text, requestId: id };
    },
  };
}
