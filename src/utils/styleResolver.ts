import { CardStyleDefinition, ResolvedCardStyle, TemplateField } from '../types/template';

export const DEFAULT_TITLE_FIELD_ID = 'title';
export const DEFAULT_TITLE_VALUE = 'New Card';

function ensureDefaultTitleField(fields: TemplateField[]): TemplateField[] {
  const existing = fields.find((field) => field.id === DEFAULT_TITLE_FIELD_ID);
  if (existing) {
    // Keep the field present but enforce the system behavior requested for it.
    return fields.map((field) =>
      field.id === DEFAULT_TITLE_FIELD_ID
        ? {
            ...field,
            type: 'text',
            label: field.label || 'Titre',
            defaultValue:
              typeof field.defaultValue === 'string' && field.defaultValue.length > 0
                ? field.defaultValue
                : DEFAULT_TITLE_VALUE,
            hidden: true,
            editableInCard: true,
          }
        : field,
    );
  }
  return [
    {
      id: DEFAULT_TITLE_FIELD_ID,
      label: 'Titre',
      type: 'text',
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      defaultValue: DEFAULT_TITLE_VALUE,
      hidden: true,
      editableInCard: true,
    },
    ...fields,
  ];
}

/**
 * Resolves a style by recursively merging parent styles defined via `basedOn`.
 * Child fields with the same `id` override parent fields; new child fields are appended.
 */
export function resolveCardStyle(
  styleKey: string,
  allStyles: CardStyleDefinition[],
  visited: Set<string> = new Set(),
): ResolvedCardStyle {
  if (visited.has(styleKey)) {
    throw new Error(`Boucle d'héritage détectée (basedOn) sur le style "${styleKey}".`);
  }
  visited.add(styleKey);

  const current = allStyles.find((s) => s.key === styleKey);
  if (!current) {
    // An empty pack still needs a paintable fallback; a missing key on a real
    // pack is a data error and must not silently render with a random style.
    if (styleKey === '' && allStyles.length === 0) {
      return {
        key: 'default',
        name: 'Défaut',
        width: 375,
        height: 525,
        backgroundColor: '#1e293b',
        borderColor: '#f59e0b',
        fields: ensureDefaultTitleField([]),
      };
    }
    throw new Error(`Le style "${styleKey}" est absent du template chargé.`);
  }

  if (!current.basedOn) {
    return {
      key: current.key,
      name: current.name,
      width: current.width ?? 375,
      height: current.height ?? 525,
      backgroundColor: current.backgroundColor ?? '#1e293b',
      borderColor: current.borderColor ?? '#f59e0b',
      fields: ensureDefaultTitleField(current.fields.map((f) => ({ ...f }))),
    };
  }

  const parent = resolveCardStyle(current.basedOn, allStyles, visited);

  const mergedFieldsMap = new Map<string, TemplateField>();
  for (const pf of parent.fields) {
    mergedFieldsMap.set(pf.id, { ...pf });
  }
  for (const cf of current.fields) {
    const existing = mergedFieldsMap.get(cf.id);
    if (existing) {
      // z-only overrides preserve every inherited property (including future
      // parent edits) and change just the stacking order.
      mergedFieldsMap.set(cf.id, cf.zOnly ? { ...existing, z: cf.z } : { ...existing, ...cf });
    } else {
      mergedFieldsMap.set(cf.id, { ...cf });
    }
  }

  return {
    key: current.key,
    name: current.name,
    basedOn: current.basedOn,
    width: current.width ?? parent.width,
    height: current.height ?? parent.height,
    backgroundColor: current.backgroundColor ?? parent.backgroundColor,
    borderColor: current.borderColor ?? parent.borderColor,
    fields: ensureDefaultTitleField(Array.from(mergedFieldsMap.values())),
  };
}
