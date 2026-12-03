export const gatewayModels = new Map([
  ['anthropic/claude-haiku-4.5', [2, 10]],
  ['google/gemini-2.5-flash', [0.6, 5]],
  ['openai/gpt-5-mini', [0.5, 4]],
  ['mistral/mistral-small', [0.3, 1.2]],
  ['deepseek/deepseek-v3.2', [1.24, 3.7]],
  ['anthropic/claude-fable-5.2', [16, 80]],
  ['anthropic/claude-opus-5.5', [8, 40]],
  ['deepseek/deepseek-v4.1-flash', [0.6, 2.4]],
  ['google/gemini-3.8-flash', [1.5, 7.5]],
  ['meta/llama-4-maverick', [0.48, 1.94]],
  ['mistral/mistral-large-4', [1.4, 4.2]],
  ['moonshotai/kimi-k2.6', [1.9, 8]],
  ['openai/gpt-6-luna', [0.2, 1]],
  ['openai/gpt-6.2-sol', [4, 20]],
  ['zai/glm-5.3', [2.8, 8.8]],
  ['anthropic/claude-haiku-5.5', [0.2, 1]],
  ['anthropic/claude-sonnet-5.5', [4, 20]],
  ['deepseek/deepseek-v4.1-flash-1017', [0.6, 2.4]],
  ['google/gemini-4-hydrogen', [3, 15]],
  ['meta/muse-ember', [0.2, 1]],
  ['meta/muse-wonder-1.0', [8, 40]],
  ['moonshotai/kimi-k3.1-pro', [4, 20]],
  ['openai/gpt-6.2-astra', [16, 80]],
  ['zai/glm-5.3-flashx', [0.74, 2.5]],
  ['zai/glm-5.3-flashx-legal', [0.74, 2.5]],
  ['alibaba/qwen4-max', [3, 9]],
  ['deepseek/deepseek-v4-pro-0813', [1.32, 3.96]],
  ['google/gemini-4-carbon', [4, 20]],
  ['inception/mercury-3', [0.2, 0.7]],
  ['meituan/longcat-2.5', [0.6, 2.4]],
  ['minimax/minimax-m3.1-flash', [0.3, 1.2]],
  ['nvidia/nemotron-3.5-super-vl', [0.4, 1]],
  ['spacexai/grok-4.7', [4, 12]],
  ['tencent/hy4', [0.834, 2.501]],
  ['tencent/hy4-flash', [0.07, 0.281]],
  ['thinkingmachines/inkling-2-small', [0.6, 2]],
  ['xiaomi/mimo-v2.6-pro', [0.87, 1.74]],
]);

const maxTokens = 2048;
const messagesFor = (instructions, input) =>
  [{ role: 'system', content: instructions }, { role: 'user', content: JSON.stringify(input) }];
const maxInput = messages => Buffer.byteLength(JSON.stringify(messages)) + 2048;
const cost = (model, input, output) => {
  const [inputRate, outputRate] = gatewayModels.get(model);
  return Math.ceil(input * inputRate + output * outputRate);
};

export function gatewayReservation(model, instructions, input) {
  return cost(model, maxInput(messagesFor(instructions, input)), maxTokens);
}

export function gateway(key, cap, append, { maxTargetTokens = maxTokens, requireModelReceipt = false } = {}) {
  let committed = 0;
  let stopped = false;
  return model => async ({ stage, instructions, input, signal }) => {
    if (stopped) throw new Error('The Gateway campaign stopped after a transport or accounting failure');
    const messages = messagesFor(instructions, input);
    const inputCeiling = maxInput(messages);
    const outputCeiling = stage === 'target' ? maxTargetTokens : maxTokens;
    const reserved = cost(model, inputCeiling, outputCeiling);
    if (committed + reserved > cap) throw new Error('Gateway campaign budget would be exceeded');
    committed += reserved;
    const callId = crypto.randomUUID();
    await append({ stage, model, callId, reservedMicrousd: reserved, committedMicrousd: committed });
    try {
      const response = await fetch('https://ai-gateway.vercel.sh/v1/chat/completions', {
        method: 'POST', redirect: 'error', signal,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages, max_tokens: outputCeiling }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        await append({ stage, model, callId, status: response.status });
        throw new Error('Gateway returned an HTTP error');
      }
      const body = await response.json();
      const inputTokens = body.usage?.prompt_tokens;
      const outputTokens = body.usage?.completion_tokens;
      if (![inputTokens, outputTokens].every(count => Number.isSafeInteger(count) && count >= 0)) {
        throw new Error('Gateway response lacks token accounting');
      }
      const estimatedMicrousd = cost(model, inputTokens, outputTokens);
      committed += estimatedMicrousd - reserved;
      await append({ stage, model, callId, inputTokens, outputTokens, estimatedMicrousd, committedMicrousd: committed,
        providerRequestId: response.headers.get('x-request-id'), providerResponseId: body.id });
      if (inputTokens > inputCeiling || outputTokens > outputCeiling || committed > cap) throw new Error('Gateway exceeded the campaign reservation');
      return { model: requireModelReceipt ? body.model : body.model ?? model, provider: 'vercel-ai-gateway', requestId: body.id,
        output: body.choices?.[0]?.message?.content, inputTokens, outputTokens };
    } catch (error) {
      if (error.message === 'Gateway response lacks token accounting' || error.message === 'Gateway exceeded the campaign reservation') stopped = true;
      throw error;
    }
  };
}
