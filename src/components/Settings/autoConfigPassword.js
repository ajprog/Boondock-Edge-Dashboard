// Tab memory only. Never put the secret in browser storage or the settings response.
let saved;

export function rememberPassword(ssid, password) {
  saved = ssid && password ? { ssid, password } : undefined;
}

export function autoConfigPassword(ssid) {
  return saved?.ssid === ssid ? saved?.password : undefined;
}
