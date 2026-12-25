import { useRef } from 'react';
import { filterTemplates, templateCategoryCounts } from '../../../packages/shared/template-match.js';
import { Icon } from '../ui.jsx';

export default function TemplateBrowser({ templates = [], filter, onFilter, listClass, children }) {
  const list = useRef(null);
  const search = useRef(null);
  const visible = filterTemplates(templates, filter);
  const counts = templateCategoryCounts(templates);
  function change(next) {
    onFilter(next);
    if (list.current) list.current.scrollTop = 0;
  }
  if (!templates.length) return <p className="panel-empty">岗位模板在桌面端可用。</p>;
  return <>
    <div className="template-filters" role="group" aria-label="岗位模板筛选">
      <label className="search-field">
        <Icon name="search" size={16} />
        <input ref={search} type="search" aria-label="搜索岗位模板" placeholder="搜索岗位、职责、分类或简介"
          value={filter.query ?? ''} onChange={event => change({ ...filter, query: event.target.value })} />
        <span role="status">{filter.query?.trim() && `${visible.length} 项`}</span>
      </label>
      <div className="catalog-filters">
        {[['', templates.length], ...counts].map(([category, count]) =>
          <button key={category} type="button" aria-pressed={(filter.category ?? '') === category}
            onClick={() => change({ ...filter, category })}>{category || '全部'} <small>({count})</small></button>)}
      </div>
    </div>
    {visible.length ? <div className={listClass} ref={list}>{visible.map(children)}</div>
      : <div className="ui-empty template-empty">没有匹配的岗位模板
        <button type="button" className="text-button" onClick={() => { change({}); search.current?.focus(); }}>清空筛选</button>
      </div>}
  </>;
}
