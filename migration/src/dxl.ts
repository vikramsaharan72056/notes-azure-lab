/**
 * EXTRACT: read a DXL export into plain objects.
 *
 * The file is split into <document> blocks first and each block is parsed on its own. Real NSF exports can
 * be several GB, so you never load one giant XML tree; you stream document by document. Rich text is kept
 * as its raw XML so the transform step can convert it to HTML in document order.
 */
import { readFileSync } from 'node:fs';
import { XMLParser } from 'fast-xml-parser';

export interface NotesFile {
  name: string;
  size: number;
  data: Buffer;
}

export interface NotesItem {
  name: string;
  /** text | number | datetime | textlist | richtext | file */
  kind: string;
  values: string[];
  readers?: boolean;
  authors?: boolean;
  /** Raw XML of a rich text item. */
  richXml?: string;
}

export interface NotesDoc {
  unid: string;
  form: string;
  created: string; // DXL datetime
  modified: string;
  items: Map<string, NotesItem>;
  files: NotesFile[];
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  parseTagValue: false, // keep "00001" as text
  parseAttributeValue: false,
  isArray: (name) => name === 'item' || name === 'text',
});

export function* readDxl(path: string): Generator<NotesDoc> {
  const xml = readFileSync(path, 'utf8');
  const blocks = xml.match(/<document\b[\s\S]*?<\/document>/g) || [];
  for (const block of blocks) yield parseDocument(block);
}

function parseDocument(block: string): NotesDoc {
  const d = parser.parse(block).document;
  const info = d.noteinfo;
  const items = new Map<string, NotesItem>();
  const files: NotesFile[] = [];

  for (const it of d.item || []) {
    const name: string = it.name;
    if (it.object?.file) {
      const f = it.object.file;
      const data = Buffer.from(String(f.filedata ?? ''), 'base64');
      files.push({ name: f.name, size: Number(f.size), data });
      continue;
    }
    let item: NotesItem;
    if (it.richtext !== undefined) {
      const raw = block.match(new RegExp(`<item name='${name.replace(/\$/g, '\\$')}'><richtext>([\\s\\S]*?)</richtext></item>`));
      item = { name, kind: 'richtext', values: [], richXml: raw ? raw[1] : '' };
    } else if (it.textlist) {
      item = { name, kind: 'textlist', values: (it.textlist.text || []).map(String) };
    } else if (it.number !== undefined) {
      item = { name, kind: 'number', values: [String(it.number)] };
    } else if (it.datetime !== undefined) {
      item = { name, kind: 'datetime', values: [String(it.datetime)] };
    } else {
      item = { name, kind: 'text', values: (it.text || ['']).map((t: unknown) => (typeof t === 'object' ? '' : String(t))) };
    }
    if (it.readers === 'true') item.readers = true;
    if (it.authors === 'true') item.authors = true;
    items.set(name, item);
  }

  return {
    unid: info.unid,
    form: d.form,
    created: String(info.created.datetime),
    modified: String(info.modified.datetime),
    items,
    files,
  };
}

/** First value of an item, or undefined when the document does not have it (schema drift). */
export const val = (doc: NotesDoc, name: string): string | undefined => doc.items.get(name)?.values[0];
