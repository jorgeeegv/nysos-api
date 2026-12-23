import { describe, expect, it } from 'vitest';
import { normalizeLayout, type Layout } from './catalog.js';

const layout = (p: Partial<Layout>): Layout => ({ version: 1, home: 'finanzas', sections: [{ id: 'finanzas', enabled: true, blocks: [] }], ...p });

describe('normalizeLayout', () => {
  it('completa las secciones que faltan, desactivadas y al final', () => {
    const l = normalizeLayout(layout({}))!;
    expect(l.sections.map((s) => [s.id, s.enabled])).toEqual([
      ['finanzas', true],
      ['objetivos', false],
      ['inicio', false],
      ['fitness', false],
    ]);
  });
  it('quita bloques de otra sección y secciones repetidas', () => {
    const l = normalizeLayout(
      layout({
        sections: [
          { id: 'finanzas', enabled: true, blocks: ['simulador', 'rutina', 'simulador'] },
          { id: 'finanzas', enabled: false, blocks: [] },
        ],
      }),
    )!;
    expect(l.sections.filter((s) => s.id === 'finanzas')).toEqual([{ id: 'finanzas', enabled: true, blocks: ['simulador'] }]);
  });
  it('si el inicio está desactivado usa la primera sección activa', () => {
    expect(normalizeLayout(layout({ home: 'fitness' }))?.home).toBe('finanzas');
  });
  it('rechaza un layout sin secciones activas', () => {
    expect(normalizeLayout(layout({ sections: [] }))).toBeNull();
  });
});
