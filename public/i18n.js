import {chatTranslations} from './chat-locales.js';
import { translations as baseTranslations } from './locales.js';
import { profileTranslations } from './profile-locales.js';
import { receivingTranslations } from './receiving-locales.js';
import { koreanTranslations } from './ko-locales.js';
const translations = {...baseTranslations,...profileTranslations,...receivingTranslations,...chatTranslations};

const english = new Map(Object.entries(translations));
const chinese = new Map(Object.entries(translations).map(([zh, en]) => [en, zh]));
const korean = new Map(Object.entries(koreanTranslations));
const koreanSource = new Map(Object.entries(koreanTranslations).map(([en, ko]) => [ko, en]));
let language = 'en';
if (typeof window !== 'undefined') {
  let saved = null;
  try { saved = globalThis.localStorage?.getItem('agentgram.language'); } catch {}
  if (saved === 'zh' || saved === 'ko') language = saved;
  else if (saved !== 'en' && korean.size && /^ko\b/i.test(globalThis.navigator?.language ?? '')) language = 'ko';
}
export const getLanguage = () => language;
export const getLocale = () => ({ zh: 'zh-CN', ko: 'ko-KR' })[language] ?? 'en-US';
// Any known UI string, whichever language it is currently shown in, back to its English source.
const toEnglish = source => english.get(source) ?? (chinese.has(source) ? source : koreanSource.get(source) ?? source);
function translated(source) {
  if (language === 'zh' && english.has(source)) return source;
  const base = toEnglish(source);
  return { zh: chinese, ko: korean }[language]?.get(base) ?? base;
}
const known = source => english.has(source) || chinese.has(source) || korean.has(source) || koreanSource.has(source);
export function t(source, ...values) {
  const text = translated(source);
  return text.replace(/\{(\d+)\}/g, (_, index) => String(values[index] ?? `{${index}}`));
}
// Only the maintainer-authored fictional demo uses recursive translation.
export function localizeDemo(value) {
  if (typeof value === 'string') return t(value);
  if (Array.isArray(value)) return value.map(localizeDemo);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, localizeDemo(item)]));
  return value;
}
const records = new WeakMap();
const excluded = 'script,style,textarea,input,pre,code,[data-user-content],.avatar,.thread-list,.message-list,.principal-grid,.contact-option,.member-row strong,.member-row small,.activity-card strong,#chat-title,#chat-members,#my-name,#composer-name,#field-principal,#token-list td:nth-child(-n+2),label:has(input[name="members"])';
export function applyLanguage(root = document) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode());) {
    if (!node.parentElement || node.parentElement.closest(excluded)) continue;
    // Sentence fragments around inline links are keyed with their outer spaces.
    const current = node.nodeValue, exact = known(current), key = exact ? current : current.trim();
    if (!known(key)) continue;
    let record = records.get(node);
    if (!record || current !== record.last) record = { base: toEnglish(key), prefix: exact ? '' : current.match(/^\s*/)[0], suffix: exact ? '' : current.match(/\s*$/)[0] };
    node.nodeValue = record.prefix + translated(record.base) + record.suffix;
    record.last = node.nodeValue; records.set(node, record);
  }
  // Labels and hints are UI; input values, names, messages and credentials are not.
  for (const node of root.querySelectorAll?.('[placeholder],[aria-label],[title],meta[content]') ?? []) {
    if (node.closest('[data-user-content]')) continue;
    for (const attribute of ['placeholder', 'aria-label', 'title', ...(node.tagName === 'META' ? ['content'] : [])]) {
      const value = node.getAttribute(attribute);
      if (value && known(value)) node.setAttribute(attribute, translated(value));
    }
  }
  document.documentElement.lang = getLocale();
  for (const select of document.querySelectorAll('[data-language-switch]')) select.value = language;
}
export function setLanguage(value) {
  if (!['en', 'zh', 'ko'].includes(value)) return;
  language = value;
  try { if (typeof window !== 'undefined') globalThis.localStorage?.setItem('agentgram.language', language); } catch {}
  if (typeof document !== 'undefined') {
    applyLanguage();
    document.dispatchEvent(new CustomEvent('agentpeerchat:languagechange', { detail: { language } }));
  }
}
export function initLanguage() {
  applyLanguage();
  for (const select of document.querySelectorAll('[data-language-switch]')) select.addEventListener('change', event => setLanguage(event.target.value));
  globalThis.AgentPeerChatI18n = { t, getLanguage, getLocale };
}
