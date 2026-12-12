/**
 * The trees of Paris (opendata.paris.fr "les-arbres", © Ville de Paris, ODbL), pre-downloaded by
 * scripts/fetch-trees.mjs into arbres.bin, bucketed on the building tile grid.
 */
export interface Tree {
  lon: number;
  lat: number;
  /** metres; 0 when unknown */
  height: number;
  /** trunk girth at 1 m, centimetres; 0 when unknown */
  girth: number;
}

// Must match the building tile grid (DLON, DLAT in buildings.ts).
const TREE_DLON = 0.004;
const TREE_DLAT = 0.003;

let buckets: Map<string, Tree[]> | null = null;

export const treesReady: Promise<void> = (async () => {
  buckets = new Map();
  try {
    const res = await fetch('./arbres.bin');
    const type = res.headers.get('content-type') ?? '';
    if (!res.ok || type.includes('html')) return;
    const v = new Float32Array(await res.arrayBuffer());
    for (let i = 0; i + 3 < v.length; i += 4) {
      const t = { lon: v[i], lat: v[i + 1], height: v[i + 2], girth: v[i + 3] };
      const key = `${Math.floor(t.lon / TREE_DLON)}:${Math.floor(t.lat / TREE_DLAT)}`;
      let list = buckets.get(key);
      if (!list) buckets.set(key, (list = []));
      list.push(t);
    }
  } catch {
    // no trees file: the city just has no trees
  }
})();

export function treesInTile(ix: number, iy: number): Tree[] {
  return buckets?.get(`${ix}:${iy}`) ?? [];
}
