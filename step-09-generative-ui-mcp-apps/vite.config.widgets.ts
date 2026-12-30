import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";

export default defineConfig({
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: "dist/widgets",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        "sales-chart": "widgets/sales-chart/index.html",
        "orders-table": "widgets/orders-table/index.html",
        "order-form": "widgets/order-form/index.html",
      },
    },
  },
});
