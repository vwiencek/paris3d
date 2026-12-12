import { defineConfig } from 'vite';
import { viteStaticCopy } from 'vite-plugin-static-copy';

const cesiumSource = 'node_modules/cesium/Build/Cesium';

// Cesium loads its workers, assets and widget CSS at runtime from CESIUM_BASE_URL
// (set in index.html), so they are copied next to the app as plain files.
export default defineConfig({
  base: './',
  plugins: [
    viteStaticCopy({
      targets: ['ThirdParty', 'Workers', 'Assets', 'Widgets'].map((dir) => ({
        src: `${cesiumSource}/${dir}`,
        dest: 'cesiumStatic',
        // keep 'Workers/…' but drop the 'node_modules/cesium/Build/Cesium/' prefix
        rename: { stripBase: 4 },
      })),
    }),
  ],
});
