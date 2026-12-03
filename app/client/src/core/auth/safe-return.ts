export function safeReturn(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return '/';
  let decoded = value;
  try {
    for (let i = 0; i < 3; i += 1) decoded = decodeURIComponent(decoded);
  } catch {
    return '/';
  }
  if (decoded.startsWith('//') || /[\\\u0000- ]/u.test(decoded) || decoded.startsWith('/login'))
    return '/';
  return value;
}
