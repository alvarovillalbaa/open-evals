export const WORKSPACE_LOGIN_PASSWORD_BYTES = 1024;
export const WORKSPACE_LOGIN_BODY_BYTES = 8192;

export function isWorkspaceLoginEmail(value: unknown): value is string {
  return typeof value === "string" && value.length <= 254 && /^[^\s@\u0000-\u001f\u007f]+@[^\s@\u0000-\u001f\u007f]+$/u.test(value);
}

export function readWorkspaceLoginCredentials(value: unknown) {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2 ||
      !("email" in value) || !("password" in value)) return undefined;
  const { email, password } = value;
  if (!isWorkspaceLoginEmail(email) || typeof password !== "string" || !password ||
      /[\r\n\u0000]/.test(password) || new TextEncoder().encode(password).byteLength > WORKSPACE_LOGIN_PASSWORD_BYTES) {
    return undefined;
  }
  return { email, password };
}
