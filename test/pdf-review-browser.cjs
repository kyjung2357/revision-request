/* Real Chromium test of the dedicated RR PDF viewer and disk-backed autosave. */
'use strict';
require('tsx/cjs');
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),Module=require('node:module');
const {spawn}=require('node:child_process'),{createHash}=require('node:crypto'),{PDFDocument,StandardFonts}=require('pdf-lib');
const {PDFName,PDFString}=require('pdf-lib');
const {proposalIdentity}=require('../src/request.ts'),{createPortableReviewPdf,updatePortableReviewPdfDecision}=require('../src/portableReviewPdf.ts');
const {ReviewPdfDocumentStore}=require('../src/reviewPdfDocument.ts');
const originalLoad=Module._load;
const vscode={Uri:{file:fsPath=>({fsPath}),joinPath:(base,...parts)=>({toString:()=>base.toString()+'/'+parts.join('/')})},
 workspace:{get isTrusted(){return !readOnly;},getWorkspaceFolder(){return {uri:{scheme:'file',fsPath:runDir}};}}};
Module._load=function(name,...args){if(name==='vscode')return vscode;return originalLoad.call(this,name,...args);};
const {createReviewPdfViewHtml}=require('../src/reviewPdfView.ts'),{ReviewPdfEditor}=require('../src/reviewPdfEditor.ts');Module._load=originalLoad;
const root=path.resolve(__dirname,'..'),runDir=path.join(root,'.codex-pdf-viewer',new Date().toISOString().replace(/[:.]/g,'-'));
const filename=path.join(runDir,'sample.tex.rr.pdf'),store=new ReviewPdfDocumentStore(),pause=ms=>new Promise(r=>setTimeout(r,ms));
let browser,server,cdp,origin,log='',saveMessages=[],results=[],failSave=false,readOnly=false;
let receive,externalOverwrite,sourceState,openedChange;
const replies=new Map();
let releaseFirstState,workerRequested=false;
const firstStateGate=new Promise(resolve=>{releaseFirstState=resolve;});
class Devtools{
 constructor(socket){this.socket=socket;this.id=0;this.pending=new Map();socket.addEventListener('message',event=>{const m=JSON.parse(String(event.data)),p=this.pending.get(m.id);if(!p)return;this.pending.delete(m.id);clearTimeout(p.timer);m.error?p.reject(Error(JSON.stringify(m.error))):p.resolve(m.result);});}
 static async connect(url){const socket=new WebSocket(url);await new Promise((r,j)=>{socket.addEventListener('open',r,{once:true});socket.addEventListener('error',j,{once:true});});return new Devtools(socket);}
 send(method,params={}){return new Promise((resolve,reject)=>{const id=++this.id,timer=setTimeout(()=>reject(Error('CDP timeout '+method)),20000);this.pending.set(id,{resolve,reject,timer});this.socket.send(JSON.stringify({id,method,params}));});}
 async eval(expression){const r=await this.send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value;}
}
async function fixture(){
 const request={path:'sample.tex',request:[{line:1,before:'old',after:'new',reason:'Use α ≤ β. <img src=x onerror=window.__xss=1>',status:'pending'},{line:2,before:'x',after:'y',status:'pending'},{line:3,before:null,after:'New paragraph.',reason:'Add the conclusion.',status:'pending'}]};
 request.request.push({line:4,before:'Deleted text.',after:null,status:'pending'});
 const manifest={format:'revision-request-pdf',formatVersion:1,exportId:'viewer-test',createdAt:'2026-11-15T12:00:00Z',path:request.path,proposalIdentity:proposalIdentity(request),sourceHash:createHash('sha256').update('source').digest('hex'),request,entries:request.request.map((r,index)=>({id:'entry'+index,index,originalDecision:'pending',reason:r.reason}))};
 // Original numbering has a gap. The explanation, overview and .rr jump
 // must refer to the very same pending change after compact export.
 request.request.splice(1,0,{line:1,before:'old',after:'private',status:'ignored'});
 manifest.proposalIdentity=proposalIdentity(request);
 for(const entry of manifest.entries)if(entry.index>=1)entry.index++;
 const pdf=await PDFDocument.create(),page=pdf.addPage([400,500]),font=await pdf.embedFont(StandardFonts.Helvetica);
 page.drawText('Revision Request PDF autosave',{x:30,y:465,size:16,font});
 for(let i=0;i<3;i++)page.drawText('Original and revised source line '+(i+1),{x:30,y:400-i*35,size:11,font});
 pdf.addPage([400,500]).drawText('Second page stays readable.',{x:30,y:440,size:12,font});
 for(let number=3;number<12;number++){
  const sheet=pdf.addPage([number===8?730:400,500]);
  if(number===8){
   sheet.drawText('The widest page starts here.',{x:18,y:452,size:14,font});
   sheet.drawText('End of page 8',{x:626,y:452,size:12,font});
  }
 }
 pdf.addPage([300,750]).drawText('Last page uses a different paper size.',{x:10,y:710,size:12,font});
 // Force one text baseline onto another change's button row. Other destinations
 // have a mismatched page, an invalid ordinate, or no named destination at all.
 pdf.catalog.set(PDFName.of('Names'),pdf.context.obj({Dests:{Names:[
  PDFString.of('rrreview.entry0'),[page.ref,'XYZ',30,365,null],
  PDFString.of('rrreview.entry1'),[pdf.getPage(1).ref,'XYZ',30,50,null],
  PDFString.of('rrreview.entry2'),[page.ref,'XYZ',30,650,null],
 ]}}));
 return createPortableReviewPdf(await pdf.save(),manifest,manifest.entries.map((e,i)=>({entryId:e.id,page:i===3?8:0,x:30,y:400-i*35})));
}
async function snapshot(){const s=await store.load(filename);return{type:'pdfState',base64:Buffer.from(s.bytes).toString('base64'),...s.review,readOnly};}
async function setupEditor(){
 const extension={toString:()=>origin,fsPath:root},uri={toString:()=>filename,scheme:'file',fsPath:filename};
 const provider=new ReviewPdfEditor(extension,()=>{},{
  load:file=>store.load(file),flush:file=>store.flush(file),
  async saveDecision(file,expectedPdfHash,...args){
   saveMessages.push({expectedPdfHash,time:Date.now()});await pause(140);
   if(failSave)throw Error('Test write failed. <img src=x onerror=window.__xss=2>');
   if(externalOverwrite){await fs.writeFile(filename,externalOverwrite);externalOverwrite=undefined;}
   return store.saveDecision(file,expectedPdfHash,...args);
  },
 },async (uri,location)=>{openedChange={filename:uri.fsPath,...location};});
 const panel={viewColumn:1,webview:{cspSource:origin,asWebviewUri:value=>value,onDidReceiveMessage(listener){receive=listener;return {dispose(){}};},
  async postMessage(value){replies.set(value.sequence??'ready',value);return true;}},onDidDispose(){return {dispose(){}};}};
 await provider.resolveCustomEditor(await provider.openCustomDocument(uri),panel);
}
async function message(m){
 if(m.type==='ready'&&sourceState)return sourceState;
 if(m.type==='ready')await firstStateGate;
 await receive(m);
 const key=m.sequence??m.type,result=replies.get(key);replies.delete(key);
 return result??null;
}
async function startServer(){
 server=http.createServer(async(req,res)=>{try{
  const url=new URL(req.url,origin||'http://127.0.0.1');let body,type='application/octet-stream';
  if(url.pathname==='/message'){
   let input='';for await(const chunk of req){input+=chunk;if(input.length>10000)throw Error('Too much input');}
   body=JSON.stringify(await message(JSON.parse(input)));type='application/json';
  }else if(url.pathname==='/'){
   const html=createReviewPdfViewHtml({cspSource:origin,asWebviewUri:uri=>uri},{toString:()=>origin,fsPath:root});
   const nonce=html.match(/nonce="([^"]+)"/)[1];
   const boot="window.__messages=[];window.__xss=0;window.acquireVsCodeApi=()=>({postMessage:m=>{window.__messages.push(m);fetch('/message',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(m)}).then(r=>r.json()).then(v=>{if(v)window.dispatchEvent(new MessageEvent('message',{data:v}));}).catch(e=>{window.__bridgeError=e.message;});}});";
   // VS Code passes a non-auto scrollbar color down to the PDF scroller.
   const hostStyle='<style>@layer vscode-default{html{scrollbar-color:#777 #222}::-webkit-scrollbar{width:10px;height:10px}}</style>';
   body=html.replace('<head>','<head>'+hostStyle).replace('<script nonce=', '<script nonce="'+nonce+'">'+boot+'</script><script nonce=');type='text/html';
  }else{
   const sub=decodeURIComponent(url.pathname).slice(1);if(sub.split('/').includes('..'))throw Error('Traversal');
   let file=path.join(root,sub);
   if(/^(?:dist|\.codex-build)\/pdfjs\//.test(sub)){
    const tail=sub.replace(/^(?:dist|\.codex-build)\/pdfjs\//,'');
    if(tail==='pdf.worker.mjs'){
     // A VS Code webview routes main-frame fetches through its resource service
     // worker. Nested imports cannot use that route, including fake-worker fallback.
     if(req.headers['sec-fetch-dest']!=='empty')throw Error('Worker module must be fetched by the webview');
     workerRequested=true;
    }
    file=path.join(root,'node_modules/pdfjs-dist',tail==='pdf.mjs'||tail==='pdf.worker.mjs'?'legacy/build/'+tail.replace('.mjs','.min.mjs'):tail);
   }
   body=await fs.readFile(file);type=/\.m?js$/.test(sub)?'text/javascript':sub.endsWith('.css')?'text/css':sub.endsWith('.wasm')?'application/wasm':'application/octet-stream';
  }
  res.writeHead(200,{'Content-Type':type,'Cache-Control':'no-store'});res.end(body);
 }catch(error){res.writeHead(500,{'Content-Type':'application/json'});res.end(JSON.stringify({type:'pdfError',error:error.message}));}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));origin='http://127.0.0.1:'+server.address().port;
}
async function poll(expression,timeout=25000){const end=Date.now()+timeout;while(Date.now()<end){if(await cdp.eval(expression))return;await pause(60);}throw Error('Timed out: '+expression+'\n'+await cdp.eval('document.body.innerText'));}
async function startBrowser(){
 let executable;for(const p of [process.env.RR_BROWSER_EXECUTABLE,path.join(process.env['PROGRAMFILES(X86)']||'C:/Program Files (x86)','Microsoft/Edge/Application/msedge.exe'),path.join(process.env.PROGRAMFILES||'C:/Program Files','Google/Chrome/Application/chrome.exe'),'/usr/bin/chromium'].filter(Boolean)){try{await fs.access(p);executable=p;break;}catch{}}
 if(!executable)throw Error('Installed Chromium browser required');
 const profile=path.join(runDir,'profile');await fs.mkdir(profile,{recursive:true});
 browser=spawn(executable,['--headless=new','--disable-gpu','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--user-data-dir='+profile,'--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-component-update','--disable-extensions','--disable-sync','--proxy-server='+origin,'--proxy-bypass-list=localhost;127.0.0.1','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1','about:blank'],{windowsHide:true,stdio:['ignore','pipe','pipe']});
 for(const s of[browser.stdout,browser.stderr])s.on('data',b=>log=(log+b).slice(-18000));
 let port;for(let i=0;i<200&&!port;i++){try{port=Number((await fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0]);}catch{}if(!port)await pause(100);}
 if(!port)throw Error('Browser startup failed');
 const target=(await(await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(t=>t.type==='page');cdp=await Devtools.connect(target.webSocketDebuggerUrl);
 await cdp.send('Page.enable');await cdp.send('Runtime.enable');await cdp.send('Emulation.setDeviceMetricsOverride',{width:1100,height:850,deviceScaleFactor:1,mobile:false});
 await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:`
  const BrowserWorker=window.Worker;
  window.Worker=class extends BrowserWorker {
   constructor(url,options){
    super(url,options);
    if(String(url).startsWith('blob:')&&options?.type==='module'){
     this.addEventListener('message',()=>{window.__rrWorkerStarted=true;},{once:true});
    }
   }
  };
 `});
 await cdp.send('Page.navigate',{url:origin});
 try{
  for(let attempt=0;attempt<200&&!workerRequested;attempt++)await pause(25);
  assert.ok(workerRequested,'PDF.js starts its worker before the validated PDF state arrives');
 }finally{releaseFirstState();}
 await poll('document.querySelectorAll(".pdf-control[data-decision]").length===6');
 assert.equal(await cdp.eval('window.__rrWorkerStarted'),true,'The local module worker ran and returned a message');
 assert.equal(await cdp.eval('document.querySelector(\'[data-page-number="12"] canvas\')!==null'),false);
 results.push('Renderer startup overlaps host validation, and distant pages are not painted on open.');
}
async function click(selector){const r=await cdp.eval('(() => {const n=document.querySelector('+JSON.stringify(selector)+');n.scrollIntoView({block:"nearest"});const r=n.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()');await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...r});await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...r});}
const control=(id,value)=>'.pdf-control[data-entry-id="'+id+'"][data-decision="'+value+'"]';
async function capture(name){const result=await cdp.send('Page.captureScreenshot',{format:'png'});await fs.writeFile(path.join(runDir,name+'.png'),Buffer.from(result.data,'base64'));}
const idle='document.getElementById("save-status").hidden && document.getElementById("save-status").textContent===""';
async function saved(){await poll(idle);return(await store.load(filename)).review.decisions;}
const setScreen=(width,dpr=1)=>cdp.send('Emulation.setDeviceMetricsOverride',{width,height:850,deviceScaleFactor:dpr,mobile:false});
async function readRaster(){
 return cdp.eval('('+(()=>{
  const page=document.querySelector('.pdf-page'),canvas=page.querySelector('canvas'),box=page.getBoundingClientRect();
  const view=canvas.getBoundingClientRect();
  const controls=[...page.querySelectorAll('.pdf-control')].map(node=>{
   const r=node.getBoundingClientRect();
   return {id:node.dataset.entryId,action:node.dataset.decision||'more',x:(r.x-box.x)/box.width,y:(r.y-box.y)/box.height,
    width:r.width/box.width,height:r.height/box.height};
  });
  return {width:canvas.width,height:canvas.height,cssWidth:view.width,cssHeight:view.height,dpr:devicePixelRatio,
   aligned:Math.abs(view.width-box.width)<1&&Math.abs(view.height-box.height)<1,
   count:page.querySelectorAll('canvas').length,zoom:document.getElementById('zoom-value').textContent,controls};
 }).toString()+')()');
}
function checkControlPositions(before,after){
 assert.ok(after.aligned,'The displayed canvas covers the same area as the overlay');
 assert.equal(after.controls.length,9);
 for(const [i,button] of after.controls.entries()){
  const previous=before.controls[i];
  assert.equal(button.id,previous.id);
  assert.equal(button.action,previous.action);
  for(const key of ['x','y','width','height'])assert.ok(Math.abs(button[key]-previous[key])<.001,'Control '+key+' remains aligned with PDF content');
 }
}
async function waitForNewRaster(change){
 await cdp.eval('window.__previousCanvas=document.querySelector(".pdf-page canvas");void 0');
 await change();
 await poll('!window.__previousCanvas.isConnected && !!document.querySelector(".pdf-page canvas")');
 await cdp.eval('delete window.__previousCanvas');
 return readRaster();
}
async function checkRasterDensity(){
 // Use a manual zoom level so moving between monitors cannot also change the fit scale.
 const initial=await waitForNewRaster(()=>click('#zoom-out'));
 assert.equal(initial.dpr,1);
 assert.match(initial.zoom,/^\d+%$/);
 assert.equal(await cdp.eval('document.querySelectorAll("#zoom-fit[aria-pressed=true],#zoom-review[aria-pressed=true]").length'),0);
 let current=initial;
 for(const dpr of [1,1.25,1]){
  if(current.dpr!==dpr)current=await waitForNewRaster(async()=>{
   await setScreen(1100,dpr);
   // CDP changes devicePixelRatio without reliably firing a display-change event.
   // Keep the same CSS dimensions and notify the viewer as a host resize would.
   await cdp.eval('window.dispatchEvent(new Event("resize"))');
  });
  assert.equal(current.dpr,dpr);
  assert.equal(current.count,1);
  assert.equal(current.zoom,initial.zoom);
  for(const dimension of ['Width','Height']){
   const css=current['css'+dimension];
   assert.ok(Math.abs(css-initial['css'+dimension])<1,'Changing monitors preserves CSS page size');
   assert.ok(Math.abs(current[dimension.toLowerCase()]-css*dpr*2)<=2,'Text is sampled at twice the physical resolution on ordinary screens');
  }
  checkControlPositions(initial,current);
 }
 await waitForNewRaster(()=>click('#zoom-fit'));
 results.push('PDF text uses a high-resolution canvas at 1x and 1.25x. A monitor change alone repaints without moving review controls.');
}
const marker=id=>'.change-scrollbar-marker[data-overview-target="'+id+'"]';
async function checkMarker(id,classes){
 await poll('!!document.querySelector('+JSON.stringify(marker(id))+')');
 const actual=await cdp.eval('document.querySelector('+JSON.stringify(marker(id))+').className');
 assert.equal(actual,'change-scrollbar-marker '+classes);
}
async function checkScrollbar(){
 const pages='document.getElementById("pages")';
 const sizing=await cdp.eval('('+(()=>{
  const scroll=document.getElementById('pages');
  return {vertical:scroll.offsetWidth-scroll.clientWidth,horizontal:scroll.offsetHeight-scroll.clientHeight,
   wide:scroll.scrollWidth>scroll.clientWidth,tall:scroll.scrollHeight>scroll.clientHeight};
 }).toString()+')()');
 assert.deepEqual(sizing,{vertical:0,horizontal:12,wide:true,tall:true},'Only the horizontal native scrollbar remains in the VS Code webview');
 assert.ok(await cdp.eval('('+(()=>{
  const up=document.getElementById('scroll-up').getBoundingClientRect(),down=document.getElementById('scroll-down').getBoundingClientRect();
  const track=document.querySelector('.change-scrollbar').getBoundingClientRect();
  const scroll=document.getElementById('pages').getBoundingClientRect();
  return up.top===scroll.top && up.bottom===track.top && down.top===track.bottom && down.bottom===scroll.bottom &&
   up.height>0 && down.height>0 && up.left===track.left && down.left===track.left && track.right===innerWidth-1;
 }).toString()+')()'),'The arrows flank the track on the right without covering markers');
 await click('#scroll-down');
 assert.equal(await cdp.eval(pages+'.scrollTop'),22);
 await poll('!document.getElementById("scroll-up").disabled');
 await click('#scroll-up');
 assert.equal(await cdp.eval(pages+'.scrollTop'),0);
 const point=await cdp.eval('(()=>{const r=document.getElementById("scroll-down").getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()');
 await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
 await poll(pages+'.scrollTop>44',3000);
 await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,x:point.x-60,y:point.y});
 const stopped=await cdp.eval(pages+'.scrollTop');
 await pause(150);
 assert.equal(await cdp.eval(pages+'.scrollTop'),stopped,'Releasing outside the arrow stops repetition');
 await cdp.eval(pages+'.scrollTop='+pages+'.scrollHeight');
 await poll('document.getElementById("scroll-down").disabled && !document.getElementById("scroll-up").disabled');
 await cdp.eval(pages+'.scrollTop=0');
 await poll('document.getElementById("scroll-up").disabled && !document.getElementById("scroll-down").disabled');
 results.push('One vertical review scrollbar with working arrow clicks and held scrolling. Wide pages keep horizontal scrolling.');
}
async function checkOverview(){
 await checkMarker('entry0','removed added');
 await checkMarker('entry2','added');
 await checkMarker('entry3','removed');
 assert.equal(await cdp.eval('!!document.querySelector(\'[data-page-number="9"] canvas\')'),false);
 await click(marker('entry3'));
 const button='document.querySelector('+JSON.stringify(control('entry3','accepted'))+')';
 await poll('!!'+button);
 await poll('Math.abs('+button+'.getBoundingClientRect().top-document.getElementById("pages").getBoundingClientRect().top-40)<3');
 await capture('overview-jump');
 const point=await cdp.eval('(()=>{const r=document.querySelector(".change-scrollbar-thumb").getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()');
 const start=await cdp.eval('document.getElementById("pages").scrollTop');
 await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
 await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',button:'left',buttons:1,x:point.x,y:point.y-80});
 await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,x:point.x,y:point.y-80});
 assert.ok(await cdp.eval('document.getElementById("pages").scrollTop')<start-200,'The scrollbar thumb tracks a pointer drag');
 await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Home',code:'Home'});
 await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Home',code:'Home'});
 await poll('document.getElementById("pages").scrollTop===0 && !!document.querySelector(\'[data-page-number="1"] canvas\')');
 results.push('Pending insertions, deletions and replacements have source-preview markers. Clicking reaches an unpainted page and Home returns.');
}
async function checkPreviewJump(){
 const reveal=(id,exportId='viewer-test')=>({type:'revealReviewChange',entryId:id,exportId});
 const send=(...messages)=>cdp.eval('for(const data of '+JSON.stringify(messages)+')window.dispatchEvent(new MessageEvent("message",{data}))');
 const centered=id=>'(()=>{const b=document.querySelector('+JSON.stringify(control(id,'accepted'))+'),p=document.getElementById("pages");return b&&b.closest(".pdf-page").querySelector(".source-location")&&Math.abs(b.getBoundingClientRect().top+b.offsetHeight/2-p.getBoundingClientRect().top-p.clientHeight/2)<3})()';
 const other=await snapshot();
 other.manifest.exportId='other-review';
 await send(other,{type:'pdfNavigationNotice',exportId:'other-review',notice:'This PDF belongs to an earlier review.'});
 await poll('document.getElementById("save-status").textContent.includes("earlier review") && !!document.querySelector(".pdf-page canvas")');
 await send(await snapshot(),reveal('entry3'),reveal('entry2','other-review'));
 await poll(centered('entry3'));
 await capture('preview-jump');
 await send({type:'pdfNavigationNotice',exportId:'obsolete',notice:'Stale warning'});
 assert.ok(await cdp.eval('!document.getElementById("save-status").textContent.includes("Stale warning")'));
 await send(reveal('entry0','stale'));
 assert.ok(await cdp.eval(centered('entry3')));
 await send(reveal('entry2'));
 await poll('!!document.querySelector(\'[data-page-number="1"] .source-location\')');
 await poll('document.getElementById("pages").scrollTop<350');
 const state=await snapshot();
 const checkRow=async(id,y)=>{
  await poll('(()=>{const m=document.querySelector(".source-location");return !!m&&Math.abs(parseFloat(m.style.top)/100-'+y+')<.00001})()');
  assert.deepEqual(await cdp.eval('[...document.querySelectorAll(".pdf-control")].filter(b=>b.getAnimations().length).map(b=>b.dataset.entryId)'),[id,id,id]);
 };
 const fallback=id=>{const m=state.overview.markers.find(r=>r.entryId===id);return m.top+m.height*.75;};
 await checkRow('entry2',fallback('entry2'));
 await send(reveal('entry0'),reveal('entry1'));
 await checkRow('entry1',fallback('entry1'));
 await send(reveal('entry0'));
 await checkRow('entry0',1-365/500);
 assert.ok(await cdp.eval('document.querySelector(".source-location").getBoundingClientRect().right<=document.querySelector(".pdf-control.accepted").getBoundingClientRect().left+1'));
 await capture('displaced-review-anchor');
 assert.equal(saveMessages.length,0);
 await cdp.eval('document.getElementById("pages").scrollTop=0');
 results.push('Preview jumps before PDF.js is ready, reuses the view, skips stale exports and leaves decisions untouched.');
}
async function checkFitReview(){
 const toolbar=await cdp.eval('('+(()=>{
  const input=document.getElementById('page-number'),style=getComputedStyle(input);
  return {center:style.textAlign,spinner:input.type==='number'&&!['none','textfield'].includes(style.appearance),
   zoom:[...document.getElementById('zoom-value').parentElement.children].map(node=>node.id),
   width:document.getElementById('zoom-fit').textContent.trim(),review:document.getElementById('zoom-review').textContent.trim()};
 }).toString()+')()');
 assert.deepEqual(toolbar,{center:'center',spinner:false,zoom:['zoom-out','zoom-value','zoom-in'],width:'Fit width',review:'Fit review'});
 const pageWidth=number=>'document.querySelector(\'[data-page-number="'+number+'"]\').getBoundingClientRect().width';
 const available='(document.getElementById("pages").clientWidth-32)';
 const selected='document.getElementById("zoom-review").getAttribute("aria-pressed")==="true"';
 const fits=async()=>{
  await poll(selected+' && !document.getElementById("zoom-review").hasAttribute("aria-busy") && Math.abs('+pageWidth(8)+'-'+available+')<2');
  assert.equal(await cdp.eval('document.getElementById("zoom-fit").getAttribute("aria-pressed")'),'false');
  assert.equal(await cdp.eval('document.getElementById("zoom-value").textContent'),Math.round(await cdp.eval(available) / 730 * 100)+'%');
  assert.ok(await cdp.eval('document.getElementById("pages").scrollWidth<=document.getElementById("pages").clientWidth+1'));
  assert.ok(await cdp.eval(pageWidth(1)+'<'+pageWidth(8)+'*.8'),'The first review page stays narrower than the widest page');
 };
 const jump=async number=>{
  await cdp.eval('document.getElementById("page-number").value="'+number+'";document.getElementById("page-number").dispatchEvent(new Event("change"))');
  await poll('document.getElementById("page-number").value==="'+number+'" && !!document.querySelector(\'[data-page-number="'+number+'"] canvas\')');
 };
 await click('#zoom-review');
 await fits();
 await jump(8);
 await fits();
 await setScreen(840);
 await fits();
 await poll('('+(()=>{
  const track=document.querySelector('.change-scrollbar'),mark=document.querySelector('[data-overview-target="entry3"]');
  const scroll=document.getElementById('pages'),button=document.querySelector('[data-entry-id="entry3"].accepted');
  if(!button)return false;
  const y=button.getBoundingClientRect().top-scroll.getBoundingClientRect().top+scroll.scrollTop;
  return Math.abs(mark.offsetTop-track.clientHeight*y/scroll.scrollHeight)<2;
 }).toString()+')()');
 await poll('Math.abs(document.querySelector(\'[data-page-number="8"] canvas\').width-2*'+available+')<=2');
 await capture('fit-review');
 // A narrow split pane may require less than the ordinary 25% zoom floor.
 await setScreen(210);
 await fits();
 const small=await cdp.eval(pageWidth(8));
 assert.ok(small/730<.25);
 assert.equal(await cdp.eval('document.getElementById("zoom-out").disabled'),true);
 await cdp.eval('document.getElementById("pages").dispatchEvent(new WheelEvent("wheel",{ctrlKey:true,deltaY:100,bubbles:true,cancelable:true}))');
 await pause(150);
 await fits();
 assert.equal(await cdp.eval(pageWidth(8)),small,'A zoom-out below 25% must never enlarge the review');
 await setScreen(1100);
 await fits();
 await jump(1);
 await waitForNewRaster(()=>click('#zoom-fit'));
 await poll('!('+selected+') && document.getElementById("zoom-fit").getAttribute("aria-pressed")==="true" && Math.abs('+pageWidth(1)+'-'+available+')<2');
 results.push('Fit review includes a distant wider page, survives resizing and returns to Fit width. Page numbers are centered without native spinners.');
}
async function checkWheelZoom(){
 const page='document.querySelector(".pdf-page")';
 const read=()=>cdp.eval('(()=>{const r='+page+'.getBoundingClientRect(),b=document.querySelector(".pdf-control").getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,control:(b.left-r.left)/r.width,label:document.getElementById("zoom-value").textContent,viewport:visualViewport.scale,top:document.getElementById("pages").scrollTop};})()');
 let previous=await read();
 const x=Math.round(previous.x+previous.w/2),y=Math.round(previous.y+200);
 for(const delta of [140,-140]){
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,deltaX:0,deltaY:delta,modifiers:0});
  await poll('document.getElementById("pages").scrollTop'+(delta>0?'>':'<')+previous.top);
  await pause(150);
  const now=await read();
  assert.ok(delta>0?now.top>previous.top:now.top<previous.top,'Plain wheel scrolls the document in its requested direction');
  assert.equal(now.w,previous.w,'Plain wheel does not resize PDF pages');
  assert.equal(now.h,previous.h,'Plain wheel preserves page height');
  assert.equal(now.label,previous.label,'Plain wheel preserves the selected zoom level');
  assert.equal(now.viewport,previous.viewport,'Plain wheel does not zoom the surrounding webview');
  previous=now;
 }
 results.push('Plain wheel scrolls the PDF down and up without changing PDF or webview zoom.');
 const bypass=await cdp.eval('(()=>{const page='+page+',before=page.clientWidth;return [[false,true,false],[false,false,true],[true,true,false],[true,false,true]].map(([ctrlKey,shiftKey,altKey])=>{const event=new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:-100,ctrlKey,shiftKey,altKey,clientX:'+x+',clientY:'+y+'});page.dispatchEvent(event);return {prevented:event.defaultPrevented,width:page.clientWidth===before};});})()');
 assert.deepEqual(bypass,Array.from({length:4},()=>({prevented:false,width:true})),'Shift/Alt wheel combinations keep their existing native handling');
 for(const [delta,modifiers] of [[-100,2],[100,2]]){
  await cdp.send('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,deltaX:0,deltaY:delta,modifiers});
  await poll('Math.abs('+page+'.getBoundingClientRect().width-'+previous.w+')>1');
  const now=await read();
  assert.ok(delta<0?now.w>previous.w:now.w<previous.w);
  assert.ok(Math.abs(now.y+(y-previous.y)*now.h/previous.h-y)<2,'Wheel keeps the same PDF coordinate under the pointer');
  assert.ok(Math.abs(now.control-previous.control)<.003,'Review controls follow the scaled page');
  assert.equal(now.viewport,previous.viewport,'Ctrl+wheel does not zoom the surrounding webview');
  previous=now;
 }
 const beforeBurst=await readRaster();
 const burst=await cdp.eval('(async()=>{const page='+page+',canvas=page.querySelector("canvas"),start=page.clientWidth;for(let i=0;i<24;i++)page.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:-3,deltaMode:1,ctrlKey:true,clientX:'+x+',clientY:'+y+'}));await new Promise(requestAnimationFrame);return {same:canvas===page.querySelector("canvas"),larger:page.clientWidth>start,label:document.getElementById("zoom-value").textContent};})()');
 assert.deepEqual(burst,{same:true,larger:true,label:'400%'});
 await poll(page+'.querySelector("canvas").width*'+page+'.querySelector("canvas").height>11900000');
 const large=await readRaster();
 assert.equal(large.count,1);
 assert.ok(large.width*large.height<=12000000,'400% zoom respects the 12 MP limit per page');
 assert.ok(Math.abs(large.width/large.cssWidth-large.height/large.cssHeight)<.002,'The pixel cap preserves aspect ratio');
 checkControlPositions(beforeBurst,large);
 await cdp.eval('document.getElementById("pages").scrollLeft=220');
 const wide=await read(),offCenterX=260;
 await cdp.send('Input.dispatchMouseEvent',{type:'mouseWheel',x:offCenterX,y,deltaX:0,deltaY:90,modifiers:2});
 await poll(page+'.clientWidth<'+wide.w);
 const narrower=await read();
 assert.ok(Math.abs(narrower.x+(offCenterX-wide.x)*narrower.w/wide.w-offCenterX)<2,'Zoom keeps the horizontal anchor on an overflowing page');
 await cdp.eval('for(let i=0;i<40;i++)'+page+'.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:1,deltaMode:2,ctrlKey:true,clientX:'+x+',clientY:'+y+'}))');
 await poll('document.getElementById("zoom-value").textContent==="25%"');
 await click('#zoom-fit');await poll('document.getElementById("zoom-fit").getAttribute("aria-pressed")==="true"');
 results.push('Ctrl+wheel zooms the PDF under the pointer, preserves review controls and coalesces wheel bursts within 25–400%; Shift/Alt combinations pass through.');
}
async function checkSourcePdf(){
 const pdf=await PDFDocument.create(),roman=await pdf.embedFont(StandardFonts.TimesRoman);
 const bold=await pdf.embedFont(StandardFonts.TimesRomanBold),italic=await pdf.embedFont(StandardFonts.TimesRomanItalic);
 for(let i=1;i<=9;i++){
  const page=pdf.addPage(i===8?[700,880]:i===3?[612,864]:[612,792]);
  const line=(text,y,x=84,font=roman,size=13)=>page.drawText(text,{x,y:page.getHeight()-y,font,size});
  line('DIFFERENTIATION',65,84,roman,10);line(String(i),65,518,roman,11);
  if(i!==4)continue;
  line('3    The mean value theorem',116,84,bold,21);
  line('The derivative at a single point can recover the average rate of change over',154);
  line('an interval. The following theorem makes this statement precise.',173);
  line('Theorem 3.1',215,84,bold);line('Suppose that f is continuous on [a, b] and differentiable on (a, b).',215,165,italic);
  line('Then there is a point c in (a, b) such that',234,84,italic);
  line("f(b) - f(a) = f'(c) (b - a).",266,231,italic,15);
  line('Proof.',310,84,italic);line('Subtract the line through the endpoints of the graph. Define',310,125);
  line('g(x) = f(x) - f(a) - (x - a) (f(b) - f(a)) / (b - a).',348,165,italic,14);
  line("Since g(a) = g(b) = 0, Rolle's theorem gives a point c in (a, b) with g'(c) = 0.",387);
  line('Rearranging the derivative of g at this point gives the claimed identity.',406);
  line('Corollary 3.2',458,84,bold);line('If the derivative vanishes throughout an interval, then the function',458,167,italic);
  line('is constant on that interval.',477,84,italic);
  line('Proof.',518,84,italic);line('Apply Theorem 3.1 to any two distinct points of the interval.',518,125);
  line('Since',564);line('x',564,123,italic);line('remains bounded and',564,136);line('y',564,257,italic);line('converges',564,272);
  line('This statement is repeated twice.',595);
  line('This statement is repeated twice.',614);
 }
 pdf.addJavaScript('inert','window.__xss=8');
 const bytes=await pdf.save(),pdfHash=createHash('sha256').update(bytes).digest('hex');
 sourceState={type:'sourcePdf',base64:Buffer.from(bytes).toString('base64'),pdfHash,filename:'estimates.pdf',location:{page:4,x:215,y:266}};
 const send=data=>cdp.eval('window.dispatchEvent(new MessageEvent("message",{data:'+JSON.stringify(data)+'}))');
 const atPage=n=>'!!document.querySelector(\'[data-page-number="'+n+'"] .source-location\')&&document.getElementById("page-number").value==="'+n+'"';
 const position=()=>cdp.eval('('+(()=>{
  const mark=document.querySelector('.source-location'),page=mark.parentElement.getBoundingClientRect();
  const view=document.getElementById('pages'),bounds=view.getBoundingClientRect();
  const line=getComputedStyle(mark,'::before'),rect=mark.getBoundingClientRect();
  return {centered:Math.abs(rect.top-bounds.top-view.clientHeight/2)<1.5,y:(rect.top-page.top)/page.height,
   lineOnly:line.content!=='none' && parseFloat(line.height)>0 && line.left==='0px' && line.right==='0px' &&
    line.backgroundColor!=='rgba(0, 0, 0, 0)' && getComputedStyle(mark,'::after').content==='none'};
 }).toString()+')()');
 await setScreen(740);await cdp.send('Page.reload',{ignoreCache:true});
 await poll(atPage(4));await poll('!!document.querySelector(\'[data-page-number="3"] canvas\')');
 assert.ok(await cdp.eval('document.title==="estimates.pdf"&&document.getElementById("filename").textContent==="estimates.pdf"'));
 assert.ok(await cdp.eval('document.getElementById("zoom-review").hidden && document.getElementById("save-status").hidden && !document.querySelector(".pdf-controls,.change-scrollbar-marker")'));
 assert.equal(await cdp.eval('window.__xss'),0);
 const first=await position();
 assert.ok(first.centered&&first.lineOnly&&Math.abs(first.y-266/792)<.001);
 await capture('source-pdf');
 const stale=stalePhrase=>send({type:'sourceLocation',pdfHash,location:{page:4,x:84,y:387,stalePhrase}});
 await stale('Since remains bounded and converges');await poll(atPage(4));
 const corrected=await position();
 assert.ok(corrected.centered&&corrected.lineOnly&&Math.abs(corrected.y-564/792)<.001);
 for(const phrase of ['This statement is repeated twice','There is no unique match','']){
  await stale(phrase);await poll(atPage(4));
  assert.ok(Math.abs((await position()).y-387/792)<.001);
  assert.ok(await cdp.eval('document.getElementById("save-status").textContent.includes("approximate")'));
 }
 await send({type:'sourceLocation',pdfHash,location:sourceState.location});
 assert.ok(await cdp.eval('document.getElementById("save-status").hidden'));
 results.push('A stale SyncTeX jump uses a unique prose row on its page and warns on duplicate, missing or empty text.');
 await click('#zoom-in');
 await cdp.eval('window.__firstSheet=document.querySelector(".pdf-page");window.__zoom=document.getElementById("zoom-value").textContent');
 await send({type:'sourceLocation',pdfHash:'0'.repeat(64),location:{page:2,x:16,y:238}});
 assert.ok(await cdp.eval(atPage(4)));
 await send({type:'sourceLocation',pdfHash,location:{page:8,x:350,y:92}});await poll(atPage(8));
 assert.ok(await cdp.eval('document.querySelector(".pdf-page")===window.__firstSheet && document.getElementById("zoom-value").textContent===window.__zoom'));
 const second=await position();
 assert.ok(second.centered&&second.lineOnly&&Math.abs(second.y-92/880)<.001);
 await poll('!document.querySelector(".source-location")',5000);
 await click('#zoom-fit');await click('#previous-page');await poll('document.getElementById("page-number").value==="7"');
 assert.ok(await cdp.eval('!document.querySelector(".change-scrollbar-thumb").hidden&&document.querySelector(".change-scrollbar").getAttribute("aria-label")==="Scroll PDF"'));
 await send({type:'sourceLocation',pdfHash,notice:'SyncTeX data missing. <img src=x onerror=window.__xss=2>'});
 assert.ok(await cdp.eval('document.getElementById("save-status").textContent.includes("SyncTeX") && !document.querySelector("#save-status img,.source-location")'));
 await send({...sourceState,location:undefined,notice:'SyncTeX data missing.'});
 await poll('!!document.querySelector(".pdf-page canvas") && document.getElementById("save-status").textContent==="SyncTeX data missing."');
 await send(sourceState);await send({type:'sourceLocation',pdfHash,location:{page:3,x:112,y:434}});
 await poll(atPage(3));
 await send({type:'flush',requestId:'not-a-review'});
 assert.deepEqual(await cdp.eval('window.__messages'),[{type:'ready'}]);
 results.push('Read-only source PDF highlights only the centered SyncTeX line, follows the latest jump, preserves zoom on reuse, and works without SyncTeX or interactive annotations.');
}
async function main(){
 await fs.mkdir(runDir,{recursive:true});await fs.writeFile(filename,await fixture());await startServer();await setupEditor();await startBrowser();
 assert.equal(await cdp.eval('typeof window.RRReviewMenu'),'undefined');assert.equal(await cdp.eval('window.__xss'),0);
 await capture('initial');results.push('Production PDF.js renders PDF pages and bounded RR controls without executing embedded scripts.');
 await poll(idle);
 await checkScrollbar();
 await checkOverview();
 await checkPreviewJump();
 await checkRasterDensity();
 await checkWheelZoom();
 await checkFitReview();
 await click(control('entry0','accepted'));assert.equal(await cdp.eval('document.getElementById("save-status").textContent'),'Saving…');
 assert.equal(await cdp.eval('document.getElementById("save-status").hidden'),false);
 assert.equal((await saved()).entry0,'accepted');results.push('Actual Accept pointer click automatically saves canonical PDF fields on disk.');
 await checkMarker('entry0','added resolved');
 const dispatched=await cdp.eval('(() => {const start=window.__messages.length;document.querySelector('+JSON.stringify(control('entry0','ignored'))+').click();document.querySelector('+JSON.stringify(control('entry1','accepted'))+').click();document.querySelector('+JSON.stringify(control('entry2','ignored'))+').click();window.dispatchEvent(new MessageEvent("message",{data:{type:"flush",requestId:"import-waits"}}));return window.__messages.slice(start).filter(m=>m.type==="saveDecision");})()');
 assert.equal(dispatched.length,3,'Every choice leaves the webview before any save can be acknowledged or the tab can close');
 assert.equal(dispatched[1].afterSequence,dispatched[0].sequence);assert.equal(dispatched[2].afterSequence,dispatched[1].sequence);
 await saved();await poll('window.__messages.some(m=>m.type==="flushed"&&m.requestId==="import-waits"&&m.ok)');
 assert.deepEqual((await store.load(filename)).review.decisions,{entry0:'ignored',entry1:'accepted',entry2:'ignored',entry3:'pending'});
 assert.equal(new Set(saveMessages.map(m=>m.expectedPdfHash)).size,saveMessages.length);results.push('Rapid choices serialize with fresh acknowledged hashes; Import flush waits for every disk write.');
 await capture('saved');await cdp.send('Page.reload',{ignoreCache:true});await poll('document.querySelectorAll(".pdf-control[data-decision]").length===6');
 assert.equal(await cdp.eval('document.querySelector('+JSON.stringify(control('entry0','ignored'))+').getAttribute("aria-pressed")'),'true');results.push('Reopened PDF restores the persisted review decisions.');
 await checkMarker('entry0','removed resolved');
 await click('.more-control[data-entry-id="entry0"]');await click('.review-menu button:first-child');assert.match(await cdp.eval('document.getElementById("explanation-text").textContent'),/α ≤ β/);assert.equal(await cdp.eval('document.querySelector("#explanation img")'),null);await capture('why');
 await cdp.eval('document.getElementById("close-explanation").click()');
 await click('.more-control[data-entry-id="entry1"]');
 await click('.review-menu button:nth-child(2)');
 assert.deepEqual(await cdp.eval('[...document.querySelectorAll("#explanation-text pre")].map(element=>element.textContent)'),['x','y']);
 assert.equal(await cdp.eval('document.getElementById("explanation-title").textContent'),'Change 3 · line 2');
 await click('#close-explanation');
 results.push('TeX fragments are visible for changes without explanations.');
 const beforeJump=saveMessages.length;
 await click('.more-control[data-entry-id="entry1"]');
 assert.deepEqual(await cdp.eval('[...document.querySelectorAll(".review-menu button")].map(b=>b.textContent)'),
  ['Show change explanation','Show TeX change','Go to .rr','Accept all up to here']);
 await capture('go-to-rr');
 await click('.review-menu button:nth-child(3)');
 for(let i=0;i<100&&!openedChange;i++)await pause(15);
 assert.deepEqual(openedChange,{filename:filename.slice(0,-4),hunkId:'entry1',entryIndex:2,
  requestIdentity:(await store.load(filename)).review.manifest.proposalIdentity,pdfColumn:1});
 assert.equal(saveMessages.length,beforeJump);
 assert.equal(await cdp.eval('document.querySelector(".review-menu").hidden'),true);
 results.push('Go to .rr sends the exact PDF change to the adjacent request preview without saving.');
 await click(control('entry0','ignored'));assert.equal((await saved()).entry0,'pending');
 await checkMarker('entry0','removed added');
 await click('.more-control[data-entry-id="entry1"]');await click('.review-menu button:last-child');assert.deepEqual(await saved(),{entry0:'accepted',entry1:'accepted',entry2:'ignored',entry3:'pending'});results.push('Selected choice can reset to pending; Why and Accept up to here work without PDF JavaScript.');
 failSave=true;await click(control('entry0','ignored'));await poll('document.getElementById("save-status").textContent==="Not saved"');
 assert.equal(await cdp.eval('document.getElementById("save-status").hidden'),false);
 assert.equal((await store.load(filename)).review.decisions.entry0,'accepted');assert.equal(await cdp.eval('document.querySelector("#error-bar img")'),null);
 await cdp.eval('window.dispatchEvent(new MessageEvent("message",{data:{type:"flush",requestId:"failed-import"}}))');
 await poll('window.__messages.some(m=>m.type==="flushed"&&m.requestId==="failed-import"&&!m.ok)');await capture('failed');
 failSave=false;await click('#retry-save');assert.equal((await saved()).entry0,'ignored');results.push('Failed save keeps the unsaved choice visibly marked, blocks Import flush, and supports retry.');
 const externalState=await snapshot(),beforeConflict=saveMessages.length;
 const replacement=await updatePortableReviewPdfDecision(await fs.readFile(filename),'entry2','pending');
 externalOverwrite=replacement.bytes;
 Object.assign(externalState,replacement.review,{base64:Buffer.from(replacement.bytes).toString('base64')});
 await cdp.eval('document.querySelector('+JSON.stringify(control('entry0','accepted'))+').click();document.querySelector('+JSON.stringify(control('entry1','ignored'))+').click();window.dispatchEvent(new MessageEvent("message",{data:'+JSON.stringify(externalState)+'}));');
 await pause(500);await poll('document.getElementById("save-status").textContent==="Not saved"');
 assert.equal(saveMessages.length,beforeConflict+1);assert.equal(await cdp.eval('document.querySelector('+JSON.stringify(control('entry1','ignored'))+').getAttribute("aria-pressed")'),'true');
 await cdp.eval('window.dispatchEvent(new MessageEvent("message",{data:{type:"flush",requestId:"external-import"}}))');
 await poll('window.__messages.some(m=>m.type==="flushed"&&m.requestId==="external-import"&&!m.ok)');
 assert.equal(await cdp.eval('document.getElementById("retry-save").hidden'),true);
 assert.equal((await store.load(filename)).review.decisions.entry1,'accepted');await capture('external-change');
 await click('#reload-pdf');await saved();await poll('document.querySelectorAll(".pdf-control[data-decision]").length===6');
 assert.equal(await cdp.eval('document.querySelector('+JSON.stringify(control('entry1','accepted'))+').getAttribute("aria-pressed")'),'true');
 results.push('External reload during queued saves preserves unsaved choices on screen, blocks further saves and Import, and requires explicit reload.');
 await click('#next-page');await poll('document.getElementById("page-number").value==="2"');await click('#zoom-in');await pause(180);await capture('second-page');
 await cdp.eval('document.getElementById("page-number").value="12";document.getElementById("page-number").dispatchEvent(new Event("change"));');
 await poll('document.querySelector(\'[data-page-number="12"] .pdf-controls\') && document.getElementById("page-number").value==="12"');
 const ratio=await cdp.eval('(()=>{const n=document.querySelector(\'[data-page-number="12"]\');return n.clientWidth/n.clientHeight;})()');
 assert.ok(Math.abs(ratio-300/750)<0.01);
 results.push('Jumping and zooming render later pages at their own paper size.');
 readOnly=true;await cdp.send('Page.reload',{ignoreCache:true});await poll('document.querySelectorAll(".pdf-control[data-decision]").length===6');assert.equal(await cdp.eval('[...document.querySelectorAll(".pdf-control[data-decision]")].every(n=>n.disabled)'),true);results.push('Untrusted-workspace view disables PDF decision mutation.');
 await checkSourcePdf();
 console.log(JSON.stringify({passed:true,runDir,results},null,2));
}
(async()=>{try{await main();}catch(error){console.error(error.stack);try{console.error(await cdp?.eval('({body:document.body.innerText,bridge:window.__bridgeError})'));if(cdp)await capture('failure');}catch{}process.exitCode=1;}finally{if(cdp){try{await cdp.send('Browser.close');}catch{}cdp.socket.close();}if(browser&&browser.exitCode===null)browser.kill();if(server)server.close();await fs.writeFile(path.join(runDir,'results.json'),JSON.stringify({results,log},null,2)).catch(()=>{});}})();
