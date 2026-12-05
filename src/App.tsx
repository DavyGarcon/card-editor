import React, { useState, useRef, useMemo, useEffect, useLayoutEffect, useCallback } from 'react';
import { Stage, Layer, Rect } from 'react-konva';
import Konva from 'konva';
import {
  RichTextEditor,
  loadGoogleFont,
  loadTemplateFonts,
  DEFAULT_GAMING_FONTS,
  ImageCropper,
  ColorPicker,
  DeckIOControls,
  TemplateIOControls,
  ErrorBanner,
  ZoomToolbar,
  ScriptHelpPanel,
  PdfOptionsDialog,
  type PdfPrintOptions,
} from './components';
import {
  Download,
  Upload,
  Plus,
  Trash2,
  Layers,
  LayoutTemplate,
  PenTool,
  Type,
  Square,
  List,
  Image as ImageIcon,
  GitBranch,
  Copy,
  SquareCheck,
  HelpCircle,
} from 'lucide-react';
import {
  CardStyleDefinition,
  CardTemplatePack,
  CHECKBOX_CHECKED_VALUE,
  CHECKBOX_UNCHECKED_VALUE,
  FieldType,
  isCheckboxChecked,
  SelectOption,
  TemplateField,
} from './types/template';
import { resolveCardStyle, DEFAULT_TITLE_FIELD_ID, DEFAULT_TITLE_VALUE } from './utils/styleResolver';
import { duplicateFieldInStyle } from './utils/duplicateField';
import { TEMPLATE_DPI, templateWidthToMm } from './utils/printSize';
import { evaluateFieldScript } from './utils/scriptEvaluator';
import { DraggableFieldNode } from './components/DraggableFieldNode';
import { ErrorBoundary } from './components/ErrorBoundary';
import { inputStyle, labelStyle, smallBtnStyle, toolBtnStyle } from './components/uiStyles';
import { Line } from 'react-konva';
import {
  getLineGuideStops,
  getObjectSnappingEdges,
  getGuides,
  GuideLineRender,
} from './utils/snapGuides';
import { Printer, RotateCcw } from 'lucide-react';
import { exportDeckToPdf } from './utils/pdfExporter';
import { renderCardToDataUrl } from './utils/cardRenderer';
import { loadTemplateFile, saveTemplateFile, type TemplateSession } from './io/templateIO';
import { loadDeckFile, saveDeckFile, type DeckSession } from './io/deckIO';
import { isImageRef, pruneImages, storeImageDataUrl } from './io/imageStore';
import { slugify } from './io/formats';
import { loadWorkspace, saveWorkspace } from './io/workspaceStorage';
import { useUndoableDocument, type DocumentSnapshot } from './hooks/useUndoableDocument';
import { BUILT_IN_TEMPLATES, EMPTY_PACK } from './data';
import { STRINGS } from './i18n/strings';
import { clampNumber } from './utils/numbers';
import { computeFitZoom } from './utils/zoom';
import {
  getImageLinkDescendants,
  getImageLinkGroups,
  getImageLinkRootId,
  getLinkedImageIds,
  getSharedImageSource,
  isImageLinkRoot,
  isImageSourceEditableInCard,
  resolveImageLinkRoot,
  wouldCreateImageLinkCycle,
} from './utils/imageLinks';

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 2;
const MIN_FIT_ZOOM = 0.01;
// Matches the padding of `.stage-scroll` in index.css.
const STAGE_SCROLL_PADDING = 16;

/** Applies a field edit to the active style, creating a local override if needed. */
function applyFieldUpdates(
  pack: CardTemplatePack,
  styleKey: string,
  resolvedFields: TemplateField[],
  fieldId: string,
  updates: Partial<TemplateField>,
): CardTemplatePack {
  const hasNonZUpdate = Object.keys(updates).some((key) => key !== 'z' && key !== 'zOnly');
  const effectiveUpdates =
    hasNonZUpdate && updates.zOnly !== false ? { ...updates, zOnly: false } : updates;
  return {
    ...pack,
    styles: pack.styles.map((style) => {
      if (style.key !== styleKey) return style;
      const existsLocally = style.fields.some((field) => field.id === fieldId);
      if (existsLocally) {
        return {
          ...style,
          fields: style.fields.map((field) =>
            field.id === fieldId ? { ...field, ...effectiveUpdates } : field,
          ),
        };
      }
      const baseField = resolvedFields.find((field) => field.id === fieldId);
      if (!baseField) return style;
      return { ...style, fields: [...style.fields, { ...baseField, ...effectiveUpdates }] };
    }),
  };
}

/** Fresh-launch document, used only when there is no usable autosave. */
function createDefaultSnapshot(): DocumentSnapshot {
  const template = BUILT_IN_TEMPLATES[0]?.pack ?? EMPTY_PACK;
  return {
    pack: structuredClone(template),
    cards: [],
    activeStyleKey: template.activeStyleKey || template.styles[0]?.key || '',
    activeCardId: '',
    selectedFieldId: null,
    mode: 'card',
  };
}

export default function App() {
  // Every document change is autosaved, so a refresh restores the last edit.
  const [initialSnapshot] = useState(() => loadWorkspace() ?? createDefaultSnapshot());
  const {
    pack,
    setPack,
    cards,
    setCards,
    activeStyleKey,
    activeCardId,
    selectedFieldId,
    mode,
    snapshot,
    setUi,
    setDocument,
    resetDocument,
    undo,
    redo,
  } = useUndoableDocument(initialSnapshot);
  const [activeTemplateId, setActiveTemplateId] = useState(() => {
    const builtIn = BUILT_IN_TEMPLATES.find(
      (template) => template.pack.name === initialSnapshot.pack.name,
    );
    return builtIn?.id ?? '';
  });
  const [pdfOptions, setPdfOptions] = useState<PdfPrintOptions>({
    paperSize: 'a4',
    orientation: 'portrait',
    dpi: TEMPLATE_DPI,
    gapMm: 2,
    marginMm: 10,
    drawCropMarks: true,
  });
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [dismissedStyleError, setDismissedStyleError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [fitVersion, setFitVersion] = useState(0);
  const [showScriptHelp, setShowScriptHelp] = useState(false);
  const [fieldIdDraftState, setFieldIdDraftState] = useState<{ id: string; value: string }>({
    id: '',
    value: '',
  });
  const [draggedComponentId, setDraggedComponentId] = useState<string | null>(null);
  const [scriptErrors, setScriptErrors] = useState<Record<string, string>>({});
  const [boundaryKey, setBoundaryKey] = useState(0);
  const [guides, setGuides] = useState<GuideLineRender[]>([]);
  const [cropRequest, setCropRequest] = useState<{
    src: string;
    aspectRatio: number;
    target: { kind: 'card' | 'field'; id: string; fieldId?: string };
  } | null>(null);
  const stageRef = useRef<Konva.Stage>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const zoomSetByUserRef = useRef(false);
  // A fit zoom below 25% lowers the usable minimum so the zoom controls never
  // show an out-of-range value while the whole card is visible.
  const minZoom = Math.min(MIN_ZOOM, zoom);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      zoomSetByUserRef.current = true;
      setZoom((previous) => {
        const factor = event.deltaY < 0 ? 1.1 : 0.9;
        const next = previous * factor;
        return Math.min(MAX_ZOOM, Math.max(minZoom, Math.round(next * 100) / 100));
      });
    };
    viewport.addEventListener('wheel', onWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', onWheel);
  }, [minZoom]);

  // Autosave on every document mutation: pack/styles/fields, cards/deck, and
  // the active selections. Image refs stay in IndexedDB, so this is cheap.
  useEffect(() => {
    saveWorkspace({ pack, cards, activeStyleKey, activeCardId, selectedFieldId, mode });
  }, [pack, cards, activeStyleKey, activeCardId, selectedFieldId, mode]);

  const activeCard = cards.find((c) => c.id === activeCardId) || cards[0];
  // One style selection for both modes: choosing a card selects its style, and
  // editing a style in Template mode keeps it selected when switching back.
  const currentStyleKey = activeStyleKey;

  const styleResolution = useMemo(() => {
    if (pack.styles.length === 0) {
      return {
        style: {
          key: 'default',
          name: 'Défaut',
          width: 375,
          height: 525,
          backgroundColor: '#1e293b',
          borderColor: '#f59e0b',
          fields: [],
        },
        error: 'Le template ne contient aucun style.',
      };
    }
    try {
      return {
        style: resolveCardStyle(currentStyleKey, pack.styles),
        error: null as string | null,
      };
    } catch (err) {
      return {
        style: resolveCardStyle(pack.styles[0].key, pack.styles),
        error: err instanceof Error ? err.message : 'Erreur de résolution du style',
      };
    }
  }, [currentStyleKey, pack.styles]);
  const resolvedStyle = styleResolution.style;

  // The preview opens at the scale that shows the whole active card. Manual
  // zooms are kept until the card/template changes; then fitting is automatic
  // again.
  const fitZoomToCard = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const fitted = computeFitZoom(
      resolvedStyle.width,
      resolvedStyle.height,
      scroll.clientWidth,
      scroll.clientHeight,
      STAGE_SCROLL_PADDING,
    );
    if (fitted === null) return;
    setZoom(Math.min(MAX_ZOOM, Math.max(MIN_FIT_ZOOM, fitted)));
  }, [resolvedStyle.width, resolvedStyle.height]);

  const requestZoomFit = useCallback(() => {
    zoomSetByUserRef.current = false;
    setFitVersion((version) => version + 1);
  }, []);

  // Layout effect: set the initial/default zoom before the browser paints.
  useLayoutEffect(() => {
    if (zoomSetByUserRef.current) return;
    fitZoomToCard();
  }, [fitZoomToCard, fitVersion]);

  // Keep the card fitted when the preview is resized, unless the user zoomed.
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!zoomSetByUserRef.current) fitZoomToCard();
    });
    observer.observe(scroll);
    return () => observer.disconnect();
  }, [fitZoomToCard]);

  const zoomContextRef = useRef({ cardId: activeCardId, styleKey: currentStyleKey });
  useEffect(() => {
    const previous = zoomContextRef.current;
    if (previous.cardId === activeCardId && previous.styleKey === currentStyleKey) return;
    zoomContextRef.current = { cardId: activeCardId, styleKey: currentStyleKey };
    requestZoomFit();
  }, [activeCardId, currentStyleKey, requestZoomFit]);

  // Print size follows the active template and the DPI chosen in the PDF dialog.
  const exportedCardWidthMm = templateWidthToMm(resolvedStyle.width, pdfOptions.dpi);
  // Mixed-style decks print each card at the width of its own resolved style.
  const deckPrintWidthsMm = useMemo(
    () =>
      cards.map((card) => {
        try {
          return templateWidthToMm(
            resolveCardStyle(card.styleKey, pack.styles).width,
            pdfOptions.dpi,
          );
        } catch {
          return exportedCardWidthMm;
        }
      }),
    [cards, pack.styles, pdfOptions.dpi, exportedCardWidthMm],
  );

  const imageLinkGroups = useMemo(
    () => getImageLinkGroups(resolvedStyle.fields),
    [resolvedStyle.fields],
  );
  const linkedImageIds = useMemo(
    () => getLinkedImageIds(resolvedStyle.fields),
    [resolvedStyle.fields],
  );

  // Linked images expose one source editor on their root field. An editable
  // child keeps that editor visible even when the root is decorative.
  const cardFormFields = useMemo(
    () =>
      resolvedStyle.fields.filter((field) => {
        if (field.id === DEFAULT_TITLE_FIELD_ID) return false;
        // Hidden layers are only hidden from the canvas: their values remain
        // editable in the Card Mode form.
        if (field.type !== 'image') return field.editableInCard !== false;
        if (!isImageLinkRoot(field, resolvedStyle.fields)) return false;
        return isImageSourceEditableInCard(field, resolvedStyle.fields);
      }),
    [resolvedStyle.fields],
  );

  // Template mode previews the template's defaults, not the active card's data.
  // Linked images always read the source stored on their root field.
  const previewCardValues = useMemo(() => {
    const baseValues: Record<string, string> =
      mode === 'template'
        ? Object.fromEntries(
            resolvedStyle.fields.map((field) => [field.id, field.defaultValue ?? '']),
          )
        : Object.fromEntries(
            resolvedStyle.fields.map((field) => {
              const editable =
                field.type === 'image'
                  ? isImageSourceEditableInCard(field, resolvedStyle.fields)
                  : field.editableInCard !== false;
              return [
                field.id,
                editable
                  ? (activeCard?.values[field.id] ?? field.defaultValue ?? '')
                  : (field.defaultValue ?? ''),
              ];
            }),
          );

    return Object.fromEntries(
      resolvedStyle.fields.map((field) => [
        field.id,
        field.type === 'image'
          ? getSharedImageSource(field, resolvedStyle.fields, baseValues)
          : (baseValues[field.id] ?? ''),
      ]),
    );
  }, [mode, resolvedStyle.fields, activeCard]);
  const bannerMessage =
    errorBanner ?? (dismissedStyleError === styleResolution.error ? null : styleResolution.error);

  const templateSession = useMemo<TemplateSession>(
    () => ({ pack, activeStyleKey: currentStyleKey, mode }),
    [pack, currentStyleKey, mode],
  );
  const deckSession = useMemo<DeckSession>(
    () => ({
      cards,
      activeCardId,
      name: pack.name,
      templateName: pack.name,
      styleKeys: pack.styles.map((style) => style.key),
    }),
    [cards, activeCardId, pack],
  );
  const showError = useCallback((message: string | null) => {
    setErrorBanner(message);
  }, []);

  /** Load the built-in pack chosen in the selector, with all of its styles. Cards stay in the session. */
  const loadBuiltInTemplate = useCallback(
    (templateId: string) => {
      const template = BUILT_IN_TEMPLATES.find((item) => item.id === templateId);
      if (!template) return;
      const nextPack = structuredClone(template.pack);
      const availableKeys = new Set(nextPack.styles.map((style) => style.key));
      const fallbackKey =
        nextPack.activeStyleKey && availableKeys.has(nextPack.activeStyleKey)
          ? nextPack.activeStyleKey
          : (nextPack.styles[0]?.key ?? '');
      const incompatibleCount = cards.filter((card) => !availableKeys.has(card.styleKey)).length;
      setDocument({
        pack: nextPack,
        cards: cards.map((card) =>
          availableKeys.has(card.styleKey) ? card : { ...card, styleKey: fallbackKey },
        ),
        activeStyleKey: fallbackKey,
        activeCardId,
        selectedFieldId,
        mode,
      });
      setActiveTemplateId(templateId);
      requestZoomFit();
      showError(
        incompatibleCount > 0
          ? `${incompatibleCount} carte(s) ont été réassignée(s) au style « ${fallbackKey} » (style absent du nouveau template).`
          : null,
      );
    },
    [cards, activeCardId, selectedFieldId, mode, setDocument, showError, requestZoomFit],
  );

  const templateFontNames = useMemo(
    () =>
      Array.from(
        new Set(
          pack.styles
            .flatMap((style) => style.fields.map((field) => field.fontFamily))
            .filter((family): family is string => Boolean(family)),
        ),
      ),
    [pack.styles],
  );

  useEffect(() => {
    if (templateFontNames.length === 0) return;
    let cancelled = false;
    loadTemplateFonts(templateFontNames).then(() => {
      if (!cancelled) stageRef.current?.batchDraw();
    });
    return () => {
      cancelled = true;
    };
  }, [templateFontNames]);

  const rawActiveStyle = pack.styles.find((s) => s.key === currentStyleKey) || pack.styles[0];
  const selectedField =
    resolvedStyle.fields.find((f) => f.id === selectedFieldId && f.id !== DEFAULT_TITLE_FIELD_ID) ||
    null;
  const selectedImageSource =
    selectedField?.type === 'image'
      ? resolveImageLinkRoot(selectedField, resolvedStyle.fields)
      : null;
  const selectedImageGroup = selectedImageSource
    ? imageLinkGroups.find((group) => group.root.id === selectedImageSource.id)
    : undefined;
  const imageLinkCandidates =
    selectedField?.type === 'image'
      ? resolvedStyle.fields.filter(
          (field) =>
            field.type === 'image' &&
            field.id !== selectedField.id &&
            !wouldCreateImageLinkCycle(selectedField.id, field.id, resolvedStyle.fields),
        )
      : [];
  const selectedFieldIdKey = selectedField?.id ?? '';
  // Draft is scoped to the selected field, so switching layers never leaks text.
  const fieldIdDraft =
    fieldIdDraftState.id === selectedFieldIdKey ? fieldIdDraftState.value : selectedFieldIdKey;
  const setFieldIdDraft = (value: string) =>
    setFieldIdDraftState({ id: selectedFieldIdKey, value });

  const isFieldInheritedOnly = Boolean(
    selectedField &&
    rawActiveStyle?.basedOn &&
    !rawActiveStyle.fields.some((f) => f.id === selectedField.id),
  );

  // A style cannot inherit from one of its own descendants (that would create
  // an inheritance cycle the resolver cannot untangle).
  const descendantStyleKeys = useMemo(() => {
    const keys = new Set<string>();
    const collect = (parentKey: string) => {
      for (const style of pack.styles) {
        if (style.basedOn === parentKey && !keys.has(style.key)) {
          keys.add(style.key);
          collect(style.key);
        }
      }
    };
    collect(currentStyleKey);
    return keys;
  }, [pack.styles, currentStyleKey]);

  const handleScriptError = useCallback((fieldId: string, error: string | null) => {
    setScriptErrors((prev) => {
      if (error) {
        if (prev[fieldId] === error) return prev;
        return { ...prev, [fieldId]: error };
      }
      if (!(fieldId in prev)) return prev;
      const next = { ...prev };
      delete next[fieldId];
      return next;
    });
  }, []);

  const selectedFieldScriptError = (() => {
    if (!selectedField?.script) return null;
    const res = evaluateFieldScript(selectedField.script, {
      card: activeCard?.values || {},
      style: resolvedStyle as unknown as Record<string, unknown>,
      field: selectedField as unknown as Record<string, unknown>,
    });
    return res.error || null;
  })();
  const visibleScriptError = selectedField
    ? (scriptErrors[selectedField.id] ?? selectedFieldScriptError)
    : null;

  // --- Style & Inheritance Management ---
  const createStyleVariant = (inheritFromCurrent: boolean) => {
    const newKey = `style_${Date.now()}`;
    const newStyle: CardStyleDefinition = inheritFromCurrent
      ? {
          key: newKey,
          name: `${resolvedStyle.name} (Variante)`,
          basedOn: resolvedStyle.key,
          fields: [],
        }
      : {
          key: newKey,
          name: 'Nouveau Style Vierge',
          width: 375,
          height: 525,
          backgroundColor: '#1e293b',
          borderColor: '#38bdf8',
          // No starter layer: a style can be switched to `basedOn` later
          // without accidentally overriding the inherited definition.
          fields: [],
        };

    // One history step: adding a style, selecting it and re-keying the card
    // belong together — undo should never leave a dangling selection.
    setDocument({
      ...snapshot(),
      pack: { ...pack, styles: [...pack.styles, newStyle] },
      activeStyleKey: newKey,
      cards: activeCard
        ? cards.map((c) => (c.id === activeCard.id ? { ...c, styleKey: newKey } : c))
        : cards,
    });
  };

  const updateActiveStyleMeta = (updates: Partial<CardStyleDefinition>) => {
    setPack(
      (prev) => ({
        ...prev,
        styles: prev.styles.map((s) => {
          if (s.key !== currentStyleKey) return s;
          const next = { ...s, ...updates };
          // When a style starts inheriting, its previous local definitions of
          // parent fields must not silently override the parent. Keep only
          // fields that are genuinely new to this style.
          if (updates.basedOn) {
            try {
              const parentFieldIds = new Set(
                resolveCardStyle(updates.basedOn, prev.styles).fields.map((field) => field.id),
              );
              next.fields = s.fields.filter((field) => !parentFieldIds.has(field.id));
            } catch {
              // The selector prevents invalid targets; keep the fields if the
              // parent cannot be resolved for any other reason.
            }
          }
          return next;
        }),
      }),
      `style-meta-${currentStyleKey}`,
    );
  };

  const updateFieldProps = (fieldId: string, updates: Partial<TemplateField>) => {
    // A z-only override must stop being z-only as soon as any other property is
    // edited, otherwise the resolver would keep ignoring the new value.
    const hasNonZUpdate = Object.keys(updates).some((key) => key !== 'z' && key !== 'zOnly');
    const effectiveUpdates =
      hasNonZUpdate && updates.zOnly !== false ? { ...updates, zOnly: false } : updates;
    setPack(
      (prev) => ({
        ...prev,
        styles: prev.styles.map((s) => {
          if (s.key !== currentStyleKey) return s;
          const existsLocally = s.fields.some((f) => f.id === fieldId);
          if (existsLocally) {
            return {
              ...s,
              fields: s.fields.map((f) => (f.id === fieldId ? { ...f, ...effectiveUpdates } : f)),
            };
          }
          // Override inherited field locally in child style
          const baseField = resolvedStyle.fields.find((f) => f.id === fieldId);
          if (!baseField) return s;
          return {
            ...s,
            fields: [...s.fields, { ...baseField, ...effectiveUpdates }],
          };
        }),
      }),
      `field-${fieldId}`,
    );
  };

  /** Link an image's source to another image; an empty target removes the link. */
  const setImageLink = (fieldId: string, targetId: string) => {
    const field = resolvedStyle.fields.find((item) => item.id === fieldId);
    if (!field || field.type !== 'image') return;

    if (!targetId) {
      if (!field.linkedTo) return;
      const sharedDefault = getSharedImageSource(
        field,
        resolvedStyle.fields,
        Object.fromEntries(resolvedStyle.fields.map((item) => [item.id, item.defaultValue ?? ''])),
      );
      const nextCards = cards.map((card) => ({
        ...card,
        values: {
          ...card.values,
          [fieldId]: getSharedImageSource(field, resolvedStyle.fields, card.values),
        },
      }));
      setDocument({
        ...snapshot(),
        pack: applyFieldUpdates(pack, currentStyleKey, resolvedStyle.fields, fieldId, {
          linkedTo: '',
          defaultValue: sharedDefault,
        }),
        cards: nextCards,
      });
      return;
    }

    const target = resolvedStyle.fields.find((item) => item.id === targetId);
    if (!target || target.type !== 'image') return;
    if (wouldCreateImageLinkCycle(fieldId, targetId, resolvedStyle.fields)) {
      showError('Cette image est déjà liée à la cible choisie.');
      return;
    }

    const rootId = getImageLinkRootId(targetId, resolvedStyle.fields);
    // If the linked field was itself a root, its children follow it to the new root.
    const movedFieldIds = [
      fieldId,
      ...getImageLinkDescendants(fieldId, resolvedStyle.fields).map((item) => item.id),
    ];

    const nextCards = cards.map((card) => {
      const values = { ...card.values };
      for (const movedId of movedFieldIds) {
        if (values[rootId] === undefined && values[movedId]) values[rootId] = values[movedId];
        delete values[movedId];
      }
      return { ...card, values };
    });
    setDocument({
      ...snapshot(),
      pack: applyFieldUpdates(pack, currentStyleKey, resolvedStyle.fields, fieldId, {
        linkedTo: rootId,
        // The stored source now lives on the root; clear the stale local image.
        defaultValue: '',
      }),
      cards: nextCards,
    });
  };

  const addTemplateField = (type: FieldType) => {
    const newId = `field_${Date.now()}`;
    const baseLabels: Record<FieldType, string> = {
      text: 'Nouveau Texte',
      box: 'Nouveau Cadre',
      select: 'Liste Déroulante',
      image: 'Illustration',
      richtext: 'Texte Riche',
      checkbox: STRINGS.checkbox,
    };
    const newField: TemplateField = {
      id: newId,
      label: baseLabels[type],
      type,
      x: 45,
      y: 160,
      width: 260,
      height:
        type === 'richtext'
          ? 120
          : type === 'image'
            ? 140
            : type === 'box'
              ? 90
              : type === 'checkbox'
                ? 32
                : 38,
      fontSize: 16,
      color: type === 'box' ? '#475569' : '#ffffff',
      fill: '#0f172a',
      align: 'left',
      opacity: 1,
      ...(type === 'select'
        ? {
            defaultValue: 'opt1',
            options: [
              { value: 'opt1', label: 'Option 1' },
              { value: 'opt2', label: 'Option 2' },
            ],
          }
        : {}),
      ...(type === 'checkbox' ? { defaultValue: CHECKBOX_UNCHECKED_VALUE } : {}),
    };

    setDocument({
      ...snapshot(),
      pack: {
        ...pack,
        styles: pack.styles.map((s) =>
          s.key === currentStyleKey ? { ...s, fields: [...s.fields, newField] } : s,
        ),
      },
      selectedFieldId: newId,
    });
  };

  /** Duplicate a layer with all of its current (resolved) attributes in one undo step. */
  const duplicateComponent = (fieldId: string) => {
    const result = duplicateFieldInStyle(pack, currentStyleKey, resolvedStyle.fields, fieldId);
    if (!result) return;
    setDocument({
      ...snapshot(),
      pack: result.pack,
      selectedFieldId: result.fieldId,
    });
  };

  const deleteOrRevertField = (fieldId: string) => {
    const deletedField = resolvedStyle.fields.find((field) => field.id === fieldId);
    const affectedLinks =
      deletedField?.type === 'image' ? getImageLinkDescendants(fieldId, resolvedStyle.fields) : [];
    const templateDefaults = Object.fromEntries(
      resolvedStyle.fields.map((field) => [field.id, field.defaultValue ?? '']),
    );

    let nextPack = pack;
    for (const affectedField of affectedLinks) {
      nextPack = applyFieldUpdates(
        nextPack,
        currentStyleKey,
        resolvedStyle.fields,
        affectedField.id,
        {
          linkedTo: '',
          defaultValue: getSharedImageSource(affectedField, resolvedStyle.fields, templateDefaults),
        },
      );
    }
    nextPack = {
      ...nextPack,
      styles: nextPack.styles.map((style) =>
        style.key === currentStyleKey
          ? { ...style, fields: style.fields.filter((field) => field.id !== fieldId) }
          : style,
      ),
    };

    const nextCards =
      deletedField?.type === 'image'
        ? cards.map((card) => {
            const values = { ...card.values };
            for (const affectedField of affectedLinks) {
              values[affectedField.id] = getSharedImageSource(
                affectedField,
                resolvedStyle.fields,
                card.values,
              );
            }
            delete values[fieldId];
            return { ...card, values };
          })
        : cards;

    setDocument({
      ...snapshot(),
      pack: nextPack,
      cards: nextCards,
      selectedFieldId: selectedFieldId === fieldId ? null : selectedFieldId,
    });
  };

  const getFieldDisplayOrder = () =>
    [...resolvedStyle.fields]
      .map((field, index) => ({ field, index }))
      .sort((a, b) => (b.field.z ?? b.index) - (a.field.z ?? a.index) || b.index - a.index)
      .map(({ field }) => field.id);

  /** Writes z overrides only for fields whose effective order changed. */
  const commitFieldOrder = (oldOrderIds: string[], nextOrderIds: string[]) => {
    const zById = new Map(
      nextOrderIds.map((id, displayIdx) => [id, nextOrderIds.length - 1 - displayIdx]),
    );
    const previousZById = new Map(
      oldOrderIds.map((id, displayIdx) => [id, oldOrderIds.length - 1 - displayIdx]),
    );

    setPack((prev) => ({
      ...prev,
      styles: prev.styles.map((style) => {
        if (style.key !== currentStyleKey) return style;
        let fields = [...style.fields];
        for (const [id, z] of zById.entries()) {
          if (previousZById.get(id) === z) continue;
          const existsLocally = fields.some((field) => field.id === id);
          if (existsLocally) {
            fields = fields.map((field) => (field.id === id ? { ...field, z } : field));
          } else {
            const baseField = resolvedStyle.fields.find((field) => field.id === id);
            if (baseField) {
              // Inherited field: keep the parent definition and override only z.
              fields = [...fields, { ...baseField, z, zOnly: true }];
            }
          }
        }
        return { ...style, fields };
      }),
    }));
  };

  const reorderComponentsByDrop = (targetFieldId: string) => {
    if (mode !== 'template' || !draggedComponentId || draggedComponentId === targetFieldId) return;
    const order = getFieldDisplayOrder();
    const fromIndex = order.indexOf(draggedComponentId);
    const toIndex = order.indexOf(targetFieldId);
    if (fromIndex < 0 || toIndex < 0) return;
    const next = [...order];
    next.splice(fromIndex, 1);
    next.splice(toIndex, 0, draggedComponentId);
    commitFieldOrder(order, next);
    setDraggedComponentId(null);
  };

  /** Alt+Arrow reorders the focused layer without a mouse. */
  const reorderFieldByStep = (fieldId: string, direction: -1 | 1) => {
    if (mode !== 'template') return;
    const order = getFieldDisplayOrder();
    const from = order.indexOf(fieldId);
    const to = from + direction;
    if (from < 0 || to < 0 || to >= order.length) return;
    const next = [...order];
    next.splice(from, 1);
    next.splice(to, 0, fieldId);
    commitFieldOrder(order, next);
  };

  // --- Select Options Editor Helpers ---
  const updateSelectOption = (
    field: TemplateField,
    idx: number,
    key: keyof SelectOption,
    val: string,
  ) => {
    const nextOptions = [...(field.options || [])];
    nextOptions[idx] = { ...nextOptions[idx], [key]: val };
    updateFieldProps(field.id, { options: nextOptions });
  };

  const addSelectOption = (field: TemplateField) => {
    const nextOptions = [
      ...(field.options || []),
      { value: `opt_${Date.now()}`, label: 'Nouvelle option' },
    ];
    updateFieldProps(field.id, { options: nextOptions });
  };

  const removeSelectOption = (field: TemplateField, idx: number) => {
    const removedValue = (field.options || [])[idx]?.value;
    const nextOptions = (field.options || []).filter((_, i) => i !== idx);
    const fieldUpdates: Partial<TemplateField> = { options: nextOptions };
    if (removedValue !== undefined && field.defaultValue === removedValue) {
      fieldUpdates.defaultValue = '';
    }
    // A removed option must not leave stale values in any card: remap them in
    // the same history step as the option removal.
    const nextCards =
      removedValue === undefined
        ? cards
        : cards.map((card) => {
            if (card.values[field.id] !== removedValue) return card;
            const values = { ...card.values };
            delete values[field.id];
            return { ...card, values };
          });
    setDocument({
      ...snapshot(),
      pack: applyFieldUpdates(pack, currentStyleKey, resolvedStyle.fields, field.id, fieldUpdates),
      cards: nextCards,
    });
  };

  // --- Card Values & Image Upload ---
  const updateCardValue = (fieldId: string, value: string) => {
    if (!activeCard) return;
    setCards(
      (prev) =>
        prev.map((c) =>
          c.id === activeCard.id ? { ...c, values: { ...c.values, [fieldId]: value } } : c,
        ),
      `card-value-${activeCard.id}-${fieldId}`,
    );
  };

  const requestImageCrop = (
    file: File,
    aspectRatio: number,
    target: { kind: 'card' | 'field'; id: string; fieldId?: string },
  ) => {
    if (!file.type.startsWith('image/')) {
      showError('Veuillez choisir un fichier image (PNG, JPEG, WebP…).');
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      showError(`Image trop volumineuse (${MAX_IMAGE_BYTES / 1024 / 1024} Mo maximum).`);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setCropRequest({ src: reader.result, aspectRatio, target });
      }
    };
    reader.onerror = () => showError('Impossible de lire le fichier image.');
    reader.readAsDataURL(file);
  };

  /** Stores cropped artwork in IndexedDB and keeps only a short ref in the document. */
  const commitCroppedImage = (dataUrl: string) => {
    const target = cropRequest?.target;
    if (!target) return;
    void storeImageDataUrl(dataUrl)
      .then((ref) => {
        if (target.kind === 'card' && target.fieldId) {
          updateCardValue(target.fieldId, ref);
        } else {
          updateFieldProps(target.id, { defaultValue: ref });
        }
      })
      .catch(() => showError("Impossible d'enregistrer l'image."))
      .finally(() => setCropRequest(null));
  };

  const handleCardImageUpload = (field: TemplateField, e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !activeCard) return;
    const sourceField = resolveImageLinkRoot(field, resolvedStyle.fields);
    requestImageCrop(file, sourceField.width / Math.max(1, sourceField.height), {
      kind: 'card',
      id: activeCard.id,
      fieldId: sourceField.id,
    });
    e.target.value = '';
  };

  const addNewCard = () => {
    const newId = `card_${Date.now()}`;
    setDocument({
      ...snapshot(),
      cards: [
        ...cards,
        {
          id: newId,
          styleKey: currentStyleKey,
          values: { [DEFAULT_TITLE_FIELD_ID]: DEFAULT_TITLE_VALUE },
        },
      ],
      activeCardId: newId,
    });
  };

  const duplicateCard = () => {
    if (!activeCard) return;
    const newId = `card_${Date.now()}`;
    const copy = { ...activeCard, id: newId, values: { ...activeCard.values } };
    const insertAt = cards.findIndex((card) => card.id === activeCard.id) + 1;
    const nextCards = [...cards];
    nextCards.splice(insertAt, 0, copy);
    setDocument({ ...snapshot(), cards: nextCards, activeCardId: newId });
  };

  const deleteCard = (cardId: string) => {
    const remaining = cards.filter((card) => card.id !== cardId);
    // Deleting the selected card must leave a valid selection.
    setDocument({
      ...snapshot(),
      cards: remaining,
      activeCardId: activeCardId === cardId ? (remaining[0]?.id ?? '') : activeCardId,
      activeStyleKey:
        activeCardId === cardId ? (remaining[0]?.styleKey ?? activeStyleKey) : activeStyleKey,
    });
    // Drop artwork blobs that are no longer used by any card or field.
    const activeRefs = new Set<string>();
    for (const style of pack.styles) {
      for (const field of style.fields) {
        if (isImageRef(field.defaultValue)) activeRefs.add(field.defaultValue!);
      }
    }
    for (const card of remaining) {
      for (const value of Object.values(card.values)) {
        if (isImageRef(value)) activeRefs.add(value);
      }
    }
    void pruneImages(activeRefs);
  };

  const duplicateStyle = () => {
    if (!rawActiveStyle) return;
    const newKey = `style_${Date.now()}`;
    const copy: CardStyleDefinition = {
      ...rawActiveStyle,
      key: newKey,
      name: `${rawActiveStyle.name} (Copie)`,
      fields: rawActiveStyle.fields.map((field) => ({ ...field })),
    };
    setDocument({
      ...snapshot(),
      pack: { ...pack, styles: [...pack.styles, copy] },
      activeStyleKey: newKey,
      cards: activeCard
        ? cards.map((card) => (card.id === activeCard.id ? { ...card, styleKey: newKey } : card))
        : cards,
    });
  };

  /** Renaming a field id updates every card value and selection in one step. */
  const renameFieldId = (oldId: string, rawNewId: string) => {
    const newId = rawNewId.trim().replace(/[^A-Za-z0-9_-]+/g, '_');
    if (!newId || newId === oldId) return;
    if (pack.styles.some((style) => style.fields.some((field) => field.id === newId))) {
      showError(`L'identifiant « ${newId} » est déjà utilisé.`);
      return;
    }
    setDocument({
      ...snapshot(),
      pack: {
        ...pack,
        styles: pack.styles.map((style) => ({
          ...style,
          fields: style.fields.map((field) => {
            if (field.id === oldId) return { ...field, id: newId };
            if (field.linkedTo === oldId) return { ...field, linkedTo: newId };
            return field;
          }),
        })),
      },
      cards: cards.map((card) => {
        if (!(oldId in card.values)) return card;
        const values = { ...card.values };
        values[newId] = values[oldId];
        delete values[oldId];
        return { ...card, values };
      }),
      selectedFieldId:
        selectedFieldId === oldId
          ? newId
          : selectedFieldId === DEFAULT_TITLE_FIELD_ID
            ? null
            : selectedFieldId,
    });
  };

  // --- Export / Import ---
  const exportPNG = async () => {
    if (!activeCard) return;
    try {
      const uri = await renderCardToDataUrl(activeCard, resolvedStyle, 2);
      const link = document.createElement('a');
      link.download = `${slugify(activeCard.values.title || 'carte')}.png`;
      link.href = uri;
      link.click();
    } catch (err) {
      showError(err instanceof Error ? err.message : "Erreur lors de l'export PNG.");
    }
  };

  // Template pack and deck are saved to / loaded from independent files.
  const saveTemplate = useCallback(async () => {
    try {
      await saveTemplateFile(templateSession);
      showError(null);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Erreur lors de l'export du template.");
    }
  }, [templateSession, showError]);

  const loadTemplate = useCallback(
    async (file: File) => {
      try {
        const session = await loadTemplateFile(file);
        const availableKeys = new Set(session.pack.styles.map((s) => s.key));
        const fallbackKey =
          session.activeStyleKey && availableKeys.has(session.activeStyleKey)
            ? session.activeStyleKey
            : (session.pack.styles[0]?.key ?? '');
        const incompatibleCount = cards.filter((c) => !availableKeys.has(c.styleKey)).length;
        const remappedCards = cards.map((c) =>
          availableKeys.has(c.styleKey) ? c : { ...c, styleKey: fallbackKey },
        );
        const allFieldIds = new Set(session.pack.styles.flatMap((s) => s.fields.map((f) => f.id)));
        setDocument({
          pack: session.pack,
          cards: remappedCards,
          activeStyleKey: fallbackKey,
          activeCardId: remappedCards.some((c) => c.id === activeCardId)
            ? activeCardId
            : (remappedCards[0]?.id ?? ''),
          selectedFieldId:
            selectedFieldId && allFieldIds.has(selectedFieldId) ? selectedFieldId : null,
          mode: session.mode,
        });
        requestZoomFit();
        showError(
          incompatibleCount > 0
            ? `${incompatibleCount} carte(s) ont été réassignée(s) au style « ${fallbackKey} » (style absent du nouveau template).`
            : null,
        );
      } catch (err) {
        showError(err instanceof Error ? err.message : 'Fichier template invalide.');
      }
    },
    [cards, activeCardId, selectedFieldId, setDocument, showError, requestZoomFit],
  );

  const saveDeck = useCallback(async () => {
    try {
      await saveDeckFile(deckSession);
      showError(null);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Erreur lors de l'export du deck.");
    }
  }, [deckSession, showError]);

  const loadDeck = useCallback(
    async (file: File) => {
      try {
        const session = await loadDeckFile(file, pack.styles, { remapIncompatible: true });
        const availableKeys = new Set(pack.styles.map((s) => s.key));
        const fallbackKey = currentStyleKey;
        const incompatibleCount = session.remappedCount ?? 0;
        const remappedCards = session.cards.map((c) =>
          availableKeys.has(c.styleKey) ? c : { ...c, styleKey: fallbackKey },
        );
        const nextCardId =
          session.activeCardId && remappedCards.some((c) => c.id === session.activeCardId)
            ? session.activeCardId!
            : (remappedCards[0]?.id ?? '');
        setDocument({
          ...snapshot(),
          cards: remappedCards,
          activeCardId: nextCardId,
          activeStyleKey: remappedCards.find((c) => c.id === nextCardId)?.styleKey ?? fallbackKey,
        });
        requestZoomFit();
        showError(
          incompatibleCount > 0
            ? `${incompatibleCount} carte(s) utilisaient un style inconnu et ont été réassignée(s) à « ${fallbackKey} ».`
            : null,
        );
      } catch (err) {
        showError(err instanceof Error ? err.message : 'Fichier deck invalide.');
      }
    },
    [pack.styles, currentStyleKey, snapshot, setDocument, showError, requestZoomFit],
  );

  const resetWorkspace = () => {
    // Hard reset empties the undo timeline and returns to the same state as a
    // fresh launch: built-in template, no deck.
    const template = BUILT_IN_TEMPLATES[0]?.pack ?? EMPTY_PACK;
    resetDocument({
      pack: structuredClone(template),
      cards: [],
      activeStyleKey: template.activeStyleKey || template.styles[0]?.key || '',
      activeCardId: '',
      selectedFieldId: 'title',
      mode: 'card',
    });
    setActiveTemplateId(BUILT_IN_TEMPLATES[0]?.id ?? '');
    requestZoomFit();
    setDismissedStyleError(null);
    setScriptErrors({});
    setGuides([]);
    setCropRequest(null);
    setDraggedComponentId(null);
    setBoundaryKey((key) => key + 1);
    showError(null);
  };

  const handleLayerDragMove = (e: Konva.KonvaEventObject<DragEvent>) => {
    if (mode !== 'template') return;
    const stage = e.target.getStage();
    if (!stage) return;

    const lineGuideStops = getLineGuideStops(
      e.target,
      stage,
      resolvedStyle.width,
      resolvedStyle.height,
    );
    const itemBounds = getObjectSnappingEdges(e.target, stage);
    const activeGuides = getGuides(lineGuideStops, itemBounds);

    if (activeGuides.length === 0) {
      setGuides([]);
      return;
    }

    const absPos = e.target.absolutePosition();

    // Applique la correction magnétique sur X et Y
    activeGuides.forEach((lg) => {
      if (lg.orientation === 'V') {
        const edge = itemBounds.vertical.find((b) => b.snap === lg.snap);
        if (edge) absPos.x = lg.lineGuide + edge.offset;
      } else if (lg.orientation === 'H') {
        const edge = itemBounds.horizontal.find((b) => b.snap === lg.snap);
        if (edge) absPos.y = lg.lineGuide + edge.offset;
      }
    });

    e.target.absolutePosition(absPos);

    setGuides(
      activeGuides.map((g) => ({
        orientation: g.orientation,
        position: g.lineGuide,
      })),
    );
  };

  const handleLayerDragEnd = () => {
    setGuides([]); // Efface les lignes dès que l'utilisateur relâche le clic
  };

  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [showPdfOptions, setShowPdfOptions] = useState(false);

  const handleExportDeckPdf = async () => {
    if (cards.length === 0) return;
    try {
      setIsExportingPdf(true);
      const capturedImages: string[] = [];
      // Mixed-style decks can have different ratios: keep each card's own
      // dimensions so the PDF never stretches artwork.
      const ratios: Array<{ width: number; height: number }> = [];

      for (const cardItem of cards) {
        const cardStyle = resolveCardStyle(cardItem.styleKey, pack.styles);
        ratios.push({ width: cardStyle.width, height: cardStyle.height });
        capturedImages.push(await renderCardToDataUrl(cardItem, cardStyle, 3));
      }

      await exportDeckToPdf(capturedImages, ratios, {
        paperSize: pdfOptions.paperSize,
        orientation: pdfOptions.orientation,
        gapMm: pdfOptions.gapMm,
        marginMm: pdfOptions.marginMm,
        drawCropMarks: pdfOptions.drawCropMarks,
        cardWidthMm: deckPrintWidthsMm,
        filename: `${slugify(pack.name)}-planche-${pdfOptions.paperSize}.pdf`,
      });
    } catch (err) {
      showError(err instanceof Error ? err.message : "Erreur lors de l'export PDF.");
    } finally {
      setIsExportingPdf(false);
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Let the browser handle its own editing shortcuts while typing.
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
      ) {
        return;
      }

      // Template mode: nudge the selected layer with the arrow keys.
      if (
        mode === 'template' &&
        selectedFieldId &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        const deltas: Record<string, [number, number]> = {
          ArrowLeft: [-1, 0],
          ArrowRight: [1, 0],
          ArrowUp: [0, -1],
          ArrowDown: [0, 1],
        };
        const delta = deltas[event.key];
        const field = delta ? resolvedStyle.fields.find((f) => f.id === selectedFieldId) : null;
        if (delta && field) {
          event.preventDefault();
          const step = event.shiftKey ? 10 : 1;
          updateFieldProps(selectedFieldId, {
            x: field.x + delta[0] * step,
            y: field.y + delta[1] * step,
          });
          return;
        }
      }

      if (!(event.ctrlKey || event.metaKey)) return;
      const key = event.key.toLowerCase();
      if (key === 'z') {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
      } else if (key === 'y') {
        event.preventDefault();
        redo();
      } else if (key === 's') {
        // Ctrl+S follows the active workspace: deck in Card mode, template in Template mode.
        event.preventDefault();
        if (mode === 'template') void saveTemplate();
        else void saveDeck();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // updateFieldProps is intentionally read from the render closure.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [undo, redo, saveTemplate, saveDeck, mode, selectedFieldId, resolvedStyle.fields]);

  const exportPdfLabel = isExportingPdf
    ? 'Génération PDF en cours'
    : `Planche PDF (${cards.length} cartes)`;

  return (
    <div className="app-shell">
      {/* LEFT: Deck & Style Selector */}
      <div className="sidebar-left">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            fontWeight: 'bold',
            fontSize: '18px',
          }}
        >
          <Layers size={20} color="#f59e0b" /> Card Editor
          <a
            href="https://github.com/DavyGarcon/card-editor"
            target="_blank"
            rel="noopener noreferrer"
            title="Aide et code source sur GitHub"
            aria-label="Aide et code source sur GitHub"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              marginLeft: 'auto',
              color: '#94a3b8',
            }}
          >
            <HelpCircle size={18} />
          </a>
        </div>

        {/* Mode Toggle */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            background: '#1e293b',
            padding: '4px',
            borderRadius: '8px',
          }}
        >
          <button
            onClick={() => setUi({ mode: 'card' })}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '6px',
              padding: '8px',
              borderRadius: '6px',
              border: 'none',
              cursor: 'pointer',
              fontWeight: 'bold',
              background: mode === 'card' ? '#f59e0b' : 'transparent',
              color: mode === 'card' ? '#000' : '#94a3b8',
            }}
          >
            <PenTool size={14} /> Cartes
          </button>
          <button
            onClick={() => setUi({ mode: 'template' })}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '6px',
              padding: '8px',
              borderRadius: '6px',
              border: 'none',
              cursor: 'pointer',
              fontWeight: 'bold',
              background: mode === 'template' ? '#f59e0b' : 'transparent',
              color: mode === 'template' ? '#000' : '#94a3b8',
            }}
          >
            <LayoutTemplate size={14} /> Template
          </button>
        </div>

        {/* Built-in templates discovered from src/data. Selecting a pack only
            changes the choice; the refresh button next to it loads every style. */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
          <span style={labelStyle}>Templates intégrés</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <select
              aria-label="Template intégré"
              value={activeTemplateId}
              onChange={(event) => setActiveTemplateId(event.target.value)}
              style={{ ...inputStyle, flex: 1, minWidth: 0 }}
            >
              {BUILT_IN_TEMPLATES.map((template) => (
                <option key={template.id} value={template.id}>
                  {template.pack.name}
                </option>
              ))}
              {!BUILT_IN_TEMPLATES.some((template) => template.id === activeTemplateId) && (
                <option value={activeTemplateId}>Template chargé depuis un fichier</option>
              )}
            </select>
            <button
              type="button"
              aria-label="Recharger le template intégré"
              title="Recharger le template intégré (tous ses styles)"
              onClick={() => loadBuiltInTemplate(activeTemplateId)}
              style={{ ...toolBtnStyle, padding: '8px', flexShrink: 0 }}
            >
              <RotateCcw size={16} />
            </button>
          </div>
        </div>

        {/* Style & Inheritance Switcher */}
        <div
          style={{
            background: '#1e293b',
            padding: '10px',
            borderRadius: '8px',
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
          }}
        >
          <label
            style={{
              fontSize: '12px',
              color: '#94a3b8',
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
            }}
          >
            <GitBranch size={13} color="#f59e0b" /> Style actif ({pack.styles.length})
          </label>
          <select
            value={currentStyleKey}
            onChange={(e) => {
              const nextKey = e.target.value;
              setDocument({
                ...snapshot(),
                activeStyleKey: nextKey,
                // Switching the active style in Card mode also re-keys the
                // current card, in the same undo step.
                cards:
                  mode === 'card' && activeCard
                    ? cards.map((c) => (c.id === activeCard.id ? { ...c, styleKey: nextKey } : c))
                    : cards,
              });
            }}
            style={inputStyle}
          >
            {pack.styles.map((st) => (
              <option key={st.key} value={st.key}>
                {st.name} {st.basedOn ? `↳ (${st.basedOn})` : ''}
              </option>
            ))}
          </select>

          {mode === 'template' && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' }}>
              <button
                onClick={() => createStyleVariant(true)}
                style={smallBtnStyle}
                title="Créer un style enfant héritant du style actuel"
              >
                + Variante (basedOn)
              </button>
              <button onClick={() => createStyleVariant(false)} style={smallBtnStyle}>
                + Nouveau Style
              </button>
              <button
                onClick={duplicateStyle}
                style={{ ...smallBtnStyle, gridColumn: '1 / -1' }}
                title={STRINGS.duplicateStyle}
              >
                <Copy size={12} /> {STRINGS.duplicateStyle}
              </button>
            </div>
          )}
        </div>

        {/* The only two save/load notions: template pack (template mode), card deck (card mode). */}
        {mode === 'template' && <TemplateIOControls onSave={saveTemplate} onLoad={loadTemplate} />}

        {/* Card mode: deck management is hidden while editing the template. */}
        {mode === 'card' && (
          <>
            <div className="io-group" role="group" aria-label="Rendu des cartes">
              <span className="io-group-label">Rendu</span>
              <div className="io-group-actions">
                <button
                  onClick={() => setShowPdfOptions(true)}
                  disabled={isExportingPdf}
                  style={{
                    ...toolBtnStyle,
                    background: isExportingPdf ? '#475569' : '#6366f1',
                    fontWeight: 'bold',
                  }}
                  aria-label={exportPdfLabel}
                  title={exportPdfLabel}
                >
                  <Printer size={16} />
                </button>
                <button
                  onClick={exportPNG}
                  style={{ ...toolBtnStyle, background: '#10b981', fontWeight: 'bold' }}
                  aria-label="Exporter la carte en PNG"
                  title="Exporter la carte en PNG"
                >
                  <Download size={16} />
                </button>
              </div>
            </div>

            <DeckIOControls cardCount={cards.length} onSave={saveDeck} onLoad={loadDeck} />

            <div className="io-group" role="group" aria-label="Card">
              <span className="io-group-label">Card</span>
              <div className="io-group-actions">
                <button
                  onClick={addNewCard}
                  aria-label="Ajouter une Carte"
                  title="Ajouter une Carte"
                  style={toolBtnStyle}
                >
                  <Plus size={16} />
                </button>
                <button
                  onClick={duplicateCard}
                  disabled={!activeCard}
                  aria-label={STRINGS.duplicateCard}
                  title={STRINGS.duplicateCard}
                  style={toolBtnStyle}
                >
                  <Copy size={16} />
                </button>
              </div>
            </div>

            <div
              style={{
                flex: 1,
                overflowY: 'auto',
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
              }}
            >
              {cards.map((c) => (
                <div
                  key={c.id}
                  onClick={() => setUi({ activeCardId: c.id, activeStyleKey: c.styleKey })}
                  style={{
                    padding: '10px',
                    borderRadius: '6px',
                    cursor: 'pointer',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    background: c.id === activeCard.id ? '#334155' : '#1e293b',
                  }}
                >
                  <div>
                    <div style={{ fontSize: '14px' }}>{c.values.title || 'Sans titre'}</div>
                    <div style={{ fontSize: '11px', color: '#94a3b8' }}>
                      {pack.styles.find((s) => s.key === c.styleKey)?.name || c.styleKey}
                    </div>
                  </div>
                  {cards.length > 1 && (
                    <Trash2
                      size={16}
                      onClick={(e) => {
                        e.stopPropagation();
                        deleteCard(c.id);
                      }}
                    />
                  )}
                </div>
              ))}
            </div>
          </>
        )}
      </div>

      {/* RIGHT: Interactive Konva Stage (card / template preview) */}
      <div className="stage-area" ref={viewportRef}>
        {bannerMessage && (
          <ErrorBanner
            message={bannerMessage}
            onDismiss={() => {
              showError(null);
              if (styleResolution.error) setDismissedStyleError(styleResolution.error);
            }}
          />
        )}

        <div className="stage-toolbar">
          <ZoomToolbar
            zoom={zoom}
            minZoom={minZoom}
            maxZoom={MAX_ZOOM}
            onZoomOut={() => {
              zoomSetByUserRef.current = true;
              setZoom((z) => Math.max(minZoom, Math.round(z * 0.9 * 100) / 100));
            }}
            onZoomIn={() => {
              zoomSetByUserRef.current = true;
              setZoom((z) => Math.min(MAX_ZOOM, Math.round(z * 1.1 * 100) / 100));
            }}
            onZoomChange={(value) => {
              zoomSetByUserRef.current = true;
              setZoom(value);
            }}
            onFit={requestZoomFit}
          />
        </div>

        <div className="stage-scroll" ref={scrollRef}>
          <ErrorBoundary
            fallbackTitle="Erreur de rendu du canevas"
            resetKey={boundaryKey}
            onReset={resetWorkspace}
          >
            <div
              style={{
                width: resolvedStyle.width * zoom,
                height: resolvedStyle.height * zoom,
                flex: '0 0 auto',
                borderRadius: '14px',
                overflow: 'hidden',
                boxShadow: '0 25px 50px -12px rgb(0 0 0 / 0.7)',
              }}
            >
              <Stage
                ref={stageRef}
                width={resolvedStyle.width * zoom}
                height={resolvedStyle.height * zoom}
                scaleX={zoom}
                scaleY={zoom}
                onMouseDown={(e) => {
                  if (e.target === e.target.getStage() || e.target.name() === 'card-bg') {
                    setUi({ selectedFieldId: null });
                  }
                }}
                onDragMove={handleLayerDragMove}
                onDragEnd={handleLayerDragEnd}
              >
                <Layer>
                  <Rect
                    name="card-bg"
                    x={0}
                    y={0}
                    width={resolvedStyle.width}
                    height={resolvedStyle.height}
                    fill={resolvedStyle.backgroundColor}
                    stroke={resolvedStyle.borderColor}
                    strokeWidth={12}
                  />

                  {[...resolvedStyle.fields]
                    .map((field, index) => ({ field, index }))
                    .sort(
                      (a, b) =>
                        (a.field.z ?? a.index) - (b.field.z ?? b.index) || a.index - b.index,
                    )
                    .map(({ field }) => {
                      const isTemplateMode = mode === 'template';
                      return (
                        <DraggableFieldNode
                          key={field.id}
                          field={field}
                          rawValue={previewCardValues[field.id] ?? field.defaultValue ?? ''}
                          allCardValues={previewCardValues}
                          resolvedStyle={resolvedStyle}
                          isDesignMode={isTemplateMode}
                          isSelected={selectedFieldId === field.id}
                          imageSourceLocked={field.type === 'image' && linkedImageIds.has(field.id)}
                          onSelect={() => setUi({ selectedFieldId: field.id })}
                          onChange={(updates) => updateFieldProps(field.id, updates)}
                          onScriptError={handleScriptError}
                        />
                      );
                    })}

                  {guides.map((guide, i) =>
                    guide.orientation === 'H' ? (
                      <Line
                        key={`h-${i}`}
                        points={[0, guide.position, resolvedStyle.width, guide.position]}
                        stroke="#38bdf8"
                        strokeWidth={1}
                        dash={[4, 4]}
                        listening={false}
                      />
                    ) : (
                      <Line
                        key={`v-${i}`}
                        points={[guide.position, 0, guide.position, resolvedStyle.height]}
                        stroke="#38bdf8"
                        strokeWidth={1}
                        dash={[4, 4]}
                        listening={false}
                      />
                    ),
                  )}
                </Layer>
              </Stage>
            </div>
          </ErrorBoundary>
        </div>

        {/* Bottom toolbar: only the reset action remains; deck I/O and exports are above "Ajouter une Carte". */}
        <div className="io-toolbar">
          <button
            onClick={resetWorkspace}
            className="io-button"
            style={{ background: '#7f1d1d', borderColor: '#991b1b' }}
            title="Revenir au template intégré et vider le deck"
          >
            <RotateCcw size={16} /> Réinitialiser
          </button>
        </div>
      </div>

      {/* RIGHT: Context-Aware Inspector (card content / template fields), beside the preview */}
      <div className="sidebar-right">
        <ErrorBoundary
          fallbackTitle="Erreur dans l'inspecteur"
          resetKey={boundaryKey}
          onReset={resetWorkspace}
        >
          {mode === 'card' ? (
            <>
              <h3 style={{ marginTop: 0 }}>Contenu de la Carte</h3>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                {(() => {
                  const titleField = resolvedStyle.fields.find((f) => f.id === DEFAULT_TITLE_FIELD_ID);
                  if (!titleField) return null;
                  const value = activeCard
                    ? (activeCard.values[DEFAULT_TITLE_FIELD_ID] ??
                      titleField.defaultValue ??
                      DEFAULT_TITLE_VALUE)
                    : (titleField.defaultValue ?? DEFAULT_TITLE_VALUE);
                  return (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label htmlFor="card-field-title" style={{ fontSize: '13px', color: '#94a3b8' }}>
                        {titleField.label || 'Titre'}
                      </label>
                      <textarea
                        id="card-field-title"
                        rows={1}
                        value={value}
                        disabled={!activeCard}
                        onChange={(e) => updateCardValue(DEFAULT_TITLE_FIELD_ID, e.target.value)}
                        style={inputStyle}
                      />
                    </div>
                  );
                })()}
                {cardFormFields
                  .filter((field) => field.id !== DEFAULT_TITLE_FIELD_ID)
                  .map((field) => {
                  const sourceField =
                    field.type === 'image'
                      ? resolveImageLinkRoot(field, resolvedStyle.fields)
                      : field;
                  const currentVal =
                    field.type === 'image'
                      ? (previewCardValues[field.id] ?? '')
                      : (activeCard?.values[field.id] ?? field.defaultValue ?? '');
                  const sharedCount =
                    field.type === 'image'
                      ? (imageLinkGroups.find((group) => group.root.id === sourceField.id)?.members
                          .length ?? 1)
                      : 1;
                  const fieldInputId = `card-field-${field.id}`;
                  return (
                    <div
                      key={field.id}
                      style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}
                    >
                      <label htmlFor={fieldInputId} style={{ fontSize: '13px', color: '#94a3b8' }}>
                        {field.label}
                        {field.type === 'image' && sharedCount > 1 && (
                          <span style={{ color: '#f59e0b' }}>
                            {' '}
                            — {STRINGS.sharedImageSource} ({sharedCount})
                          </span>
                        )}
                      </label>

                      {field.type === 'text' && (
                        <textarea
                          id={fieldInputId}
                          rows={field.height > 60 ? 4 : 1}
                          value={currentVal}
                          onChange={(e) => updateCardValue(field.id, e.target.value)}
                          style={inputStyle}
                        />
                      )}

                      {field.type === 'richtext' && (
                        <RichTextEditor
                          value={currentVal}
                          onChange={(html) => updateCardValue(field.id, html)}
                        />
                      )}

                      {field.type === 'select' && (
                        <select
                          id={fieldInputId}
                          value={currentVal}
                          onChange={(e) => updateCardValue(field.id, e.target.value)}
                          style={inputStyle}
                        >
                          {(field.options || []).map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      )}

                      {field.type === 'checkbox' && (
                        <input
                          id={fieldInputId}
                          type="checkbox"
                          checked={isCheckboxChecked(currentVal)}
                          onChange={(e) =>
                            updateCardValue(
                              field.id,
                              e.target.checked ? CHECKBOX_CHECKED_VALUE : CHECKBOX_UNCHECKED_VALUE,
                            )
                          }
                          style={{ width: 18, height: 18, accentColor: '#38bdf8' }}
                        />
                      )}

                      {field.type === 'image' && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                          <label
                            style={{
                              ...toolBtnStyle,
                              justifyContent: 'center',
                              background: '#334155',
                            }}
                          >
                            <Upload size={14} /> Choisir une image locale
                            <input
                              type="file"
                              accept="image/*"
                              onChange={(e) => handleCardImageUpload(field, e)}
                              style={{ display: 'none' }}
                            />
                          </label>
                          <input
                            id={fieldInputId}
                            type="text"
                            placeholder="Ou coller une URL d'image (https://...)"
                            value={currentVal.startsWith('data:') ? '' : currentVal}
                            onChange={(e) => updateCardValue(sourceField.id, e.target.value)}
                            style={inputStyle}
                          />
                          {currentVal && (
                            <button
                              onClick={() => updateCardValue(sourceField.id, '')}
                              style={{
                                ...smallBtnStyle,
                                background: '#7f1d1d',
                                color: '#fecaca',
                              }}
                            >
                              Retirer l'image
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            <>
              <h3 style={{ marginTop: 0 }}>Éditeur de Template & Styles</h3>

              {/* Style & Inheritance Settings */}
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                  paddingBottom: '16px',
                  borderBottom: '1px solid #1e293b',
                }}
              >
                <div>
                  <label style={labelStyle}>Nom du Pack</label>
                  <input
                    type="text"
                    value={pack.name}
                    onChange={(e) =>
                      setPack((prev) => ({ ...prev, name: e.target.value }), 'pack-name')
                    }
                    style={inputStyle}
                  />
                </div>

                <div>
                  <label style={labelStyle}>Nom de ce Style</label>
                  <input
                    type="text"
                    value={rawActiveStyle?.name || ''}
                    onChange={(e) => updateActiveStyleMeta({ name: e.target.value })}
                    style={inputStyle}
                  />
                </div>

                <div style={{ display: 'flex', gap: '10px' }}>
                  <div style={{ flex: 1 }}>
                    <label htmlFor="card-style-width" style={labelStyle}>
                      Largeur carte (px)
                    </label>
                    <input
                      id="card-style-width"
                      type="number"
                      min={1}
                      max={8192}
                      value={resolvedStyle.width}
                      onChange={(e) =>
                        updateActiveStyleMeta({
                          width: clampNumber(e.target.value, resolvedStyle.width, 1, 8192),
                        })
                      }
                      style={inputStyle}
                    />
                  </div>
                  <div style={{ flex: 1 }}>
                    <label htmlFor="card-style-height" style={labelStyle}>
                      Hauteur carte (px)
                    </label>
                    <input
                      id="card-style-height"
                      type="number"
                      min={1}
                      max={8192}
                      value={resolvedStyle.height}
                      onChange={(e) =>
                        updateActiveStyleMeta({
                          height: clampNumber(e.target.value, resolvedStyle.height, 1, 8192),
                        })
                      }
                      style={inputStyle}
                    />
                  </div>
                </div>

                <div>
                  <label style={labelStyle}>Hérite du style (basedOn)</label>
                  <select
                    value={rawActiveStyle?.basedOn || ''}
                    onChange={(e) =>
                      updateActiveStyleMeta({ basedOn: e.target.value || undefined })
                    }
                    style={inputStyle}
                  >
                    <option value="">-- Aucun (Style racine) --</option>
                    {pack.styles
                      .filter((s) => s.key !== currentStyleKey && !descendantStyleKeys.has(s.key))
                      .map((s) => (
                        <option key={s.key} value={s.key}>
                          {s.name} ({s.key})
                        </option>
                      ))}
                  </select>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <ColorPicker
                    label="Fond"
                    value={resolvedStyle.backgroundColor}
                    onChange={(backgroundColor) => updateActiveStyleMeta({ backgroundColor })}
                  />
                  <ColorPicker
                    label="Bordure"
                    value={resolvedStyle.borderColor}
                    onChange={(borderColor) => updateActiveStyleMeta({ borderColor })}
                  />
                </div>
              </div>

              {/* Component Browser */}
              <div
                style={{
                  marginTop: '16px',
                  paddingBottom: '16px',
                  borderBottom: '1px solid #1e293b',
                }}
              >
                <label style={labelStyle}>
                  Arborescence des composants ({resolvedStyle.fields.length})
                </label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '8px' }}>
                  <button
                    onClick={() => addTemplateField('text')}
                    style={{ ...toolBtnStyle, padding: '6px 8px', fontSize: '12px' }}
                  >
                    <Type size={14} /> + Texte
                  </button>
                  <button
                    onClick={() => addTemplateField('select')}
                    style={{ ...toolBtnStyle, padding: '6px 8px', fontSize: '12px' }}
                  >
                    <List size={14} /> + Liste
                  </button>
                  <button
                    onClick={() => addTemplateField('image')}
                    style={{ ...toolBtnStyle, padding: '6px 8px', fontSize: '12px' }}
                  >
                    <ImageIcon size={14} /> + Image
                  </button>
                  <button
                    onClick={() => addTemplateField('box')}
                    style={{ ...toolBtnStyle, padding: '6px 8px', fontSize: '12px' }}
                  >
                    <Square size={14} /> + Cadre
                  </button>
                  <button
                    onClick={() => addTemplateField('richtext')}
                    style={{ ...toolBtnStyle, padding: '6px 8px', fontSize: '12px' }}
                  >
                    <PenTool size={14} /> + Richtext
                  </button>
                  <button
                    onClick={() => addTemplateField('checkbox')}
                    style={{ ...toolBtnStyle, padding: '6px 8px', fontSize: '12px' }}
                  >
                    <SquareCheck size={14} /> + {STRINGS.checkbox}
                  </button>
                </div>
                <div
                  role="listbox"
                  aria-label="Arborescence des composants"
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '4px',
                    maxHeight: '220px',
                    overflowY: 'auto',
                    marginTop: '8px',
                  }}
                >
                  {[...resolvedStyle.fields]
                    .filter((field) => field.id !== DEFAULT_TITLE_FIELD_ID)
                    .map((field, index) => ({ field, index }))
                    .sort(
                      (a, b) =>
                        (b.field.z ?? b.index) - (a.field.z ?? a.index) || b.index - a.index,
                    )
                    .map(({ field, index }) => {
                      const inherited = Boolean(
                        rawActiveStyle?.basedOn &&
                        !rawActiveStyle.fields.some((f) => f.id === field.id),
                      );
                      const Icon =
                        field.type === 'image'
                          ? ImageIcon
                          : field.type === 'select'
                            ? List
                            : field.type === 'box'
                              ? Square
                              : field.type === 'richtext'
                                ? PenTool
                                : field.type === 'checkbox'
                                  ? SquareCheck
                                  : Type;
                      const isSelected = selectedFieldId === field.id;

                      return (
                        <div
                          key={field.id}
                          draggable
                          role="option"
                          aria-selected={isSelected}
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setUi({ selectedFieldId: field.id });
                            } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                              e.preventDefault();
                              reorderFieldByStep(field.id, e.key === 'ArrowUp' ? -1 : 1);
                            }
                          }}
                          onDragStart={(e) => {
                            e.dataTransfer.effectAllowed = 'move';
                            e.dataTransfer.setData('text/plain', field.id);
                            setDraggedComponentId(field.id);
                          }}
                          onDragOver={(e) => {
                            e.preventDefault();
                            e.dataTransfer.dropEffect = 'move';
                          }}
                          onDrop={(e) => {
                            e.preventDefault();
                            reorderComponentsByDrop(field.id);
                          }}
                          onDragEnd={() => setDraggedComponentId(null)}
                          onClick={() => setUi({ selectedFieldId: field.id })}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '8px',
                            padding: '6px 8px',
                            borderRadius: '6px',
                            cursor: 'grab',
                            background: isSelected ? '#334155' : '#0f172a',
                            border: isSelected ? '1px solid #f59e0b' : '1px solid #1e293b',
                            fontSize: '13px',
                            opacity: draggedComponentId === field.id ? 0.5 : 1,
                          }}
                          title={`${field.label || field.id} (${field.id}) — glisser ou Alt+↑/↓ pour réordonner`}
                        >
                          <span style={{ color: '#475569', fontSize: '12px' }}>└</span>
                          <Icon size={14} color={isSelected ? '#f59e0b' : '#94a3b8'} />
                          <span
                            style={{
                              flex: 1,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {field.label || field.id}
                          </span>
                          <span style={{ fontSize: '11px', color: '#64748b' }}>
                            z:{field.z ?? index}
                          </span>
                          {inherited && (
                            <span style={{ fontSize: '10px', color: '#38bdf8' }}>hérité</span>
                          )}
                          {field.hidden && (
                            <span style={{ fontSize: '10px', color: '#f59e0b' }}>masqué</span>
                          )}
                          <button
                            type="button"
                            draggable={false}
                            aria-label={`Dupliquer ${field.label || field.id}`}
                            title="Dupliquer le composant avec ses réglages"
                            onClick={(e) => {
                              e.stopPropagation();
                              duplicateComponent(field.id);
                            }}
                            onKeyDown={(e) => e.stopPropagation()}
                            onDragStart={(e) => e.preventDefault()}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              padding: '2px',
                              background: 'transparent',
                              border: 'none',
                              color: '#94a3b8',
                              cursor: 'pointer',
                            }}
                          >
                            <Copy size={13} />
                          </button>
                        </div>
                      );
                    })}
                  {resolvedStyle.fields.length === 0 && (
                    <div style={{ color: '#64748b', fontSize: '13px', padding: '4px 0' }}>
                      Aucun composant
                    </div>
                  )}
                </div>
              </div>

              {/* Selected Layer Properties */}
              {selectedField ? (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '12px',
                    marginTop: '16px',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                    }}
                  >
                    <div>
                      <strong>Calque : {selectedField.type.toUpperCase()}</strong>
                      {isFieldInheritedOnly && (
                        <div style={{ fontSize: '11px', color: '#38bdf8' }}>
                          Hérité de {rawActiveStyle?.basedOn} (modifier pour surcharger)
                        </div>
                      )}
                    </div>
                    <button
                      onClick={() => deleteOrRevertField(selectedField.id)}
                      style={{
                        background: '#ef4444',
                        color: '#fff',
                        border: 'none',
                        padding: '4px 8px',
                        borderRadius: '4px',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '4px',
                        fontSize: '12px',
                      }}
                    >
                      <Trash2 size={13} /> {isFieldInheritedOnly ? 'Hérédité' : 'Supprimer'}
                    </button>
                  </div>

                  <div>
                    <label style={labelStyle}>Libellé (Label)</label>
                    <input
                      type="text"
                      value={selectedField.label}
                      onChange={(e) =>
                        updateFieldProps(selectedField.id, { label: e.target.value })
                      }
                      style={inputStyle}
                    />
                  </div>

                  <div>
                    <label style={labelStyle}>{STRINGS.fieldId}</label>
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <input
                        type="text"
                        value={fieldIdDraft}
                        onChange={(e) => setFieldIdDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') e.currentTarget.blur();
                        }}
                        onBlur={() => renameFieldId(selectedField.id, fieldIdDraft)}
                        style={inputStyle}
                      />
                      <button
                        onClick={() => renameFieldId(selectedField.id, fieldIdDraft)}
                        style={smallBtnStyle}
                        title={STRINGS.renameField}
                      >
                        {STRINGS.renameField}
                      </button>
                    </div>
                    <div style={{ fontSize: '11px', color: '#64748b', marginTop: '4px' }}>
                      Renommer met à jour les valeurs des cartes et la sélection.
                    </div>
                  </div>

                  <div
                    style={{
                      background: '#0f172a',
                      border: '1px solid #334155',
                      borderRadius: '6px',
                      padding: '8px 10px',
                    }}
                  >
                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        fontSize: '13px',
                        color: '#e2e8f0',
                        cursor: 'pointer',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={selectedField.editableInCard !== false}
                        onChange={(e) =>
                          updateFieldProps(selectedField.id, { editableInCard: e.target.checked })
                        }
                      />
                      Éditable en mode Carte
                    </label>
                    <div style={{ fontSize: '11px', color: '#64748b', marginTop: '4px' }}>
                      {selectedField.editableInCard !== false
                        ? 'Affiché et modifiable dans le panneau Cartes.'
                        : 'Défini en mode Template uniquement (visible en modes Template et Carte).'}
                    </div>
                  </div>

                  <div
                    style={{
                      background: '#0f172a',
                      border: '1px solid #334155',
                      borderRadius: '6px',
                      padding: '8px 10px',
                    }}
                  >
                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        fontSize: '13px',
                        color: '#e2e8f0',
                        cursor: 'pointer',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={selectedField.hidden === true}
                        onChange={(e) =>
                          updateFieldProps(selectedField.id, { hidden: e.target.checked })
                        }
                      />
                      {STRINGS.hidden}
                    </label>
                    <div style={{ fontSize: '11px', color: '#64748b', marginTop: '4px' }}>
                      {selectedField.hidden
                        ? 'Non affiché dans l’aperçu du mode Carte ni dans les exports (PNG/PDF) ; sa valeur reste éditable dans le formulaire Carte.'
                        : 'Visible en mode Carte et dans les exports.'}
                    </div>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                    <div>
                      <label style={labelStyle}>X</label>
                      <input
                        type="number"
                        value={selectedField.x}
                        onChange={(e) =>
                          updateFieldProps(selectedField.id, {
                            x: clampNumber(e.target.value, selectedField.x, -100000, 100000),
                          })
                        }
                        style={inputStyle}
                      />
                    </div>
                    <div>
                      <label style={labelStyle}>Y</label>
                      <input
                        type="number"
                        value={selectedField.y}
                        onChange={(e) =>
                          updateFieldProps(selectedField.id, {
                            y: clampNumber(e.target.value, selectedField.y, -100000, 100000),
                          })
                        }
                        style={inputStyle}
                      />
                    </div>
                    <div>
                      <label style={labelStyle}>Largeur</label>
                      <input
                        type="number"
                        value={selectedField.width}
                        onChange={(e) =>
                          updateFieldProps(selectedField.id, {
                            width: clampNumber(e.target.value, selectedField.width, 1, 8192),
                          })
                        }
                        style={inputStyle}
                      />
                    </div>
                    <div>
                      <label style={labelStyle}>Hauteur</label>
                      <input
                        type="number"
                        value={selectedField.height}
                        onChange={(e) =>
                          updateFieldProps(selectedField.id, {
                            height: clampNumber(e.target.value, selectedField.height, 1, 8192),
                          })
                        }
                        style={inputStyle}
                      />
                    </div>
                    <div>
                      <label style={labelStyle}>Z (ordre)</label>
                      <input
                        type="number"
                        value={
                          selectedField.z ??
                          resolvedStyle.fields.findIndex((f) => f.id === selectedField.id)
                        }
                        onChange={(e) => {
                          const fallbackZ =
                            selectedField.z ??
                            resolvedStyle.fields.findIndex((f) => f.id === selectedField.id);
                          updateFieldProps(selectedField.id, {
                            z: clampNumber(e.target.value, fallbackZ, -100000, 100000),
                          });
                        }}
                        style={inputStyle}
                      />
                    </div>
                  </div>

                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: '1fr auto auto',
                      gap: '8px',
                      alignItems: 'end',
                    }}
                  >
                    <div>
                      <label htmlFor="field-rotation" style={labelStyle}>
                        Rotation (°)
                      </label>
                      <input
                        id="field-rotation"
                        type="number"
                        min={-360}
                        max={360}
                        value={selectedField.rotation ?? 0}
                        onChange={(e) =>
                          updateFieldProps(selectedField.id, {
                            rotation: clampNumber(
                              e.target.value,
                              selectedField.rotation ?? 0,
                              -360,
                              360,
                            ),
                          })
                        }
                        style={inputStyle}
                      />
                    </div>
                    <button
                      onClick={() =>
                        updateFieldProps(selectedField.id, { flipX: !selectedField.flipX })
                      }
                      style={smallBtnStyle}
                      title="Miroir horizontal"
                      aria-label="Miroir horizontal"
                      aria-pressed={Boolean(selectedField.flipX)}
                    >
                      ↔ H
                    </button>
                    <button
                      onClick={() =>
                        updateFieldProps(selectedField.id, { flipY: !selectedField.flipY })
                      }
                      style={smallBtnStyle}
                      title="Miroir vertical"
                      aria-label="Miroir vertical"
                      aria-pressed={Boolean(selectedField.flipY)}
                    >
                      ↕ V
                    </button>
                  </div>

                  {/* Text content for template-only fields */}
                  {selectedField.type === 'text' && selectedField.editableInCard === false && (
                    <div>
                      <label style={labelStyle}>Contenu (Template)</label>
                      <textarea
                        rows={selectedField.height > 60 ? 4 : 2}
                        value={selectedField.defaultValue || ''}
                        onChange={(e) =>
                          updateFieldProps(selectedField.id, { defaultValue: e.target.value })
                        }
                        style={inputStyle}
                      />
                    </div>
                  )}

                  {selectedField.type === 'richtext' && selectedField.editableInCard === false && (
                    <div>
                      <label style={labelStyle}>Contenu riche (Template)</label>
                      <RichTextEditor
                        value={selectedField.defaultValue || ''}
                        onChange={(html) =>
                          updateFieldProps(selectedField.id, { defaultValue: html })
                        }
                      />
                    </div>
                  )}

                  {/* Select Options Configuration */}
                  {selectedField.type === 'select' && (
                    <div
                      style={{
                        background: '#1e293b',
                        padding: '10px',
                        borderRadius: '6px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '6px',
                      }}
                    >
                      <div>
                        <label htmlFor="select-default-value" style={labelStyle}>
                          Valeur par défaut (Template)
                        </label>
                        <select
                          id="select-default-value"
                          value={selectedField.defaultValue || ''}
                          onChange={(e) =>
                            updateFieldProps(selectedField.id, { defaultValue: e.target.value })
                          }
                          style={inputStyle}
                        >
                          <option value="">-- Aucune --</option>
                          {(selectedField.options || []).map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                        <div style={{ fontSize: '11px', color: '#64748b', marginTop: '4px' }}>
                          Valeur utilisée pour les nouvelles cartes et l'aperçu du template.
                        </div>
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                        }}
                      >
                        <label style={{ ...labelStyle, marginBottom: 0 }}>
                          Options de la liste
                        </label>
                        <button
                          onClick={() => addSelectOption(selectedField)}
                          style={smallBtnStyle}
                        >
                          + Option
                        </button>
                      </div>
                      {(selectedField.options || []).map((opt, idx) => (
                        <div
                          key={idx}
                          style={{ display: 'flex', gap: '4px', alignItems: 'center' }}
                        >
                          <input
                            type="text"
                            placeholder="Clé"
                            value={opt.value}
                            onChange={(e) =>
                              updateSelectOption(selectedField, idx, 'value', e.target.value)
                            }
                            style={{
                              ...inputStyle,
                              width: '38%',
                              padding: '5px',
                              fontSize: '12px',
                            }}
                          />
                          <input
                            type="text"
                            placeholder="Texte affiché"
                            value={opt.label}
                            onChange={(e) =>
                              updateSelectOption(selectedField, idx, 'label', e.target.value)
                            }
                            style={{ ...inputStyle, flex: 1, padding: '5px', fontSize: '12px' }}
                          />
                          <button
                            onClick={() => removeSelectOption(selectedField, idx)}
                            style={{
                              background: '#7f1d1d',
                              color: '#fff',
                              border: 'none',
                              borderRadius: '4px',
                              padding: '4px 6px',
                              cursor: 'pointer',
                            }}
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Default checked state for checkbox fields */}
                  {selectedField.type === 'checkbox' && (
                    <div
                      style={{
                        background: '#1e293b',
                        padding: '10px',
                        borderRadius: '6px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '6px',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <input
                          id="checkbox-default-value"
                          type="checkbox"
                          checked={isCheckboxChecked(selectedField.defaultValue)}
                          onChange={(e) =>
                            updateFieldProps(selectedField.id, {
                              defaultValue: e.target.checked
                                ? CHECKBOX_CHECKED_VALUE
                                : CHECKBOX_UNCHECKED_VALUE,
                            })
                          }
                          style={{ width: 16, height: 16 }}
                        />
                        <label
                          htmlFor="checkbox-default-value"
                          style={{ ...labelStyle, marginBottom: 0 }}
                        >
                          {STRINGS.checkboxDefaultState}
                        </label>
                      </div>
                      <div style={{ fontSize: '11px', color: '#64748b' }}>
                        Valeur utilisée pour les nouvelles cartes et l'aperçu du template.
                      </div>
                    </div>
                  )}

                  {/* Image Link, Opacity & Default URL */}
                  {selectedField.type === 'image' && selectedImageSource && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      {mode === 'template' && (
                        <div>
                          <label htmlFor="image-link-select" style={labelStyle}>
                            {STRINGS.imageLink}
                          </label>
                          <select
                            id="image-link-select"
                            value={selectedField.linkedTo ?? ''}
                            onChange={(e) => setImageLink(selectedField.id, e.target.value)}
                            style={inputStyle}
                          >
                            <option value="">{STRINGS.noImageLink}</option>
                            {imageLinkCandidates.map((field) => (
                              <option key={field.id} value={field.id}>
                                {field.label} ({field.id})
                              </option>
                            ))}
                          </select>
                          {selectedImageGroup && selectedImageGroup.members.length > 1 && (
                            <div style={{ fontSize: '11px', color: '#f59e0b', marginTop: '4px' }}>
                              {STRINGS.sharedImageSource} — {selectedImageGroup.members.length}{' '}
                              images
                            </div>
                          )}
                        </div>
                      )}
                      {selectedField.editableInCard === false && (
                        <label
                          style={{
                            ...toolBtnStyle,
                            justifyContent: 'center',
                            background: '#334155',
                          }}
                        >
                          <Upload size={14} /> Choisir une image (Template)
                          <input
                            type="file"
                            accept="image/*"
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              if (!file) return;
                              requestImageCrop(
                                file,
                                selectedImageSource.width / Math.max(1, selectedImageSource.height),
                                { kind: 'field', id: selectedImageSource.id },
                              );
                              e.target.value = '';
                            }}
                            style={{ display: 'none' }}
                          />
                        </label>
                      )}
                      <div>
                        <label style={labelStyle}>
                          Opacité ({Math.round((selectedField.opacity ?? 1) * 100)}%)
                        </label>
                        <input
                          type="range"
                          min={0.1}
                          max={1}
                          step={0.05}
                          value={selectedField.opacity ?? 1}
                          onChange={(e) =>
                            updateFieldProps(selectedField.id, { opacity: Number(e.target.value) })
                          }
                          style={{ width: '100%' }}
                        />
                      </div>
                      <div>
                        <label style={labelStyle}>
                          {selectedImageSource.id !== selectedField.id
                            ? `${STRINGS.sharedImageSource} (${selectedImageSource.label})`
                            : selectedField.editableInCard === false
                              ? 'Image (URL / Template)'
                              : 'Image par défaut (URL)'}
                        </label>
                        <input
                          type="text"
                          placeholder="https://..."
                          value={
                            selectedImageSource.defaultValue?.startsWith('data:')
                              ? ''
                              : selectedImageSource.defaultValue || ''
                          }
                          onChange={(e) =>
                            updateFieldProps(selectedImageSource.id, {
                              defaultValue: e.target.value,
                            })
                          }
                          style={inputStyle}
                        />
                        {selectedImageSource.defaultValue && (
                          <button
                            onClick={() =>
                              updateFieldProps(selectedImageSource.id, { defaultValue: '' })
                            }
                            style={{
                              ...smallBtnStyle,
                              background: '#7f1d1d',
                              color: '#fecaca',
                              marginTop: '6px',
                            }}
                          >
                            Retirer l'image (Template)
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Text & Select Typography */}
                  {(selectedField.type === 'text' ||
                    selectedField.type === 'select' ||
                    selectedField.type === 'richtext' ||
                    selectedField.type === 'checkbox') && (
                    <>
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                        <div>
                          <label style={labelStyle}>Taille Police</label>
                          <input
                            type="number"
                            value={selectedField.fontSize || 16}
                            onChange={(e) =>
                              updateFieldProps(selectedField.id, {
                                fontSize: clampNumber(e.target.value, 16, 1, 512),
                              })
                            }
                            style={inputStyle}
                          />
                        </div>
                        <div>
                          <label style={labelStyle}>Alignement</label>
                          <select
                            value={selectedField.align || 'left'}
                            onChange={(e) =>
                              updateFieldProps(selectedField.id, { align: e.target.value as any })
                            }
                            style={inputStyle}
                          >
                            <option value="left">Gauche</option>
                            <option value="center">Centre</option>
                            <option value="right">Droite</option>
                          </select>
                        </div>
                      </div>
                      <div>
                        <label style={labelStyle}>Police</label>
                        <select
                          value={selectedField.fontFamily || 'Arial'}
                          onChange={(e) => {
                            const family = e.target.value;
                            updateFieldProps(selectedField.id, { fontFamily: family });
                            loadGoogleFont(family).then(() => stageRef.current?.batchDraw());
                          }}
                          style={inputStyle}
                        >
                          <option value="Arial">Arial (système)</option>
                          {DEFAULT_GAMING_FONTS.map((font) => (
                            <option key={font.family} value={font.family}>
                              {font.family}
                            </option>
                          ))}
                        </select>
                      </div>
                      <ColorPicker
                        label="Couleur du texte"
                        value={selectedField.color || '#ffffff'}
                        onChange={(color) => updateFieldProps(selectedField.id, { color })}
                      />
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                        <div>
                          <label style={labelStyle}>{STRINGS.verticalAlign}</label>
                          <select
                            value={selectedField.verticalAlign || 'top'}
                            onChange={(e) =>
                              updateFieldProps(selectedField.id, {
                                verticalAlign: e.target.value as NonNullable<
                                  TemplateField['verticalAlign']
                                >,
                              })
                            }
                            style={inputStyle}
                          >
                            <option value="top">Haut</option>
                            <option value="middle">Milieu</option>
                            <option value="bottom">Bas</option>
                          </select>
                        </div>
                        <div>
                          <label style={labelStyle}>{STRINGS.lineHeight}</label>
                          <input
                            type="number"
                            min={0.5}
                            max={5}
                            step={0.05}
                            value={selectedField.lineHeight ?? 1.25}
                            onChange={(e) =>
                              updateFieldProps(selectedField.id, {
                                lineHeight: clampNumber(e.target.value, 1.25, 0.5, 5),
                              })
                            }
                            style={inputStyle}
                          />
                        </div>
                        <div>
                          <label style={labelStyle}>{STRINGS.letterSpacing}</label>
                          <input
                            type="number"
                            min={-100}
                            max={100}
                            step={0.5}
                            value={selectedField.letterSpacing ?? 0}
                            onChange={(e) =>
                              updateFieldProps(selectedField.id, {
                                letterSpacing: clampNumber(e.target.value, 0, -100, 100),
                              })
                            }
                            style={inputStyle}
                          />
                        </div>
                        <div>
                          <label style={labelStyle}>{STRINGS.strokeWidth}</label>
                          <input
                            type="number"
                            min={0}
                            max={100}
                            step={0.5}
                            value={
                              selectedField.strokeWidth ??
                              (selectedField.type === 'checkbox' ? 2 : 0)
                            }
                            onChange={(e) =>
                              updateFieldProps(selectedField.id, {
                                strokeWidth: clampNumber(
                                  e.target.value,
                                  selectedField.type === 'checkbox' ? 2 : 0,
                                  0,
                                  100,
                                ),
                              })
                            }
                            style={inputStyle}
                          />
                        </div>
                      </div>
                      <ColorPicker
                        label={STRINGS.textStroke}
                        value={selectedField.stroke || '#020617'}
                        onChange={(stroke) => updateFieldProps(selectedField.id, { stroke })}
                      />
                    </>
                  )}

                  {selectedField.type === 'checkbox' && (
                    <ColorPicker
                      label={STRINGS.checkboxFill}
                      value={selectedField.fill || '#0f172a'}
                      onChange={(fill) => updateFieldProps(selectedField.id, { fill })}
                    />
                  )}

                  {selectedField.type === 'box' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                      <ColorPicker
                        label="Remplissage"
                        value={selectedField.fill || '#0f172a'}
                        onChange={(fill) => updateFieldProps(selectedField.id, { fill })}
                      />
                      <ColorPicker
                        label="Contour"
                        value={selectedField.color || '#334155'}
                        onChange={(color) => updateFieldProps(selectedField.id, { color })}
                      />
                      <div>
                        <label htmlFor="box-border-width" style={labelStyle}>
                          {STRINGS.strokeWidth}
                        </label>
                        <input
                          id="box-border-width"
                          type="number"
                          min={0}
                          max={100}
                          step={0.5}
                          value={selectedField.strokeWidth ?? 2}
                          onChange={(e) =>
                            updateFieldProps(selectedField.id, {
                              strokeWidth: clampNumber(
                                e.target.value,
                                selectedField.strokeWidth ?? 2,
                                0,
                                100,
                              ),
                            })
                          }
                          style={inputStyle}
                        />
                      </div>
                    </div>
                  )}

                  {/* Custom JS Render Hook */}
                  <div>
                    <ScriptHelpPanel
                      open={showScriptHelp}
                      onToggle={() => setShowScriptHelp((value) => !value)}
                    />
                    <textarea
                      rows={4}
                      placeholder={`// Variables: card, style, field
if (card.puissance > 3) {
  return { color: '#f59e0b' };
}
return { color: '#ffffff', visible: true };`}
                      value={selectedField.script || ''}
                      onChange={(e) =>
                        updateFieldProps(selectedField.id, { script: e.target.value })
                      }
                      style={{
                        ...inputStyle,
                        fontFamily: 'monospace',
                        fontSize: '12px',
                        background: '#020617',
                      }}
                    />
                    {visibleScriptError && (
                      <div style={{ color: '#f87171', fontSize: '11px', marginTop: '4px' }}>
                        Erreur JS : {visibleScriptError}
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <p style={{ color: '#64748b', fontSize: '14px', marginTop: '16px' }}>
                  Cliquez sur un élément de la carte pour le déplacer, le redimensionner ou modifier
                  ses options.
                </p>
              )}
            </>
          )}
        </ErrorBoundary>
      </div>

      {cropRequest && (
        <ImageCropper
          imageSrc={cropRequest.src}
          aspectRatio={cropRequest.aspectRatio}
          onCropComplete={commitCroppedImage}
          onCancel={() => setCropRequest(null)}
        />
      )}

      {showPdfOptions && (
        <PdfOptionsDialog
          options={pdfOptions}
          cardWidthMm={cards.length > 0 ? deckPrintWidthsMm : exportedCardWidthMm}
          onChange={setPdfOptions}
          onCancel={() => setShowPdfOptions(false)}
          onGenerate={() => {
            setShowPdfOptions(false);
            void handleExportDeckPdf();
          }}
        />
      )}
    </div>
  );
}
