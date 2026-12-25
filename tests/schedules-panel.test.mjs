import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { renderToStaticMarkup } from 'react-dom/server';
import { commandList } from '../apps/desktop/components/commands.js';

test('U-196、U-197 · 定时任务网格保留配置、运行和重试，弹窗单层滚动创建工作日任务', async () => {
  let opened;
  commandList([],{openModal:value=>{opened=value;}}).find(c=>c.id==='settings:定时任务').run();
  assert.equal(opened.initialSection,'定时任务');
  const {outputFiles} = await build({entryPoints:['apps/desktop/SchedulesPanel.jsx'],jsx:'automatic',bundle:true,write:false,
    platform:'node',format:'cjs',packages:'external'});
  const module = {exports:{}}, load = createRequire(import.meta.url);
  const data = {employees:[{id:'steward',name:'默认管家',status:'active'}],projects:[]};
  const task = {id:'day',title:'日报',employeeId:'steward',enabled:true,cronExpr:'0 9 * * 1-5',lastStatus:'idle',nextRunAt:Date.now()};
  const calls = [], state = [[task]];
  let cursor = 0, mounted = false;
  const react = load('react');
  const hooks = {...react,useEffect:()=>{},useState(value){
    const slot = cursor++;
    if (!(slot in state)) state[slot]=value;
    return [state[slot],next=>{state[slot]=next;}];
  }};
  const window = {crewlink:{invoke:async (channel,payload)=>{
    calls.push({channel,payload});
    if (channel==='schedules:list') return [task];
  }}};
  runInNewContext(outputFiles[0].text,{module,exports:module.exports,window,console,
    require:key=>key==='react' ? new Proxy(react,{get:(target,k)=>mounted ? hooks[k] : target[k]}) : load(key)});
  const render = fn => { mounted=true;cursor=0;try{return fn();}finally{mounted=false;} };
  let headerAction;
  const panel = () => render(()=>module.exports.default({data, pageActions: action => { headerAction = action; return null; }}));
  const find = (node,predicate) => {
    if (!node || typeof node!=='object') return;
    if (node.props && predicate(node)) return node;
    for(const child of Array.isArray(node)?node:[node.props?.children]){
      const match=find(child,predicate);
      if(match)return match;
    }
  };
  const tree=panel();
  const deck = find(tree,n=>n.props.className==='settings-card-grid');
  const markup = renderToStaticMarkup(deck);
  assert.match(markup,/每个工作日 09:00.*默认管家/);
  assert.doesNotMatch(markup, /class="primary-button"/);
  assert.match(markup,/class="secondary-button"[^>]*>立即运行.*记录.*aria-haspopup="menu"/);
  assert.doesNotMatch(markup,/>编辑<|>删除</);
  const menu = find(deck,n=>n.props.label==='日报的更多操作');
  assert.deepEqual(Array.from(menu.props.children.filter(Boolean),b=>b.props.children),['编辑','删除']);
  find(deck,n=>n.props.children==='记录').props.onClick();
  const history = find(panel(),n=>n.props.title==='运行记录 · 日报');
  assert.equal(history.props.children.props.task.id,task.id);
  history.props.onClose();
  assert.equal(find(panel(),n=>n.props.title==='运行记录 · 日报'),undefined);
  await find(tree,n=>n.props.role==='switch').props.onChange();
  assert.equal(calls[0].channel,'schedules:update');
  assert.equal(calls[0].payload.patch.enabled,false);
  task.lastStatus='partial_failed';
  task.retryChainRootId='root';
  const retry=find(panel(),n=>n.props.children==='仅重跑失败成员');
  await retry.props.onClick();
  const attempt=calls.find(c=>c.channel==='schedules:retryFailed');
  assert.equal(attempt.payload.id,task.id);
  assert.equal(attempt.payload.chainRootId,'root');
  task.lastStatus='waiting_approval';
  assert.equal(find(panel(),n=>n.props.children==='立即运行').props.disabled,true);
  assert.equal(find(panel(),n=>n.props.children==='仅重跑失败成员'),undefined);
  let target;
  const run={timestamp:Date.now(),durationMs:1000,status:'partial_failed',roomId:'room',members:[
    {employeeName:'Alex',role:'lead',triggerMessageId:'root',status:'succeeded'},
    {employeeName:'小齐',role:'member',messageId:'file-reply',status:'succeeded',files:['deliverables/进度.md']},
    {employeeName:'小何',role:'member',status:'failed'}
  ]};
  const record=module.exports.RunRecord({run,onOpenSource:value=>{target=value;}});
  assert.match(renderToStaticMarkup(record),/部分失败.*Alex.*小齐.*进度.md.*小何.*失败/);
  find(record,n=>n.props.children==='查看会话').props.onClick();
  assert.equal(target.roomId,'room');
  assert.equal(target.messageId,'root');
  find(record,n=>n.props.children==='deliverables/进度.md').props.onClick();
  assert.equal(target.messageId,'file-reply');
  assert.equal(find(tree,n=>n.props.children==='+ 新建定时任务'), undefined);
  assert.equal(headerAction.props.children, '+ 新建定时任务');
  assert.match(headerAction.props.className, /primary-button/);
  headerAction.props.onClick();
  const editor=find(panel(),n=>n.type===module.exports.ScheduleEditor);
  const html=renderToStaticMarkup(editor);
  assert.match(html,/新建定时任务/);
  assert.match(html,/role="combobox"/);
  assert.match(html,/name="employeeId"[^>]*value="steward"/);
  assert.doesNotMatch(html,/<select|soft-card/);
  assert.match(html,/<div class="modal-body"><fieldset class="modal-fieldset">.*<textarea[^>]*name="prompt".*type="time".*name="timezone".*<\/fieldset><\/div><div class="form-footer/s);
  assert.equal((html.match(/class="modal-body"/g) ?? []).length, 1);
  find(tree,n=>n.props.children==='删除').props.onClick();
  const deletion=find(panel(),n=>n.props.danger);
  assert.match(renderToStaticMarkup(deletion),/data-initial-focus="true".*取消.*danger-button/s);
  state.length=0;
  const draw=()=>render(()=>editor.type(editor.props));
  const field=name=>find(draw(),n=>n.props.name===name).props;
  const frequency=()=>find(draw(),n=>n.props.options?.some(o=>o.value==='monthly')).props;
  const preset=next=>next==='custom' ? find(draw(),n=>n.props.role==='switch').props.onChange({target:{checked:true}}) : frequency().onChange(next);
  assert.deepEqual(Array.from(frequency().options,x=>x.label),['每天','每个工作日','每周','每月']);
  assert.doesNotMatch(html.split('<details')[0],/Cron|时区|错过运行时/);
  assert.match(html,/<details class="settings-disclosure"><summary>高级定时规则.*Cron.*时区.*错过运行时/s);
  preset('monthly');
  field('monthday').onChange('23');
  preset('custom');
  assert.equal(field('cronExpr').value,'0 9 23 * *');
  preset('daily');
  field('time').onChange({target:{value:'17:43'}});
  preset('weekly');
  field('weekday').onChange('5');
  preset('custom');
  assert.equal(field('cronExpr').value,'43 17 * * 5');
  field('cronExpr').onChange({target:{value:'15 16 * * 1-4'}});
  preset('weekdays');
  assert.equal(field('time').value,'17:43');
  preset('weekly');
  assert.equal(field('weekday').value,'5');
  preset('custom');
  assert.equal(field('cronExpr').value,'15 16 * * 1-4');
  field('cronExpr').onChange({target:{value:'68 25 * * 1'}});
  await assert.rejects(draw().props.children.props.submit(new FormData()),/schedule\/invalid/);
  assert.equal(calls.some(c=>c.channel==='schedules:create'),false);
  state.length=0;
  state[0]='weekdays';
  const modal=render(()=>editor.type(editor.props));
  const form=new FormData();
  for(const [key,value] of Object.entries({title:'周内日报',employeeId:'steward',time:'09:00',prompt:'总结',timezone:'Asia/Shanghai',missedPolicy:'skip'})) form.set(key,value);
  await modal.props.children.props.submit(form);
  const create=calls.find(c=>c.channel==='schedules:create');
  assert.equal(create.payload.cronExpr,'0 9 * * 1-5');
  assert.equal(create.payload.roomId,'private:local-owner:owner:steward');
  for (const [name,cron] of [['项目简报','0 9 * * *'],['待办汇总','0 17 * * 5'],['风险排查','0 9 * * 1']]) {
    state.length=0;
    state[0]=[];
    const empty=panel();
    const cards=find(empty,n=>n.props.className==='settings-card-grid');
    assert.equal(cards.props.children.length,3);
    await find(cards,n=>n.props['aria-label']==='启用'+name).props.onClick();
    const payload=calls.findLast(c=>c.channel==='schedules:create').payload;
    assert.equal(payload.title,name);
    assert.equal(payload.cronExpr,cron);
    assert.equal(payload.enabled,true);
    assert.equal(payload.roomId,'private:local-owner:owner:steward');
  }
});
