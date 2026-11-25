/* An open tab (or an iPad home-screen app) keeps running the code it loaded,
 * for days. After a deploy, say so: otherwise fixes silently don't arrive. */
import { toast } from "sonner";

const ENTRY = /\/assets\/index-[\w-]+\.js/;

export function watchForNewVersion() {
  const mine = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/index-"]')?.src.match(ENTRY)?.[0];
  if (!mine) return; // dev server
  let told = false;
  const check = async () => {
    if (told || document.hidden) return;
    try {
      const html = await (await fetch("/index.html", { cache: "no-store" })).text();
      const latest = html.match(ENTRY)?.[0];
      if (!latest || latest === mine) return;
      told = true;
      toast("OpenStudy was updated", {
        duration: Infinity,
        action: { label: "Reload", onClick: () => location.reload() },
      });
    } catch {
      /* offline: try again later */
    }
  };
  document.addEventListener("visibilitychange", () => void check());
  setInterval(() => void check(), 60_000);
}
