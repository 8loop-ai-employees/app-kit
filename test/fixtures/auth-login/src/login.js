export async function login(email, password) {
  return fetch("https://acme.8loop.ai/api/v1/auth/login", { method: "POST", body: JSON.stringify({ email, password }) });
}
