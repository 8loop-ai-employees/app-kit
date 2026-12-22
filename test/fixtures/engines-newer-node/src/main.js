import { apiFetch, signIn } from "@8loop/app-kit/browser";

await signIn();

// The browser may poll: only the server's scheduling is constrained.
setInterval(async () => {
  const res = await apiFetch("/api/reports");
  document.querySelector("#count").textContent = String((await res.json()).data.length);
}, 30_000);
