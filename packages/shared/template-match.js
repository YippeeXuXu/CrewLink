export function isTemplateMatchingEmployee(employee, template) {
  if (!employee || !template || employee.templateDetached) return false;
  if (employee.templateKey) return employee.templateKey === template.key;
  if (template.source === 'imported') return false;
  if (employee.id === 'steward') return template.key === 'assistant' || employee.role === template.role || employee.role === template.name;
  return Boolean(employee.role && (employee.role === template.role || employee.role === template.name));
}

// Browsing a template never changes which employees inherit its defaults.
export function templateCategory(template) {
  return template.category?.trim() || (template.source === 'imported' ? '本地导入' : '其他');
}

export function templateCategoryCounts(templates) {
  const counts = new Map();
  for (const template of templates) {
    const category = templateCategory(template);
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  return counts;
}

// Match recurring deliverables against the role, without indexing common team instructions.
export function taskKeywords(person) {
  const duties = (person.prompt ?? person.instructions ?? person.persona)?.match(/【职责(?:与专业判断)?】([^【]*)/)?.[1] ?? person.approach ?? person.persona;
  const text = [person.key,person.name,person.role,templateCategory(person),person.summary,person.starterPrompt,duties]
    .map(field=>field?.replace(/\s+/g,'')).join(' ');
  const topics = [person.name,person.role,person.summary].join(' ').match(/招聘|销售|运营|财务|项目|客服|采购|市场|人事/g) ?? [];
  return [text,...topics.flatMap(topic=>['周报','月报','日报'].map(kind=>topic+kind))].join(' ');
}

export function filterTemplates(templates, { category = '', query = '' } = {}) {
  const words = query.normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean);
  return templates.filter(template => {
    const group = templateCategory(template);
    if (category && category !== group) return false;
    if (!words.length) return true;
    const text = taskKeywords(template).normalize('NFKC').toLowerCase();
    return words.every(word => text.includes(word));
  });
}
