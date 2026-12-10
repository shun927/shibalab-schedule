import { cloudflare } from "@cloudflare/vite-plugin";
import { reactRouter } from "@react-router/dev/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare({ viteEnvironment: { name: "ssr" } }), reactRouter()],
  // MonthCalendar is lazy-loaded on desktop viewports, so pre-bundle FullCalendar and icons at startup
  // to avoid late Vite dep re-optimization splitting React / lucide-react contexts during dev.
  optimizeDeps: {
    include: [
      "@fullcalendar/core",
      "@fullcalendar/core/locales/ja",
      "@fullcalendar/daygrid",
      "@fullcalendar/luxon3",
      "@fullcalendar/react",
      "lucide-react",
      "luxon",
    ],
  },
  environments: { ssr: { build: { sourcemap: true } } },
});
