/**
 * Offline extension contract check against the exact built modules. Does not
 * open SillyTavern, contact a model or read a user's map, settings or chat.
 */
import { JSDOM } from 'jsdom';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import * as sdk from '../dist/world-map-sdk.mjs';

const dom = new JSDOM('<div id="extensions_settings2"></div>', { url:'http://localhost/' });
globalThis.window=dom.window;
globalThis.document=dom.window.document;
const events=new Map(), prompts=[];
let command;
const ctx={
  chatId:'a',extensionSettings:{},
  eventSource:{on:(k,cb)=>events.set(k,cb)},event_types:{CHAT_CHANGED:'change',APP_READY:'ready'},
  setExtensionPrompt:(key,text)=>prompts.push({chat:ctx.chatId,key,text}),
  SlashCommand:{fromProps:p=>p},SlashCommandParser:{addCommandObject:c=>{command=c;}},
  saveSettingsDebounced(){},
};
globalThis.SillyTavern={getContext:()=>ctx};
await import('../sillytavern-extension/index.js');
events.get('ready')();
assert.equal(command.name,'worldmap');
const panel=document.querySelector('#extensions_settings2');
const input=panel.querySelector('input[type="file"]');
const [blind,auto]=panel.querySelectorAll('input[type="checkbox"]');
assert.equal(blind.checked,true);
assert.equal(auto.checked,false);
const upload=file=>{
  Object.defineProperty(input,'files',{value:[file],configurable:true});
  input.dispatchEvent(new window.Event('change'));
};
const loadMap=async value=>{
  const count=prompts.length;
  upload(new File([JSON.stringify(value)],'sample.worldmap.json',{type:'application/json'}));
  for(let i=0;i<400 && prompts.length===count;i++) await wait(12);
  assert.ok(prompts.length>count,panel.textContent.slice(-100));
};
const sample=sdk.generateDocument('extension-test',{cellCount:450,realmCount:3,settlementDensity:0.65});
sample.layers.settlements.forEach((p,i)=>{p.name='ONLY-A-'+i;});
await loadMap(sample);
assert.equal(prompts.at(-1).text,'');
auto.click();
await wait(25);
assert.match(prompts.at(-1).text,/ONLY-A-/);
await command.callback({},'tick 9');
const scene=sdk.buildRenderScene(sample);
const baseMap=sdk.mapDocumentToBaseMap(sample,scene,{worldKey:'main'});
const snapshot=sdk.mapDocumentToSnapshotAtTick(sample,scene,{worldKey:'main'});
await loadMap(baseMap);
await loadMap({baseMap,snapshot});
assert.match(prompts.at(-1).text,/ONLY-A-/);
const city=sdk.generateSettlementStreetMap({seed:'prompt-city',title:'ONLY-A-city',settlementKind:'city',
  cityBlueprint:sdk.normalizeCityBlueprintSpec({title:'ONLY-A-city',urbanPattern:true,morphology:'organic_medieval'})});
await loadMap(city);
assert.match(prompts.at(-1).text,/街道图/);
assert.doesNotMatch(prompts.at(-1).text,/无主荒地/);
let finish;
const delayed=new Promise(resolve=>{ finish=resolve; });
upload({size:128,text:()=>delayed,name:'delayed.json'});
auto.click();
auto.click();
ctx.chatId='b';
events.get('change')();
finish(JSON.stringify(sample));
await wait(40);
await command.callback({},'brief');
await wait(20);
assert.ok(prompts.some(p=>p.chat==='b'));
assert.ok(prompts.filter(p=>p.chat==='b').every(p=>p.text===''));
assert.ok(!JSON.stringify(ctx.extensionSettings).includes('ONLY-A-'));
assert.ok(!JSON.stringify(ctx.extensionSettings).includes('currentTick'));
assert.ok(!panel.textContent.includes(sample.meta.title));
assert.equal(document.querySelectorAll('input[type="file"]').length,1);
dom.window.close();
console.log('OK · Studio JSON / bare base map / snapshot / opt-in briefing / delayed import / chat isolation');
