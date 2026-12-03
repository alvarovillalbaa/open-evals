import { constants } from "node:fs";
import { link, open, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";

export const ARTIFACT_LIMIT = 32 * 1024 * 1024;
const FILE_CODES = new Set([
  "prompt_file_read_failed", "prompt_file_too_large", "prompt_file_json_invalid", "prompt_file_invalid",
  "prompt_review_endpoint_mismatch", "prompt_file_write_failed", "prompt_file_exists"
]);

export class PromptFileError extends Error {
  readonly code: string;
  constructor(code: string) {
    const safe = FILE_CODES.has(code) ? code : "prompt_file_invalid";
    super(safe);
    this.name = "PromptFileError";
    this.code = safe;
  }
}

export async function readBytes(path: string, maximum: number, privateFile = false): Promise<Buffer> {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || privateFile && (info.mode & 0o077) !== 0) throw new PromptFileError("prompt_file_read_failed");
      if (info.size > maximum) throw new PromptFileError("prompt_file_too_large");
      const chunks: Buffer[] = [];
      let size = 0;
      while (true) {
        const chunk = Buffer.alloc(Math.min(64 * 1024, maximum + 1 - size));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (bytesRead === 0) break;
        size += bytesRead;
        if (size > maximum) throw new PromptFileError("prompt_file_too_large");
        chunks.push(chunk.subarray(0, bytesRead));
      }
      return Buffer.concat(chunks, size);
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof PromptFileError) throw error;
    throw new PromptFileError("prompt_file_read_failed");
  }
}

/** Publish a complete private file atomically, without replacing any existing path. */
export async function writePrivateBytes(path: string, bytes: Buffer, maximum = ARTIFACT_LIMIT): Promise<"created" | "unchanged"> {
  if (bytes.length > maximum) throw new PromptFileError("prompt_file_too_large");
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  let ownedTemporary = false;
  try {
    const handle = await open(temporary, "wx", 0o600);
    ownedTemporary = true;
    try { await handle.writeFile(bytes); await handle.sync(); }
    finally { await handle.close(); }
    try { await link(temporary, path); return "created"; }
    catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      const existing = await readBytes(path, maximum);
      if (existing.equals(bytes)) return "unchanged";
      throw new PromptFileError("prompt_file_exists");
    }
  } catch (error) {
    if (error instanceof PromptFileError) throw error;
    throw new PromptFileError("prompt_file_write_failed");
  } finally { if (ownedTemporary) await unlink(temporary).catch(() => undefined); }
}

function errorCode(error: unknown): unknown { return error && typeof error === "object" && "code" in error ? error.code : undefined; }
