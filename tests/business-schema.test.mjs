import test from 'node:test';
import assert from 'node:assert/strict';
import { BUSINESS_REQUESTS, BUSINESS_TOOLS, matchesBusinessSchema, validateConfig } from '../packages/runtime/business-schema.mjs';
import { businessTemplate, businessEntryFields, businessFields, taskSiteValues } from '../packages/shared/business-board.js';

test('standalone business schema accepts task layouts and both task draft templates', () => {
  const draft = BUSINESS_TOOLS.find(tool => tool.name === 'business_draft').parameters;
  for (const template of ['monthly_plan', 'project_tasks']) {
    const config = businessTemplate(template);
    validateConfig(config);
    assert.ok(matchesBusinessSchema({ version: 0, config }, BUSINESS_REQUESTS.publish));
    assert.ok(matchesBusinessSchema({ template, patch: { mode: 'tasks' } }, draft));
  }
  assert.equal(matchesBusinessSchema({ template: 'unknown' }, draft), false);
});

test('任务模板默认只看状态，旧配置可发布，进度开关只接受布尔值', () => {
  const draft = BUSINESS_TOOLS.find(tool => tool.name === 'business_draft').parameters;
  for (const template of ['monthly_plan', 'project_tasks']) {
    const { showProgress, ...legacy } = businessTemplate(template);
    assert.equal(showProgress, false);
    validateConfig(legacy);
    for (const value of [true, false, 'false', 0, null]) {
      const valid = typeof value === 'boolean';
      assert.equal(matchesBusinessSchema({ id: 'draft', patch: { showProgress: value } }, draft), valid);
      assert.equal(matchesBusinessSchema({ version: 0, config: { ...legacy, showProgress: value } }, BUSINESS_REQUESTS.publish), valid);
    }
  }
});


test('历史任务的附加字段与团队站点分类不会互相覆盖，旧布局可同时显示分类和进度', () => {
  const config = businessTemplate('project_tasks');
  config.labels.group = '项目阶段';
  config.labels.reporter = '填报人';
  config.extras = [{ key: 'xcategory', label: '分类' }];
  validateConfig(config);
  const fields = businessFields(config, 'base');
  assert.equal(new Set(fields.map(field => field.label)).size, fields.length);
  assert.deepEqual(taskSiteValues({ xcategory: '原始分类', xcategory1: '新分类' }, config),
    { xcategory: '原始分类', category: '新分类' });
  config.showProgress = true;
  config.extras.push(...Array.from({ length: 11 }, (_, i) => ({ key: 'x' + i, label: '附加' + i })));
  validateConfig(config);
  const keys = businessEntryFields(config).map(field => field.key);
  assert.equal(keys.length, 21);
  assert.ok(keys.includes('progress') && keys.includes('category') && config.extras.every(field => keys.includes(field.key)));
  assert.equal(config.labels.group, '项目阶段');
});

test('business layout and record boundaries agree for IPC and model arguments', () => {
  const config = businessTemplate('purchase');
  config.name = '表'.repeat(200);
  config.unit = '量'.repeat(100);
  config.extras = Array.from({length:50},(_,i)=>({key:'x'+i,label:String(i).padEnd(100,'项')}));
  config.pages = Array.from({length:50},(_,i)=>({name:String(i).padEnd(100,'页'),blocks:Array(50).fill('table')}));
  validateConfig(config);
  const draft = BUSINESS_TOOLS.find(tool=>tool.name==='business_draft').parameters;
  assert.ok(matchesBusinessSchema({template:'purchase',patch:config},draft));
  for (const override of [{name:config.name+'表'},{unit:config.unit+'量'},{pages:[...config.pages,config.pages[0]]},
    {pages:[{name:'页',blocks:Array(51).fill('table')}]},{extras:[...config.extras,{key:'x50',label:'附加'}]}]) {
    assert.throws(()=>validateConfig({...config,...override}),{code:'business/invalid-config'});
  }
  const values = Object.fromEntries(Array.from({length:100},(_,i)=>['x'+i,'值'.repeat(4000)]));
  const accepts = values=>matchesBusinessSchema({id:'app',version:1,kind:'base',values},BUSINESS_REQUESTS.submit);
  assert.ok(accepts(values));
  assert.ok(!accepts({...values,x100:'多一项'}));
  assert.ok(!accepts({...values,x0:values.x0+'多'}));
});
