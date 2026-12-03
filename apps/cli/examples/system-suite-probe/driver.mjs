export async function runSystemNode({ node, evidence }) {
  let output;
  switch (node.id) {
    case 'classify':
      output = evidence.input.topic === 'arrival' ? 'support' : 'other';
      break;
    case 'prioritize':
      output = evidence.input.urgent ? 'high' : 'normal';
      break;
    case 'assemble':
      output = evidence.dependencies.map(({ output }) => output).join(':');
      break;
    default:
      throw new Error('Unknown synthetic probe node');
  }
  return { adapter: node.adapter, provider: node.provider, model: node.model, requestId: `probe-${node.id}`, output };
}
