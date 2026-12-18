export function remember(res, token) {
  res.cookie("session", token, { httpOnly: true });
}
