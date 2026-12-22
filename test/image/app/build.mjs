// Stands in for `vite build`: it needs a dev dependency, as Vite is one.
import { mkdirSync, writeFileSync } from "node:fs";
import { clsx } from "clsx";

mkdirSync("dist", { recursive: true });
writeFileSync("dist/index.html", `<!doctype html><title>${clsx("image", "test")}</title>\n`);
