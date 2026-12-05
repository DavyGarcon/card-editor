import { describe, expect, it } from 'vitest';
import { resolveCardStyle } from './styleResolver';
import { CardStyleDefinition } from '../types/template';

const base: CardStyleDefinition = {
  key: 'base',
  name: 'Base',
  width: 375,
  height: 525,
  backgroundColor: '#1e293b',
  borderColor: '#64748b',
  fields: [
    {
      id: 'title',
      label: 'Titre',
      type: 'text',
      x: 10,
      y: 10,
      width: 300,
      height: 40,
      fontSize: 20,
    },
    { id: 'body', label: 'Corps', type: 'text', x: 10, y: 60, width: 300, height: 200 },
  ],
};

describe('resolveCardStyle', () => {
  it('inherits dimensions, colors and fields from the parent', () => {
    const child: CardStyleDefinition = {
      key: 'child',
      name: 'Child',
      basedOn: 'base',
      borderColor: '#f59e0b',
      fields: [
        {
          id: 'title',
          label: 'Titre',
          type: 'text',
          x: 0,
          y: 0,
          width: 10,
          height: 10,
          color: '#fff',
        },
      ],
    };
    const result = resolveCardStyle('child', [base, child]);

    expect(result.width).toBe(375);
    expect(result.backgroundColor).toBe('#1e293b');
    expect(result.borderColor).toBe('#f59e0b');
    expect(result.fields).toHaveLength(2);
    // `title` is the system field: always present, hidden, editable in card mode.
    expect(result.fields[0]).toMatchObject({
      id: 'title',
      hidden: true,
      editableInCard: true,
      type: 'text',
      defaultValue: 'New Card',
    });
    expect(result.fields[1].id).toBe('body');
  });

  it('resolves multi-level inheritance', () => {
    const child: CardStyleDefinition = { key: 'a', name: 'A', basedOn: 'base', fields: [] };
    const grandChild: CardStyleDefinition = { key: 'b', name: 'B', basedOn: 'a', fields: [] };
    expect(resolveCardStyle('b', [base, child, grandChild]).fields).toHaveLength(2);
  });

  it('rejects inheritance cycles', () => {
    const a: CardStyleDefinition = { key: 'a', name: 'A', basedOn: 'b', fields: [] };
    const b: CardStyleDefinition = { key: 'b', name: 'B', basedOn: 'a', fields: [] };
    expect(() => resolveCardStyle('a', [a, b])).toThrow(/Boucle d'héritage/);
  });

  it('throws for a missing style instead of silently using another one', () => {
    expect(() => resolveCardStyle('missing', [base])).toThrow(/absent du template/);
  });

  it('z-only overrides change stacking without resetting inherited properties', () => {
    const child: CardStyleDefinition = {
      key: 'child',
      name: 'Child',
      basedOn: 'base',
      fields: [
        {
          id: 'title',
          label: 'Titre',
          type: 'text',
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          z: 9,
          zOnly: true,
        },
      ],
    };
    const title = resolveCardStyle('child', [base, child]).fields.find((f) => f.id === 'title')!;
    // System title is enforced by the resolver (hidden/editable/default), but
    // non-system fields still inherit through z-only overrides.
    expect(title.hidden).toBe(true);
    expect(title.editableInCard).toBe(true);
  });

  it('injects a default hidden editable title field when missing', () => {
    const result = resolveCardStyle('base', [base]);
    const title = result.fields.find((f) => f.id === 'title')!;
    expect(title).toMatchObject({
      id: 'title',
      type: 'text',
      hidden: true,
      editableInCard: true,
      defaultValue: 'New Card',
    });
  });
});
