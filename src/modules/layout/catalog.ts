import { z } from 'zod';

/**
 * Catálogo de secciones y de los bloques opcionales de cada una. Cuenta no está: siempre es visible.
 * Añadir una sección o un bloque aquí no necesita migración: `normalizeLayout` completa lo guardado al leerlo.
 */
export const CATALOG = {
  objetivos: [],
  finanzas: ['ingesta', 'simulador'],
  /** Resumen del resto de secciones activas; en el centro del menú. */
  inicio: [],
  fitness: ['rutina', 'suplementos', 'salud'],
} as const satisfies Record<string, readonly string[]>;

export type SectionId = keyof typeof CATALOG;
const SECTION_IDS = Object.keys(CATALOG) as [SectionId, ...SectionId[]];
const BLOCK_IDS = Object.values(CATALOG).flat() as [string, ...string[]];

export const LayoutSchema = z.object({
  version: z.literal(1),
  /** Sección que se abre al entrar. */
  home: z.enum(SECTION_IDS),
  /** En el orden del menú. */
  sections: z.array(z.object({ id: z.enum(SECTION_IDS), enabled: z.boolean(), blocks: z.array(z.enum(BLOCK_IDS)).max(20) })).max(20),
});
export type Layout = z.infer<typeof LayoutSchema>;

/**
 * Deja el layout coherente con el catálogo: una entrada por sección (las que falten, al final y desactivadas),
 * solo bloques de su sección y un inicio activo. Devuelve null si no queda ninguna sección activa.
 */
export function normalizeLayout(input: Layout): Layout | null {
  const sections: Layout['sections'] = [];
  for (const s of input.sections) {
    if (!(s.id in CATALOG) || sections.some((x) => x.id === s.id)) continue;
    const known: readonly string[] = CATALOG[s.id];
    sections.push({ id: s.id, enabled: s.enabled, blocks: known.filter((b) => s.blocks.includes(b)) });
  }
  for (const id of SECTION_IDS) if (!sections.some((s) => s.id === id)) sections.push({ id, enabled: false, blocks: [...CATALOG[id]] });
  const active = sections.filter((s) => s.enabled);
  if (!active.length) return null;
  return { version: 1, home: active.some((s) => s.id === input.home) ? input.home : active[0]!.id, sections };
}
