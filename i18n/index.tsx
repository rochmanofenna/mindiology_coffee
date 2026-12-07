// i18n/index.tsx — English / Indonesian language switch.
//
// - `useLang()` in components: { lang, setLang, t }. Components that call it
//   re-render when the language changes.
// - `tr()` / `getLang()` for code outside components (formatters, alerts in
//   contexts). They read the current language from module state that the
//   provider keeps in sync.
// - First launch follows the phone's language (Indonesian phones → 'id',
//   anything else → 'en'); the user's choice is saved and wins after that.
// - Menu item names/descriptions come from the POS (ESB) and are not translated.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { storageGet, storageSet } from '@/utils/cache';
import { strings, type Lang, type StringKey } from './strings';

export type { Lang, StringKey };

const LANG_KEY = 'pref:language';
let currentLang: Lang = detectDeviceLang();

function detectDeviceLang(): Lang {
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale || '';
    return /^(id|in)\b/i.test(locale) ? 'id' : 'en';
  } catch {
    return 'id';
  }
}

export function getLang(): Lang {
  return currentLang;
}

/** Translate outside React. `vars` fills {placeholders}. */
export function tr(key: StringKey, vars?: Record<string, string | number>): string {
  const table = strings[currentLang] ?? strings.id;
  // Singular form: when n === 1 and a `<key>.one` string exists, use it.
  const oneKey = `${key}.one` as StringKey;
  const k = vars?.n === 1 && (table as Record<string, string>)[oneKey] ? oneKey : key;
  let s: string = table[k] ?? strings.id[k] ?? key;
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  return s;
}

/** BCP-47 locale for dates. Rupiah amounts always use Indonesian number formatting. */
export function dateLocale(): string {
  return currentLang === 'id' ? 'id-ID' : 'en-GB';
}

interface LangState {
  lang: Lang;
  setLang: (l: Lang) => void;
  t: typeof tr;
}

const LangContext = createContext<LangState>({ lang: currentLang, setLang: () => {}, t: tr });

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(currentLang);

  useEffect(() => {
    storageGet(LANG_KEY).then(saved => {
      if (saved === 'id' || saved === 'en') {
        currentLang = saved;
        setLangState(saved);
      }
    });
  }, []);

  const setLang = useCallback((l: Lang) => {
    currentLang = l;
    setLangState(l);
    storageSet(LANG_KEY, l).catch(() => {});
  }, []);

  // `t` changes identity with the language so memoised children re-render too.
  const t = useCallback<typeof tr>((key, vars) => tr(key, vars), [lang]);
  const value = useMemo(() => ({ lang, setLang, t }), [lang, setLang, t]);
  return <LangContext.Provider value={value}>{children}</LangContext.Provider>;
}

export function useLang() {
  return useContext(LangContext);
}
