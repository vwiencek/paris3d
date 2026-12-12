import type { Building } from './buildings';

// Materials codes of the land registry (fichiers fonciers), one digit per material.
const WALLS: Record<string, string> = {
  '1': 'pierre', '2': 'meulière', '3': 'béton', '4': 'brique', '5': 'aggloméré', '6': 'bois', '9': 'autre',
};
const ROOFS: Record<string, string> = {
  '1': 'tuiles', '2': 'ardoises', '3': 'zinc ou aluminium', '4': 'béton', '9': 'autre',
};

function materials(code: string | null, table: Record<string, string>): string | null {
  if (!code) return null;
  const names = [...new Set(code.split('').map((d) => table[d]).filter(Boolean))];
  return names.length ? names.join(', ') : null;
}

const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** The building card, as HTML. Unknown fields are left out rather than shown empty. */
export function describe(b: Building): string {
  const p = b.props;
  const title = p.nature && p.nature !== 'Indifférenciée' ? p.nature : p.usage_1 ?? 'Bâtiment';
  const usage = [p.usage_1, p.usage_2].filter(Boolean).join(' · ');
  const year = p.date_d_apparition ? p.date_d_apparition.slice(0, 4) : null;
  const height = p.hauteur ?? Math.round(b.top - b.base - 2);
  const rows: [string, string | number | null][] = [
    ['Usage', usage || null],
    ['Apparu en', year],
    ['Hauteur', `${height.toLocaleString('fr-FR')} m`],
    ['Étages', p.nombre_d_etages],
    ['Logements', p.nombre_de_logements],
    ['Murs', materials(p.materiaux_des_murs, WALLS)],
    ['Toiture', materials(p.materiaux_de_la_toiture, ROOFS)],
    ['Altitude au sol', p.altitude_minimale_sol != null ? `${Math.round(p.altitude_minimale_sol)} m` : null],
    ['Identifiant RNB', p.identifiants_rnb],
  ];
  const body = rows
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => `<dt>${k}</dt><dd>${esc(String(v))}</dd>`)
    .join('');
  return `
    <header><h2>${esc(title)}</h2><button class="close" title="Fermer">×</button></header>
    <dl>${body}</dl>
    <p class="note">Intérieur : aucune donnée ouverte pour ce bâtiment.</p>
    <p class="src">Source : IGN BD TOPO® · ${esc(p.cleabs)}</p>`;
}
