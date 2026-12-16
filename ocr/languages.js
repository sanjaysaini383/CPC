// OCR languages offered in the popup and the OCR panel. English ships with
// CPC (vendor/tesseract/lang). The others are downloaded once from the
// jsDelivr CDN (tesseract.js language data, a few MB each) the first time
// they are used, then kept in the extension's IndexedDB.
export const OCR_LANGUAGES = [
  { value: 'eng', label: 'English' },
  { value: 'chi_sim+eng', label: 'Chinese, Simplified' },
  { value: 'chi_tra+eng', label: 'Chinese, Traditional' },
  { value: 'jpn+eng', label: 'Japanese' },
  { value: 'kor+eng', label: 'Korean' },
  { value: 'hin+eng', label: 'Hindi' },
  { value: 'ben+eng', label: 'Bengali' },
  { value: 'tam+eng', label: 'Tamil' },
  { value: 'tel+eng', label: 'Telugu' },
  { value: 'ara+eng', label: 'Arabic' },
  { value: 'rus+eng', label: 'Russian' },
  { value: 'ukr+eng', label: 'Ukrainian' },
  { value: 'deu', label: 'German' },
  { value: 'fra', label: 'French' },
  { value: 'spa', label: 'Spanish' },
  { value: 'por', label: 'Portuguese' },
  { value: 'ita', label: 'Italian' },
  { value: 'nld', label: 'Dutch' },
  { value: 'pol', label: 'Polish' },
  { value: 'tur', label: 'Turkish' },
  { value: 'vie', label: 'Vietnamese' },
  { value: 'tha', label: 'Thai' },
  { value: 'ind', label: 'Indonesian' },
];

export const BUNDLED_LANGS = new Set(['eng']);
export const DEFAULT_OCR_LANG = 'eng';

export const isBundled = (langs) => String(langs).split('+').every((l) => BUNDLED_LANGS.has(l));

export function fillLanguageSelect(select, value) {
  select.replaceChildren(
    ...OCR_LANGUAGES.map(({ value: v, label }) => {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = BUNDLED_LANGS.has(v) ? label : `${label} (downloads once)`;
      return o;
    })
  );
  select.value = OCR_LANGUAGES.some((l) => l.value === value) ? value : DEFAULT_OCR_LANG;
}
