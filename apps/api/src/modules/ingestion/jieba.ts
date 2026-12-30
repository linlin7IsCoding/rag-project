import { Jieba } from '@node-rs/jieba';
import { dict } from '@node-rs/jieba/dict.js';

let jieba: Jieba | null = null;

function getJieba(): Jieba {
  jieba ??= Jieba.withDict(dict);
  return jieba;
}

/** Chinese-aware word segmentation used to build Postgres `simple` tsvector input. */
export function segmentForTsv(text: string): string {
  return getJieba()
    .cut(text, true)
    .map((word) => word.trim())
    .filter((word) => word.length > 0)
    .join(' ');
}
