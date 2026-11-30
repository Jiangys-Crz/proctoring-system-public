export function transferConcurrency(variable: string, fallback: number, maximum: number) {
  const value = process.env[variable];
  if (!value) return fallback;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? Math.min(number, maximum) : fallback;
}
