import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

async function fixture(localStorage, clock = Date) {
  const stubs = {
    react: `let states=[], i=0; export const begin=()=>i=0; export const useState=initial=>{const n=i++; if(!(n in states)) states[n]=typeof initial==='function'?initial():initial; return [states[n],v=>states[n]=typeof v==='function'?v(states[n]):v];}; export const useCallback=fn=>fn; export const useMemo=fn=>fn(); export const useRef=current=>({current}); export const useEffect=()=>{};`,
    'react/jsx-runtime': `export const Fragment='fragment'; export const jsx=(type,props)=>({type,props}); export const jsxs=jsx;`,
    './ui.jsx': `export const Avatar='avatar',Icon='icon';`,
    './api.js': `export const invoke=async()=>[]; export const subscribe=()=>()=>{};`,
  };
  const result = await build({ stdin: { contents: `import Sidebar, {sidebarRooms,useRoomOrder} from './apps/desktop/SidebarRooms.jsx'; import {begin} from 'react'; export {Sidebar,begin,sidebarRooms,useRoomOrder};`, resolveDir: fileURLToPath(new URL('..', import.meta.url)) }, bundle: true, write: false, format: 'cjs', jsx: 'automatic', plugins: [{ name: 'sidebar-state', setup(builder) {
    builder.onResolve({filter: /.*/}, args => Object.hasOwn(stubs, args.path) ? {path: args.path, namespace:'fixture'} : undefined);
    builder.onLoad({filter: /.*/, namespace:'fixture'}, args => ({contents: stubs[args.path]}));
  }}] });
  const module={exports:{}}; runInNewContext(result.outputFiles[0].text,{module,exports:module.exports,window:{localStorage},Date:clock});
  return module.exports;
}

const nodes=(tree, predicate)=> {
  if (!tree || typeof tree!=='object') return [];
  return [...(predicate(tree)?[tree]:[]), ...[tree.props?.children].flat(Infinity).flatMap(child=>nodes(child,predicate))];
};
const groups=tree=>nodes(tree,n=>n.props?.className==='room-group');
const contents=group=>nodes(group,n=>typeof n.props?.children==='function')[0].props.children();
const roomRows=tree=>nodes(tree,n=>n.props?.className?.startsWith('room-row '));

test('only pinned conversations switch between latest and persistent opening frequency across room kinds', async () => {
  const saved = new Map();
  const storage = {getItem:key=>saved.get(key),setItem:(key,value)=>saved.set(key,value)};
  let time = 100;
  class Clock extends Date { static now() { return ++time; } }
  let ui = await fixture(storage, Clock);
  const data = {
    projects: ['p','old','new'].map(id => ({id,name:id,members:[]})),
    employees: ['a','b','d'].map(id => ({id,name:id})), peerDms:[{id:'c',name:'c'}],
  };
  const preferences = {pinnedRoomKeys:['project:p','employee:a','peer:c']};
  const summaries = new Map([['c',{createdAt:30}],['p',{createdAt:20}],['new',{createdAt:15}],
    ['private:local-owner:owner:b',{createdAt:10}]]);
  function draw() {
    ui.begin();
    const {ordered,mode,changeMode,recordOpen} = ui.useRoomOrder(ui.sidebarRooms(data),summaries);
    return ui.Sidebar({data,preferences,selection:{},rooms:ordered,summaries,
      sortMode:mode,onSortChange:changeMode,openRoom:recordOpen});
  }
  const names = tree => roomRows(tree).map(row => row.props.children[0].props.title);
  const sort = label => nodes(draw(),n=>n.props?.['aria-label']===label)[0].props;
  const regular = () => groups(draw()).map(group=>names(contents(group)));
  const open = name => {
    const tree = draw();
    const rows = [...roomRows(tree), ...groups(tree).flatMap(group=>roomRows(contents(group)))];
    rows.find(row=>row.props.children[0].props.title===name).props.children[0].props.onClick();
  };
  const heading = nodes(draw(),n=>n.props?.className==='pinned-heading')[0];
  assert.equal(nodes(heading,n=>n.type==='h3').length,1);
  assert.equal(nodes(heading,n=>n.props?.['aria-label']==='置顶对话排序').length,1);
  assert.equal(sort('最新消息')['aria-pressed'],true);
  for (const name of ['a','p','a','old','d']) open(name);
  assert.deepEqual(names(draw()),['c','p','a']);
  assert.deepEqual(regular(),[['new','old'],['b','d']]);
  sort('最常打开').onClick();
  assert.deepEqual(names(draw()),['a','p','c']);
  assert.deepEqual(regular(),[['new','old'],['b','d']]);
  ui = await fixture(storage, Clock);
  assert.equal(sort('最常打开')['aria-pressed'],true);
  assert.deepEqual(names(draw()),['a','p','c']);
  open('c');
  summaries.get('p').createdAt = 40;
  assert.deepEqual(names(draw()),['a','c','p']);
  sort('最新消息').onClick();
  assert.deepEqual(names(draw()),['p','c','a']);
  preferences.pinnedRoomKeys = [];
  assert.equal(nodes(draw(),n=>n.props?.['aria-label']==='置顶对话排序').length,0);
  assert.deepEqual(regular(),[['p','new','old'],['c','b','a','d']]);
});

test('pinning moves each kind out of expanded groups, updates counts and hides it after unpinning into a folded group', async () => {
  const {Sidebar,begin}=await fixture();
  const data={projects:[{id:'p',name:'项目',members:[],status:'active'},{id:'gone',name:'已解散',members:[],status:'archived'}],employees:[{id:'e',name:'Clara'}],peerDms:[{id:'r',name:'伙伴'}]};
  const pendingConfirmations = new Map([['p', [{key:'p1'}]], ['private:local-owner:owner:e', [{key:'e1'}]]]);
  const opened = [];
  let preferences={pinnedRoomKeys:[]};
  const render=()=>{begin();return Sidebar({data,preferences,pendingConfirmations,openRoom:(room, locate)=>opened.push([JSON.stringify(room), locate]),selection:{employeeId:'e'},active:true,savePreferences:async patch=>preferences={...preferences,...patch}});};
  const counts=tree=>groups(tree).map(group=>nodes(group,n=>n.type==='small')[0].props.children);
  const firstHeading = () => nodes(groups(render())[0], n => n.props?.className === 'room-group-heading')[0];
  assert.equal(firstHeading().props['aria-label'], '群聊，1 条未读');
  for (const group of groups(render())) { const heading = nodes(group,n=>n.props?.className==='room-group-heading')[0]; if (!heading.props['aria-expanded']) heading.props.onClick(); }
  assert.deepEqual(counts(render()),[1,2]);
  for (const key of ['project:p','employee:e','peer:r']) {
    const rows=groups(render()).flatMap(group=>roomRows(contents(group)));
    const row=rows.find(row=>row.props.children[1].props['aria-pressed']===false && row.props.children[0].props.title===({ 'project:p':'项目','employee:e':'Clara','peer:r':'伙伴' })[key]);
    await row.props.children[1].props.onClick();
  }
  assert.deepEqual(counts(render()),[0,0]);
  assert.equal(groups(render()).flatMap(group=>roomRows(contents(group))).length,0);
  assert.equal(roomRows(render()).length,3);
  const search = value => nodes(render(), n=>n.props?.['aria-label']==='搜索对话')[0].props.onChange({target:{value}});
  search('Clara');
  assert.equal(roomRows(render()).length,1);
  search('');
  const projectButton = () => roomRows(render()).find(row => row.props.children[0].props.title === '项目').props.children[0];
  assert.equal(projectButton().props['aria-label'], '项目，1 条未读');
  projectButton().props.onClick();
  assert.deepEqual(opened, [[JSON.stringify({ projectId: 'p' }), true]]);
  pendingConfirmations.delete('p');
  assert.equal(projectButton().props['aria-label'], undefined);
  for (const group of groups(render())) nodes(group,n=>n.props?.className==='room-group-heading')[0].props.onClick();
  await roomRows(render()).find(row=>row.props.children[0].props.title==='Clara').props.children[1].props.onClick();
  assert.deepEqual(counts(render()),[0,1]);
  assert.equal(roomRows(render()).length,2);
  assert.ok(groups(render()).every(group=>nodes(group,n=>n.props?.className==='room-group-heading')[0].props['aria-expanded']===false));
  pendingConfirmations.set('p', [{ kind: 'choice', key: 'exact-card', question: '选择预算版本' }]);
  assert.equal(nodes(render(), n => n.props?.className === 'room-inbox-heading').length, 0);
  assert.equal(projectButton().props['aria-label'], '项目，1 条未读');
});

test('U-174 · only active employees replace the room time, across pinned, group and direct rows',async()=>{
  const {Sidebar,begin}=await fixture();
  const data={projects:['p','g'].map(id=>({id,name:id,members:[]})),employees:[{id:'w',name:'审查员'}],peerDms:[]};
  const dm='private:local-owner:owner:w',summaries=new Map(['p','g',dm].map(id=>[id,{text:'已发来意见',createdAt:Date.now()}]));
  const work=[{roomId:'p',phase:'compacting'},{roomId:'g',phase:'reading_files'},{roomId:dm,phase:'thinking'}];
  function render(){
    begin();
    const tree=Sidebar({data,preferences:{pinnedRoomKeys:['project:p']},selection:{},work,summaries,
      unread:new Map([[dm,[{}]]])});
    return [...roomRows(tree),...groups(tree).flatMap(group=>roomRows(contents(group)))];
  }
  const meta=()=>render().map(row=>nodes(row,n=>n.props?.className==='room-meta')[0].props.children[0]);
  assert.deepEqual(meta().map(n=>n.props.children),['整理中','工作中','思考中']);
  assert.ok(meta().every(n=>n.props.className==='room-running'));
  assert.equal(nodes(render()[2],n=>n.props?.className==='ui-count ui-count--accent')[0].props.children,1);
  const latest=new Date(); latest.setHours(11,39,0,0);
  summaries.set(dm,{text:'新的回复',createdAt:latest.getTime()});
  work.splice(0,3,{roomId:'p',phase:'queued'},{roomId:'g',phase:'awaiting_confirmation'},{roomId:dm,phase:'idle'});
  assert.ok(meta().every(n=>n.type==='time'));
  assert.equal(meta().at(-1).props.children,'11:39');
  work.length=0;
  assert.ok(meta().every(n=>n.type==='time'));
});
