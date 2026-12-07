export function intEnv(name: string, fallback: number, min: number, max: number): number {
  const source = process.env[name];
  if (source === undefined) return fallback;
  const value = /^[0-9]+$/.test(source) ? Number(source) : NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

export function log(event: string, fields: Record<string, string | number | undefined> = {}) {
  process.stdout.write(JSON.stringify({ time: new Date().toISOString(), event, pid: process.pid, ...fields }) + '\n');
}
