export function fail(statusCode, message, code) {
  throw Object.assign(new Error(message), { statusCode, code });
}
