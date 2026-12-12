import type { ImageTagContent } from '@/st/imageTagRegex';
import { buildEntryTag, type CharTagEntry } from '@/state/charTags';

/**
 * fork:图片浏览「只看人物」用——认出一张图的提示词里画了谁。
 *
 * 1. tag 里有 <characters>(分角色提示词)的,直接用里面写的名字。
 * 2. 没有的:写 tag 时 @名字 已经被换成角色库里的外貌词,名字不在了,只能拿角色库反过来对:
 *    - 提示词里有这个人整条外貌词(或自然语言描述)就算;
 *    - 衣服之类后来变过、整条对不上时,退一步看发型 + 眼睛两项是不是都在(改过的旧值也算)。
 *    只有一项的不认,免得「黑发」这种词把不相干的人都算进来。
 */

/** 逗号两边的空格、大小写、连续空白都不算差别。 */
function norm(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/\s*,\s*/g, ',')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 太短的词条(比如只有 1girl)不拿来认人。 */
const MIN_WHOLE = 8;

function fieldVariants(entry: CharTagEntry, field: 'hair' | 'eyes'): string[] {
  const past = (entry.history ?? []).filter(record => record.field === field).flatMap(record => [record.from, record.to]);
  return [...new Set([entry.fields[field], ...past].map(norm).filter(Boolean))];
}

export function detectCharacters(content: ImageTagContent, entries: readonly CharTagEntry[]): string[] {
  const named = content.characters.map(character => character.name.trim()).filter(Boolean);
  const text = norm(
    [content.tag, content.nl, ...content.characters.flatMap(character => [character.tag, character.nl])].join(' , '),
  );
  const found: string[] = [];
  for (const entry of entries) {
    if (named.includes(entry.name)) continue;
    const whole = norm(buildEntryTag(entry));
    const nl = norm(entry.nl);
    if ((whole.length >= MIN_WHOLE && text.includes(whole)) || (nl.length >= MIN_WHOLE && text.includes(nl))) {
      found.push(entry.name);
      continue;
    }
    const hair = fieldVariants(entry, 'hair');
    const eyes = fieldVariants(entry, 'eyes');
    if (hair.some(value => text.includes(value)) && eyes.some(value => text.includes(value))) found.push(entry.name);
  }
  return [...new Set([...named, ...found])];
}
