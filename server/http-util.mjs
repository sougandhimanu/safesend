// Small HTTP helpers shared by the demo API and the partner API.
export const MAX_CHARS = 4000;

export const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

/** Returns the parsed JSON object, or undefined after sending an error response. */
export async function readJson(req, res, headers = {}) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_CHARS * 4 + 4000) return json(res, 413, { error: 'request too large' }, headers);
  }
  try {
    const parsed = JSON.parse(body || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch { /* fall through */ }
  return json(res, 400, { error: 'expected a JSON object, e.g. {"text": "..."}' }, headers);
}

/** Validates body.text: a string of at most MAX_CHARS. Returns it, or undefined after sending an error. */
export function textOf(body, res, headers = {}) {
  const text = String(body.text ?? '');
  if (text.length > MAX_CHARS) return json(res, 413, { error: `message longer than ${MAX_CHARS} characters` }, headers);
  return text;
}
