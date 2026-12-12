# Paris 3D

Navigate Paris in 3D in the browser (CesiumJS), with free IGN open data only:
buildings from BD TOPO, relief from RGE ALTI, aerial photos from BD ORTHO and the IGN map. No API key.

## Run

```sh
npm install
node scripts/fetch-buildings.mjs   # once, ~1 h: Paris buildings into public/batiments (resumable)
node scripts/fetch-terrain.mjs     # once, ~1 min: Paris relief into public/terrain (6 MB)
node scripts/fetch-trees.mjs       # once, ~1 min: the 220 000 trees of Paris into public/arbres.bin
npx vite                           # http://localhost:5173
scripts/publish.sh                 # build and push to GitHub Pages (gh-pages branch)
```

Without the downloads the app still works: it calls the IGN services live, which rate-limit
(HTTP 429), so it is slower and the photo appears late.

## Controls

- **Carte**: drag, wheel, right-drag to tilt; click a building to see its card.
- On a phone: joystick bottom-left to move, drag to look, tap a building for its card.
- **Vol libre** / **À pied**: click the view to steer with the mouse, `Z Q S D` (or `W A S D`) to move,
  `Maj` faster; in flight `Espace`/`C` go up and down. Click aims at the building in the centre.
  `Échap` frees the mouse. In walk mode, buildings block the way.

## Data

Buildings, relief, photos © IGN, Licence Ouverte Etalab; trees © Ville de Paris, ODbL. Credit both
wherever the app is shown. Facades (windows, balconies, mansards) are drawn from each building's
floor count, materials and age, not from photos. No open data covers
building interiors.
