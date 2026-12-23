/** Only a final positive decimal suffix marks a temporary tag. */
export const DEFAULT_TAG_TYPES = ['move', 'add', 'delete'] as const;
export const MAX_TAGS = 16;
const typeName = '[a-z가-힣][a-z가-힣0-9]*(?:-[a-z가-힣][a-z가-힣0-9]*)*';
const suffix = '-[1-9][0-9]{0,8}';
export const TAG_TYPE_PATTERN = '^(?=.{1,32}$)' + typeName + '$';
export const TAG_PATTERN = '^(?=.{1,32}(?:' + suffix + ')?$)' + typeName + '(?:' + suffix + ')?$';
const tagType = new RegExp(TAG_TYPE_PATTERN);
const tag = new RegExp(TAG_PATTERN);
const numberSuffix = new RegExp(suffix + '$');

export function tagBase(value: string): string {
  return value.replace(numberSuffix, '');
}
export function validateTagType(value: unknown): string {
  if (typeof value !== 'string' || !tagType.test(value)) {
    throw new Error('A tag type must have 1 to 32 characters. Use lowercase letters, Hangul, digits and hyphens. Start each part with a letter.');
  }
  return value;
}
export function validateTags(value: unknown, label = 'tags'): string[] {
  if (!Array.isArray(value) || value.length > MAX_TAGS || new Set(value).size !== value.length) {
    throw new Error(label + ' must be an array of at most ' + MAX_TAGS + ' distinct tags.');
  }
  for (const item of value) {
    if (typeof item !== 'string' || !tag.test(item)) {
      throw new Error(label + ' must contain valid tag types with an optional positive suffix such as move-1.');
    }
  }
  return value;
}

type TaggedChange = {before: string | null; after: string | null; tags?: string[]; undoTags?: string[]};

/** Logical lines on each side determine the limit, independent of preview wrapping. */
export function checkTagLimit(entry: TaggedChange, index: number, previous?: TaggedChange): void {
  if ((entry.undoTags ?? entry.tags ?? []).length <= 1 || entry.before?.includes('\n') || entry.after?.includes('\n')) return;
  // An amendment may carry through older assignments on an otherwise unchanged entry.
  if (previous && previous.before === entry.before && previous.after === entry.after &&
      JSON.stringify(previous.tags) === JSON.stringify(entry.tags)) return;
  throw new Error('Request.request[' + index + '].tags allows at most one tag on a single-line change. Keep one tag or clear the list.');
}

export function permanentTags(tags: string[]): string[] {
  return tags.filter(name => !numberSuffix.test(name));
}

/** Preserve order across Undo with a snapshot only when a numbered tag expires. */
export function readEntryTags(entry: Record<string, unknown>, label: string): {tags?: string[]; undoTags?: string[]} {
  if (entry.tags === undefined && entry.undoTags === undefined) return {};
  const tags = entry.tags === undefined ? [] : validateTags(entry.tags, label + '.tags');
  if (entry.status !== 'pending' && permanentTags(tags).length !== tags.length) {
    throw new Error(label + '.tags can only contain numbered tags while pending.');
  }
  if (entry.undoTags === undefined) return {tags};
  const undoTags = validateTags(entry.undoTags, label + '.undoTags');
  const retained = permanentTags(undoTags);
  if (entry.status === 'pending' || retained.length === undoTags.length ||
      retained.length !== tags.length || retained.some((name, i) => name !== tags[i])) {
    throw new Error(label + '.undoTags must be a reviewed entry’s original tag list with its numbered tags included.');
  }
  return {tags, undoTags};
}
