/** Shared chart-reader types (JSDoc). No runtime exports beyond constants. */

/** @typedef {'found' | 'empty' | 'not-found' | 'ambiguous' | 'unreadable'} SectionState */

/**
 * @typedef {{
 *   name: string,
 *   dose: string | null,
 *   route: string | null,
 *   frequency: string | null,
 *   status: string | null,
 * }} Medication
 */

/**
 * @typedef {{
 *   substance: string,
 *   reaction: string | null,
 * }} Allergy
 */

/**
 * @typedef {{
 *   name: string,
 *   status: string | null,
 * }} Problem
 */

/**
 * @typedef {{
 *   text: string,
 *   date: string | null,
 * }} ChartNote
 */

/**
 * @typedef {{
 *   kind: string,
 *   value: string,
 *   unit: string | null,
 *   date: string | null,
 * }} Vital
 */

/**
 * @typedef {{
 *   state: SectionState,
 *   items?: Medication[],
 *   listUpdatedAt?: string | null,
 *   reason?: string | null,
 * }} MedsSection
 */

/**
 * @typedef {{
 *   state: SectionState,
 *   items?: Allergy[],
 *   listUpdatedAt?: string | null,
 *   reason?: string | null,
 * }} AllergiesSection
 */

/**
 * @typedef {{
 *   state: SectionState,
 *   items?: Problem[],
 *   listUpdatedAt?: string | null,
 *   reason?: string | null,
 * }} ProblemsSection
 */

/**
 * @typedef {{
 *   state: SectionState,
 *   note?: ChartNote | null,
 *   reason?: string | null,
 * }} LastNoteSection
 */

/**
 * @typedef {{
 *   state: SectionState,
 *   items?: Vital[],
 *   listUpdatedAt?: string | null,
 *   reason?: string | null,
 * }} VitalsSection
 */

/**
 * In-memory chart snapshot. Never includes banner name/DOB/pid.
 * @typedef {{
 *   meds: MedsSection,
 *   allergies: AllergiesSection,
 *   problems: ProblemsSection,
 *   lastNote: LastNoteSection,
 *   vitals: VitalsSection,
 * }} ChartSnapshot
 */

/**
 * Optional recipe pin for a section (v8 §9.4 hook). Locators are structural
 * only — never page text values.
 * @typedef {{
 *   css?: string | null,
 *   heading?: string | null,
 *   landmark?: string | null,
 * }} SectionLocatorPin
 */

/**
 * @typedef {{
 *   meds?: SectionLocatorPin,
 *   allergies?: SectionLocatorPin,
 *   problems?: SectionLocatorPin,
 *   lastNote?: SectionLocatorPin,
 *   vitals?: SectionLocatorPin,
 * }} ChartSectionPins
 */

export const SECTION_STATES = Object.freeze(['found', 'empty', 'not-found', 'ambiguous', 'unreadable']);
export const UNREADABLE_REASON = Object.freeze({UNRECOGNISED_HEADERS: 'unrecognised-headers'});

/** OpenEMR / GNU Health locked test patient ids — always refuse. */
export const REFUSED_PIDS = Object.freeze(new Set(['2', '7', '10', '35', '36', '37', '38']));
