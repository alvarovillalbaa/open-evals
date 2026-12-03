/** Parse JSON, requiring each object field name to occur once after escape decoding. */
export function parseJsonWithUniqueKeys(text: string): unknown {
  return parseUniqueJson(text);
}

/** Also retain the original JSON values from the root object's members. */
export function parseJsonWithRootFields(text: string) {
  const fields = new Map<string, string>();
  return { value: parseUniqueJson(text, fields), fields };
}

function parseUniqueJson(text: string, rootFields?: Map<string, string>): unknown {
  const value: unknown = JSON.parse(text);
  const objects: Set<string>[] = [];
  const capture = value && typeof value === "object" && !Array.isArray(value) ? rootFields : undefined;
  let depth = 0;
  let field: { key: string; start: number } | undefined;

  // The native parse has already checked syntax. Scan the source to retain keys
  // that the parsed value would otherwise collapse.
  for (let index = 0; index < text.length; index++) {
    const token = text[index];
    if (capture && depth === 1 && field && (token === "," || token === "}")) {
      capture.set(field.key, text.slice(field.start, index));
      field = undefined;
    }
    if (token === "{" || token === "[") depth++;
    if (token === "}" || token === "]") depth--;
    if (token === "{") {
      objects.push(new Set());
    } else if (token === "}") {
      objects.pop();
    } else if (token === '"') {
      const start = index++;
      while (text[index] !== '"') {
        if (text[index] === "\\") index++;
        index++;
      }
      let next = index + 1;
      while (text[next] === " " || text[next] === "\t" || text[next] === "\r" || text[next] === "\n") next++;
      if (text[next] !== ":") continue;

      const key: string = JSON.parse(text.slice(start, index + 1));
      const fields = objects.at(-1)!;
      if (fields.has(key)) throw new SyntaxError("duplicate JSON object key");
      fields.add(key);
      if (capture && depth === 1) field = { key, start: next + 1 };
    }
  }
  return value;
}
