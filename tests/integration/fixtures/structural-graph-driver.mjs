
  export async function runSystemNode({ node, evidence }) {
    await new Promise(resolve => setTimeout(resolve, 3));
    const label = node.id === 'receiver' ? evidence.dependencies[0]?.output.label : node.id;
    return { adapter: node.adapter, provider: node.provider, model: node.model, requestId: crypto.randomUUID(),
      output: { label, guard: true } };
  }
