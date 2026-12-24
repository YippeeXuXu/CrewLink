import { writeZip } from '../office/zip.js';
import { escapeMarkup, parseDeliveryMarkup } from './delivery-markup.mjs';

const xml = value => escapeMarkup(value.replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '\uFFFD'));
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const ns = 'http://schemas.openxmlformats.org/package/2006/relationships';

export function messageDocx(tokens) {
  const root = parseDeliveryMarkup(tokens);
  const links = [];
  function inline(node, marks) {
    if (typeof node === 'string') {
      const properties = [
        marks.bold ? '<w:b/>' : '', marks.em ? '<w:i/>' : '', marks.strike ? '<w:strike/>' : '',
        marks.mono ? '<w:rFonts w:ascii="Menlo" w:hAnsi="Consolas"/>' : '',
        marks.size ? `<w:sz w:val="${marks.size}"/><w:szCs w:val="${marks.size}"/>` : '',
        marks.link ? '<w:color w:val="244C90"/><w:u w:val="single"/>' : '',
      ].join('');
      const lines = node.split('\n').map(line => `<w:t xml:space="preserve">${xml(line)}</w:t>`).join('<w:br/>');
      return `<w:r>${properties ? `<w:rPr>${properties}</w:rPr>` : ''}${lines}</w:r>`;
    }
    if (node.tag === 'br') return '<w:r><w:br/></w:r>';
    const body = node.children.map(child => inline(child, {
      ...marks, bold: marks.bold || node.tag === 'strong', em: marks.em || node.tag === 'em',
      strike: marks.strike || node.tag === 'del', mono: marks.mono || node.tag === 'code', link: marks.link || Boolean(node.href),
    })).join('');
    if (!node.href) return body;
    links.push(node.href);
    return `<w:hyperlink r:id="rId${links.length}">${body}</w:hyperlink>`;
  }
  function paragraph(children, marks = {}, prefix = '') {
    const style = marks.size ? '<w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/></w:pPr>' : '';
    return `<w:p>${style}${prefix ? inline(prefix, marks) : ''}${children.map(child => inline(child, marks)).join('')}</w:p>`;
  }
  const inlineTags = new Set(['strong', 'em', 'del', 'code', 'br', 'a']);
  function blocks(nodes) {
    const output = [];
    let pending = [];
    const flush = () => { if (pending.length) { output.push(paragraph(pending)); pending = []; } };
    for (const node of nodes) {
      if (typeof node === 'string' || inlineTags.has(node.tag)) { pending.push(node); continue; }
      flush();
      if (node.tag === 'ul' || node.tag === 'ol') {
        let number = 0;
        for (const item of node.children.filter(child => child.tag === 'li')) {
          const prefix = node.tag === 'ol' ? `${++number}. ` : '• ';
          const [first, ...rest] = item.children;
          const flat = typeof first === 'string' || inlineTags.has(first?.tag);
          if (flat) output.push(paragraph(item.children.filter(child => typeof child === 'string' || inlineTags.has(child.tag)), {}, prefix));
          else output.push(paragraph(first?.children ?? [], {}, prefix));
          output.push(blocks(flat ? rest.filter(child => child.tag && !inlineTags.has(child.tag)) : rest));
        }
      } else if (node.tag === 'table') {
        const borders = ['top','left','bottom','right','insideH','insideV']
          .map(edge => `<w:${edge} w:val="single" w:sz="4" w:color="ABB5BF"/>`).join('');
        const rows = node.children.flatMap(group => group.tag === 'tr' ? [group] : group.children ?? []);
        const columnCount = Math.max(1, ...rows.map(row => row.children.length));
        const grid = '<w:gridCol w:w="1800"/>'.repeat(columnCount);
        const content = rows.filter(row => row.tag === 'tr').map(row => `<w:tr>${row.children.filter(cell => ['td','th'].includes(cell.tag)).map(cell =>
          `<w:tc>${paragraph(cell.children, { bold: cell.tag === 'th' })}</w:tc>`,
        ).join('')}</w:tr>`).join('');
        if (content) output.push(`<w:tbl><w:tblPr><w:tblW w:type="auto" w:w="0"/><w:tblBorders>${borders}</w:tblBorders></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${content}</w:tbl>`);
      } else if (/^h[1-6]$/.test(node.tag)) {
        output.push(paragraph(node.children, { size: Math.max(24, 40 - Number(node.tag[1]) * 3), bold: true }));
      } else if (node.tag === 'blockquote') output.push(blocks(node.children));
      else if (node.tag === 'hr') output.push('<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="4" w:color="ABB5BF"/></w:pBdr></w:pPr></w:p>');
      else output.push(paragraph(node.children, { mono: node.tag === 'pre' }));
    }
    flush();
    return output.join('');
  }
  const content = blocks(root.children) || '<w:p/>';
  const files = [
    { name: '[Content_Types].xml', data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
    { name: '_rels/.rels', data: `<Relationships xmlns="${ns}"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="word/document.xml"/></Relationships>` },
    { name: 'word/document.xml', data: `<w:document xmlns:w="${word}" xmlns:r="${rel}"><w:body>${content}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1020" w:right="1020" w:bottom="1020" w:left="1020" w:header="480" w:footer="480" w:gutter="0"/></w:sectPr></w:body></w:document>` },
  ];
  if (links.length) files.push({ name: 'word/_rels/document.xml.rels', data: `<Relationships xmlns="${ns}">${links.map((link, index) =>
    `<Relationship Id="rId${index + 1}" Type="${rel}/hyperlink" Target="${xml(link)}" TargetMode="External"/>`,
  ).join('')}</Relationships>` });
  return writeZip(files);
}
