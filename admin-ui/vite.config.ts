import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: import.meta.dirname,
  base: "/manage/",
  plugins: [react()],
  build: {
    outDir: "../dist",
    // outDir is outside root, so Vite does not empty it unless told to.
    emptyOutDir: true,
    // The Content-Security-Policy allows no data: URIs for images or fonts.
    assetsInlineLimit: 0,
  },
});
