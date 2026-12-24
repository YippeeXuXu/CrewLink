import { MAX_PPTX_ENTRIES } from '../core/contracts/doc-parser.mjs';
import { writeZip } from '../office/zip.js';
import { Package } from '../office/package.js';
import { pptxEdit, slideXml } from '../office/pptx.js';

const slideNS = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const graphicNS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const relNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const contentNS = 'http://schemas.openxmlformats.org/package/2006/content-types';
const packageNS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const namespaces = `xmlns:p="${slideNS}" xmlns:a="${graphicNS}" xmlns:r="${relNS}"`;
const width = 12192000, height = 6858000;
const group = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';
const colorMap = '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>';
const colorOverride = '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>';
const emptyCanvas = `<p:cSld><p:spTree>${group}</p:spTree></p:cSld>`;
const links = items => `<Relationships xmlns="${packageNS}">${items.map(([type, target], index) =>
  `<Relationship Id="rId${index + 1}" Type="${relNS}/${type}" Target="${target}"/>`,
).join('')}</Relationships>`;

function theme() {
  const colors = { dk1:'18222C', lt1:'FFFFFF', dk2:'2F4457', lt2:'F0F3F6', accent1:'355A99', accent2:'27796B', accent3:'8C531F', accent4:'705B99', accent5:'6B4055', accent6:'477485', hlink:'244C90', folHlink:'6B4055' };
  const palette = Object.entries(colors).map(([name, hex]) => `<a:${name}><a:srgbClr val="${hex}"/></a:${name}>`).join('');
  const solid = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const font = '<a:latin typeface="Aptos"/><a:ea typeface=""/><a:cs typeface=""/>';
  return `<a:theme xmlns:a="${graphicNS}" name="CrewLink"><a:themeElements><a:clrScheme name="CrewLink">${palette}</a:clrScheme><a:fontScheme name="CrewLink"><a:majorFont>${font}</a:majorFont><a:minorFont>${font}</a:minorFont></a:fontScheme><a:fmtScheme name="CrewLink"><a:fillStyleLst>${solid.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${[6350,12700,19050].map(size => `<a:ln w="${size}">${solid}</a:ln>`).join('')}</a:lnStyleLst><a:effectStyleLst>${'<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${solid.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
}

export function createDeliverySlides(slides) {
  // Each slide adds XML and a relationship. Notes add a second pair.
  const parts = slides.reduce((count, slide) => count + (slide.note ? 4 : 2), 0);
  const members = [], overrides = [];
  function add(name, data, content) {
    members.push({ name, data });
    if (content) overrides.push(`<Override PartName="/${name}" ContentType="application/vnd.openxmlformats-officedocument.${content}+xml"/>`);
  }
  add('_rels/.rels', links([['officeDocument', 'ppt/presentation.xml']]));
  add('ppt/presentation.xml', `<p:presentation ${namespaces}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${i + 256}" r:id="rId${i + 2}"/>`).join('')}</p:sldIdLst><p:sldSz cx="${width}" cy="${height}" type="screen16x9"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`, 'presentationml.presentation.main');
  add('ppt/_rels/presentation.xml.rels', links([['slideMaster', 'slideMasters/slideMaster1.xml'], ...slides.map((_, i) => ['slide', `slides/slide${i + 1}.xml`])]));
  add('ppt/slideMasters/slideMaster1.xml', `<p:sldMaster ${namespaces}>${emptyCanvas}${colorMap}<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`, 'presentationml.slideMaster');
  add('ppt/slideMasters/_rels/slideMaster1.xml.rels', links([['slideLayout', '../slideLayouts/slideLayout1.xml'], ['theme', '../theme/theme1.xml']]));
  add('ppt/slideLayouts/slideLayout1.xml', `<p:sldLayout ${namespaces} type="blank" preserve="1">${emptyCanvas}${colorOverride}</p:sldLayout>`, 'presentationml.slideLayout');
  add('ppt/slideLayouts/_rels/slideLayout1.xml.rels', links([['slideMaster', '../slideMasters/slideMaster1.xml']]));
  add('ppt/theme/theme1.xml', theme(), 'theme');
  if (members.length + 1 + parts + (slides.some(slide=>slide.note) ? 2 : 0) > MAX_PPTX_ENTRIES)
    throw new Error('doc/output-limit');
  for (const [i, { title, bullets }] of slides.entries()) {
    add(`ppt/slides/slide${i + 1}.xml`, slideXml({ title, bullets }), 'presentationml.slide');
    add(`ppt/slides/_rels/slide${i + 1}.xml.rels`, links([['slideLayout', '../slideLayouts/slideLayout1.xml']]));
  }
  add('[Content_Types].xml', `<Types xmlns="${contentNS}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>${overrides.join('')}</Types>`);
  const source = writeZip(members);
  const slideEdits = slides.flatMap(({ note }, i) => note ? [{ slideNumber: i + 1, note }] : []);
  return slideEdits.length ? pptxEdit(Package.open(source, { maxEntries:MAX_PPTX_ENTRIES }), { slideEdits }) : source;
}

export function editDeliverySlides(source, replacements) {
  return pptxEdit(Package.open(source), { replacements });
}
