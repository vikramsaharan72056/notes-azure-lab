/**
 * EXTRACT: read a DXL export into plain objects.
 *
 * A real NSF export can be several gigabytes, so the file is never loaded whole. It is read in 1 MB chunks and
 * every complete <document>...</document> block is parsed and handed over on its own; memory use stays at
 * roughly one chunk plus one document. Rich text is kept as its raw XML so the transform step can convert it
 * to HTML in document order.
 */
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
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

/** Streams the documents of a DXL file, one at a time: `for await (const doc of readDxl(path))`. */
export async function* readDxl(path: string): AsyncGenerator<NotesDoc> {
  let buffer = '';
  for await (const chunk of createReadStream(path, { encoding: 'utf8', highWaterMark: 1 << 20 })) {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf('</document>')) !== -1) {
      const start = Math.max(buffer.lastIndexOf('<document ', end), buffer.lastIndexOf('<document>', end));
      yield parseDocument(buffer.slice(start, end + '</document>'.length));
      buffer = buffer.slice(end + '</document>'.length);
    }
  }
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
      item = { name, kind: 'textlist', values: (it.textlist.text || []).map((t: unknown) => (typeof t === 'object' ? '' : String(t))) };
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

/**
 * Every name in every Readers (or Authors) item of a document. A document can have several Readers items and
 * Notes combines them; empty values are ignored, and a Readers item with no names does not restrict anything.
 */
export function namesIn(doc: NotesDoc, kind: 'readers' | 'authors'): string[] {
  const all = [...doc.items.values()].filter((i) => i[kind]).flatMap((i) => i.values.map((v) => v.trim()));
  return [...new Set(all.filter(Boolean))];
}

/** SHA-256 of an attachment, used by the migration and (independently) by the validation. */
export const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
