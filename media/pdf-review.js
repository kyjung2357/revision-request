/* global acquireVsCodeApi */
import {createPdfOverview} from './pdf-overview.js';
const vscode=acquireVsCodeApi();
const pagesNode=document.getElementById('pages'),statusNode=document.getElementById('save-status'),errorBar=document.getElementById('error-bar');
const overview=createPdfOverview(pagesNode,document.querySelector('.change-scrollbar'));
const menu=document.getElementById('review-menu'),explanation=document.getElementById('explanation');
const assets=document.body.dataset.pdfAssets;
let pdfjs,rendererReady,loadingTask,pdfDocument,manifest,confirmed={},pdfHash='',queue=[],sequence=0,lastError='',loadGeneration=0;
const sending=new Set();
const reviewFit=document.getElementById('zoom-review'),fitWarning=document.getElementById('fit-warning');
let pages=[],scale=1,minScale=.25,fit='width',widest=0,rendering=0,frame=0,flushes=[],pdfReady=false,readOnly=false,reloadRequired=false;
let wheelZoom=null,zoomTimer=0;
let sourceMode=false,sourceTarget=null,sourceNotice='',noticeTimer=0;
let reviewTarget=null,reviewMarkers=[];
const allowed=new Set(['pending','accepted','ignored']);
const post=message=>vscode.postMessage(message);
let entriesById=new Map(),fields=new Map(),more=new Map();
// Load the local renderer and start its worker while the host validates the PDF.
// All documents shown in this webview share that worker, including explicit reloads.
async function startRenderer(){
 const [module,response]=await Promise.all([import(document.body.dataset.pdfModule),fetch(document.body.dataset.pdfWorker)]);
 if(!response.ok)throw Error('Could not load the PDF renderer ('+response.status+').');
 // VS Code routes extension assets through the webview's service worker. A
 // nested module import from a PDF.js worker cannot follow that same route.
 const url=URL.createObjectURL(new Blob([await response.blob()],{type:'text/javascript'}));
 let port;
 try{
  port=new Worker(url,{type:'module'});
  // PDF.js announces readiness when its module has run. Keep the URL alive
  // until then and surface a failed startup, without running PDF parsing here.
  await new Promise((resolve,reject)=>{
   port.onmessage=resolve;
   port.onerror=event=>reject(Error(event.message||'The PDF renderer could not start.'));
  });
  port.onmessage=null;port.onerror=null;
  pdfjs=module;
  const worker=new module.PDFWorker({port});
  window.addEventListener('pagehide',event=>{if(!event.persisted){worker.destroy();port.terminate();}});
  return worker;
 }catch(error){port?.terminate();throw error;}
 finally{URL.revokeObjectURL(url);}
}
function prepareRenderer(){
 return rendererReady??=startRenderer().catch(error=>{rendererReady=undefined;throw error;});
}
function pdfBytes(base64){
 if(typeof Uint8Array.fromBase64==='function')return Uint8Array.fromBase64(base64);
 const raw=atob(base64),bytes=new Uint8Array(raw.length);
 for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
 return bytes;
}
const decisionsValid=value=>value && typeof value==='object' && !Array.isArray(value) && manifest.entries.every(entry=>allowed.has(value[entry.id])) && Object.keys(value).length===manifest.entries.length;
function projected(){
 const next={...confirmed};
 for(const change of queue){
  if(change.through){for(const entry of manifest.entries){if(next[entry.id]==='pending')next[entry.id]='accepted';if(entry.id===change.entryId)break;}}
  else next[change.entryId]=change.decision;
 }
 return next;
}
function updateStatus(){
 const saving=queue.length>0;
 statusNode.classList.toggle('saving',saving&&!lastError);
 statusNode.textContent=sourceMode?(lastError?'':pdfReady?sourceNotice:'Loading PDF…'):
  lastError?'Not saved':saving?'Saving…':pdfReady?sourceNotice||(readOnly?'Read only · trust this workspace to save':''):'Loading PDF…';
 statusNode.hidden=!statusNode.textContent;
 errorBar.hidden=!lastError;
 document.getElementById('error-message').textContent=lastError;
 document.getElementById('retry-save').hidden=!lastError || !queue.length || reloadRequired || sending.size>0;
 if(sourceMode)return;
 const next=manifest?projected():{};
 overview.updateDecisions(next);
 updateControls(pagesNode,next);
 settleFlushes();
}
function updateControls(root,next){
 for(const button of root.querySelectorAll('[data-entry-id][data-decision]')){
  button.classList.toggle('is-selected',next[button.dataset.entryId]===button.dataset.decision);
  button.setAttribute('aria-pressed',String(next[button.dataset.entryId]===button.dataset.decision));
  button.classList.toggle('is-unsaved',next[button.dataset.entryId]!==confirmed[button.dataset.entryId]);
  button.disabled=Boolean(lastError)||readOnly;
 }
 for(const button of root.querySelectorAll('.more-control'))button.disabled=Boolean(lastError);
}
function settleFlushes(){
 if(sending.size||(!lastError&&queue.length))return;
 for(const requestId of flushes.splice(0))post({type:'flushed',requestId,ok:!lastError,error:lastError||undefined});
}
function submit(choice,previous){
 choice.sequence=++sequence;
 sending.add(choice.sequence);
 post({type:'saveDecision',sequence:choice.sequence,expectedPdfHash:pdfHash,entryId:choice.entryId,decision:choice.decision,
  ...(previous?{afterSequence:previous.sequence}:{}),...(choice.through?{through:true}:{})});
}
function choose(entryId,decision,through=false){
 if(!pdfReady||lastError||readOnly||!entriesById.has(entryId))return;
 const previous=queue.at(-1),choice={entryId,decision,through};
 queue.push(choice);submit(choice,previous);closeMenu();updateStatus();
}
function closeMenu(){menu.hidden=true;menu.replaceChildren();}
function showAt(node,anchor){
 node.hidden=false;const rect=anchor.getBoundingClientRect(),box=node.getBoundingClientRect();
 node.style.left=Math.max(8,Math.min(rect.left,innerWidth-box.width-8))+'px';
 node.style.top=Math.max(8,Math.min(rect.bottom+4,innerHeight-box.height-8))+'px';
}
function openMenu(entryId,anchor){
 closeMenu();const entry=entriesById.get(entryId);if(!entry)return;
 const change=manifest.request.request[entry.index],reason=entry.reason??change?.reason??'';
 function details(source){
  closeMenu();
  explanation.classList.toggle('show-source',source);
  document.getElementById('explanation-title').textContent=source?'Change '+(entry.index+1)+' · line '+change.line:'Why';
  const body=document.getElementById('explanation-text');
  body.textContent=source?'':reason;
  if(source){
   for(const [label,value] of [['Original',change.before],['Proposed',change.after]]){
    if(value==null)continue;
    const heading=document.createElement('strong'),code=document.createElement('pre');
    heading.textContent=label;code.textContent=value;
    body.append(heading,code);
   }
  }
  showAt(explanation,anchor);explanation.scrollTop=0;
  document.getElementById('close-explanation').focus({preventScroll:true});
 }
 for(const [label,callback,disabled]of [
  ['Show change explanation',()=>details(false),!reason.trim()],
  ['Show TeX change',()=>details(true),!change],
  ['Go to .rr',()=>{
   closeMenu();anchor.focus({preventScroll:true});
   post({type:'openReviewChange',entryId,exportId:manifest.exportId});
  },!change],
  ['Accept all up to here',()=>choose(entryId,'accepted',true),readOnly]
 ]){
  const item=document.createElement('button');item.type='button';item.textContent=label;item.disabled=disabled;item.setAttribute('role','menuitem');item.addEventListener('click',callback);menu.append(item);
 }
 showAt(menu,anchor);menu.querySelector('button:not(:disabled)')?.focus();
}
function controlsFor(annotations,viewport,node){
 const layer=document.createElement('div');layer.className='pdf-controls';
 for(const item of annotations){
  const id=fields.get(item.fieldName)||more.get(item.fieldName);if(!id || !Array.isArray(item.rect)||item.rect.length!==4||!item.rect.every(Number.isFinite))continue;
  const isMore=more.has(item.fieldName),value=item.buttonValue;
  if(!isMore&&!['accepted','ignored'].includes(value))continue;
  const box=[...viewport.convertToViewportPoint(item.rect[0],item.rect[1]),...viewport.convertToViewportPoint(item.rect[2],item.rect[3])],x=Math.min(box[0],box[2]),y=Math.min(box[1],box[3]),width=Math.abs(box[2]-box[0]),height=Math.abs(box[3]-box[1]);
  if(width<=0||height<=0||x<-.5||y<-.5||x+width>viewport.width+.5||y+height>viewport.height+.5)continue;
  const button=document.createElement('button');button.type='button';button.className='pdf-control '+(isMore?'more-control':value);button.dataset.entryId=id;
  button.style.left=(100*x/viewport.width)+'%';button.style.top=(100*y/viewport.height)+'%';
  button.style.width=(100*width/viewport.width)+'%';button.style.height=(100*height/viewport.height)+'%';
  button.style.fontSize='calc(var(--pdf-scale) * '+(height/viewport.scale*(isMore?.72:.58))+'px)';
  button.textContent=isMore?'⋯':value==='accepted'?'Accept':'Ignore';
  button.setAttribute('aria-label',(isMore?'More actions for change ':button.textContent+' change ')+(entriesById.get(id).index+1));
  if(isMore)button.addEventListener('click',()=>openMenu(id,button));
  else {button.dataset.decision=value;button.addEventListener('click',()=>choose(id,projected()[id]===value?'pending':value));}
  layer.append(button);
 }
 updateControls(layer,queue.length?projected():confirmed);
 node.append(layer);
}
function showFailure(error){lastError=typeof error==='string'?error:error?.message||'The PDF could not be displayed.';updateStatus();}
function clearRender(page){
 page.task?.cancel();page.task=null;page.ready=false;page.failedScale=null;page.renderVersion=(page.renderVersion||0)+1;
 if(page.canvas){page.canvas.width=0;page.canvas.height=0;page.canvas=null;}
 page.node.replaceChildren();
 const label=document.createElement('div');label.className='page-placeholder';label.textContent='Page '+page.number;page.node.append(label);
}
function schedule(){
 if(!frame)frame=requestAnimationFrame(()=>{
  frame=0;
  if(wheelZoom){const zoom=wheelZoom;wheelZoom=null;changeScale(zoom.scale,null,zoom);}
  if(!zoomTimer)renderVisible();
 });
}
// Sample at two pixels per physical pixel on each axis. Align the raster
// and the CSS box to the same display pixels, including fractional scaling.
function displayRatio(){return window.devicePixelRatio||1;}
function rasterSize(viewport,dpr){
 const w=Math.max(1,Math.round(viewport.width*dpr)),h=Math.max(1,Math.round(viewport.height*dpr));
 const factor=Math.min(2,Math.sqrt(12000000/(w*h)),16384/Math.max(w,h));
 return {width:Math.max(1,Math.floor(w*factor)),height:Math.max(1,Math.floor(h*factor))};
}
function pageSize(proxy){
 const viewport=proxy.getViewport({scale:1});
 const {width,height}=viewport;
 if(!Number.isFinite(width)||!Number.isFinite(height)||width<=0||height<=0||width>30000||height>30000)throw Error('Invalid PDF page dimensions.');
 return {width,height};
}
function setPageSize(page,width,height){
 if(page.width===width&&page.height===height)return;
 // A nearby page with different dimensions can finish loading after the
 // destination. Preserve its position as the placeholder above it changes.
 const marker=sourceMode&&page.node.isConnected?pagesNode.querySelector('.source-location'):null;
 const top=marker?.getBoundingClientRect().top;
 page.width=width;page.height=height;
 page.node.style.setProperty('--page-w',width+'px');
 page.node.style.setProperty('--page-h',height+'px');
 if(marker)pagesNode.scrollTop+=marker.getBoundingClientRect().top-top;
 overview.layout();
}
function updatePageNavigation(current){
 const pageInput=document.getElementById('page-number');
 if(document.activeElement!==pageInput)pageInput.value=String(current);
 document.getElementById('previous-page').disabled=current<=1;document.getElementById('next-page').disabled=current>=pages.length;
}
function renderVisible(){
 if(!pdfDocument)return;
 const bounds=pagesNode.getBoundingClientRect(),visible=[],near=[];
 let current;
 const currentY=bounds.top+(sourceMode&&pagesNode.scrollTop>0?pagesNode.clientHeight/2:20);
 for(const page of pages){
  const box=page.node.getBoundingClientRect(),distance=box.bottom<bounds.top?bounds.top-box.bottom:box.top>bounds.bottom?box.top-bounds.bottom:0;
  if(current===undefined&&box.bottom>currentY)current=page.number;
  if(distance===0)visible.push(page);
  else if(distance<900)near.push(page);
  else if(distance>1800&&page.ready)clearRender(page);
 }
 updatePageNavigation(current??1);
 // Do not start offscreen font/image work while a visible page is still painting.
 const dpr=displayRatio();
 const needsPaint=page=>(page.failedScale!==scale||page.failedDpr!==dpr)&&(!page.ready||page.paintScale!==scale||page.paintDpr!==dpr);
 const candidates=visible.some(needsPaint)?visible:near;
 for(const page of candidates){if(rendering>=2)break;if(needsPaint(page)&&!page.busy)void renderPage(page);}
}
async function renderPage(page){
 const generation=loadGeneration,version=page.renderVersion,paintScale=scale,dpr=displayRatio();
 page.busy=true;rendering++;
 const stale=()=>generation!==loadGeneration||version!==page.renderVersion||scale!==paintScale||displayRatio()!==dpr;
 let canvas;
 try{
  const proxy=await pdfDocument.getPage(page.number);
  if(stale())return;
  const size=pageSize(proxy);
  setPageSize(page,size.width,size.height);
  const viewport=proxy.getViewport({scale:paintScale});
  const {width,height}=rasterSize(viewport,dpr);
  canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
  canvas.setAttribute('aria-label','PDF page '+page.number);
  const transform=[width/viewport.width,0,0,height/viewport.height,0,0];
  page.task=proxy.render({canvas,viewport,transform,annotationMode:sourceMode?pdfjs.AnnotationMode.DISABLE:pdfjs.AnnotationMode.ENABLE_FORMS});
  await page.task.promise;
  if(stale())return;
  const annotations=sourceMode||page.ready?null:await proxy.getAnnotations({intent:'display'});
  if(stale())return;
  // Preserve focus and in-flight review controls when only the raster changes.
  if(page.canvas){
   const previous=page.canvas;previous.replaceWith(canvas);previous.width=previous.height=0;
  }else{
   page.node.replaceChildren(canvas);
   if(!sourceMode)controlsFor(annotations,viewport,page.node);
  }
  page.canvas=canvas;page.paintScale=paintScale;page.paintDpr=dpr;
  page.ready=true;page.failedScale=null;
  if(sourceTarget?.location?.page===page.number)revealSource();
  if(reviewTarget?.page===page.number)revealReviewChange();
 }catch(error){if(error?.name!=='RenderingCancelledException'&&!stale()){page.failedScale=paintScale;page.failedDpr=dpr;showFailure(error);}}
 finally{
  if(canvas&&canvas!==page.canvas)canvas.width=canvas.height=0;
  page.task=null;page.busy=false;if(generation===loadGeneration){rendering=Math.max(0,rendering-1);schedule();}
 }
}
function boundedScale(value){return Math.max(minScale,Math.min(4,value));}
function updateZoom(){
 document.getElementById('zoom-out').disabled=scale<=minScale;
 document.getElementById('zoom-in').disabled=scale>=4;
 document.getElementById('zoom-value').textContent=Math.round(scale*100)+'%';
 document.getElementById('zoom-fit').setAttribute('aria-pressed',String(fit==='width'));
 reviewFit.setAttribute('aria-pressed',String(fit==='review'));
}
function fitScale(width){
 return Math.min(4,Math.max(1,pagesNode.clientWidth-32)/width);
}
function readingPosition(){
 const top=pagesNode.getBoundingClientRect().top;
 const page=pages.find(item=>item.node.getBoundingClientRect().bottom>top)??pages.at(-1);
 const rect=page.node.getBoundingClientRect();
 const within=Math.max(0,(top-rect.top)/rect.height);
 return ()=>{
  const next=page.node.getBoundingClientRect();
  pagesNode.scrollTop+=next.top+within*next.height-Math.max(top,rect.top);
 };
}
function changeScale(next,mode=null,anchor=null,sizes=null){
 if(!pdfReady)return;
 const old=scale;
 if(!anchor){wheelZoom=null;clearTimeout(zoomTimer);zoomTimer=0;}
 const before=anchor?.page.getBoundingClientRect();
 const restore=!anchor&&(old!==next||sizes)?readingPosition():null;
 if(sizes)sizes.forEach(({width,height},i)=>setPageSize(pages[i],width,height));
 // A wide review panel can require less than 25% in a narrow editor. Never
 // turn a subsequent zoom-out into an implicit jump up to 25%.
 if(mode)minScale=Math.min(.25,next);
 scale=mode?next:boundedScale(next);fit=mode;
 fitWarning.hidden=true;
 updateZoom();
 if(old!==scale||sizes){
  pagesNode.style.setProperty('--pdf-scale',String(scale));
  overview.layout();
  if(anchor){
   const after=anchor.page.getBoundingClientRect(),ratio=scale/old;
   pagesNode.scrollBy(after.left+(anchor.x-before.left)*ratio-anchor.x,after.top+(anchor.y-before.top)*ratio-anchor.y);
  }else restore?.();
  closeMenu();explanation.hidden=true;
 }
 if(!anchor)schedule();
}
// Fall back to measuring page boxes if the host could not supply geometry.
async function fitReview(){
 if(!pdfReady||sourceMode)return;
 if(widest)return changeScale(fitScale(widest),'review');
 if(reviewFit.hasAttribute('aria-busy'))return;
 const generation=loadGeneration,doc=pdfDocument,sizes=[];
 const previous=fit==='review'?'width':fit;
 fit='review';fitWarning.hidden=true;updateZoom();reviewFit.setAttribute('aria-busy','true');
 try{
  for(let start=0;start<doc.numPages;start+=8){
   if(generation!==loadGeneration||fit!=='review')return;
   const batch=Array.from({length:Math.min(8,doc.numPages-start)},(_,i)=>doc.getPage(start+i+1));
   sizes.push(...(await Promise.all(batch)).map(pageSize));
  }
  if(generation!==loadGeneration||fit!=='review')return;
  widest=Math.max(...sizes.map(size=>size.width));
  changeScale(fitScale(widest),'review',null,sizes);
 }catch{
  // Missing geometry for a distant page is not a failed review save.
  if(generation===loadGeneration&&fit==='review'){
   fit=previous;
   if(fit==='width')changeScale(fitScale(pages[0].width),'width');
   else updateZoom();
   fitWarning.hidden=false;
  }
 }finally{
  if(generation===loadGeneration)reviewFit.removeAttribute('aria-busy');
 }
}
// A source panel uses the same renderer and navigation, but never consumes a
// review manifest or builds interactive annotation layers.
function openSourceMode(){
 sourceMode=true;
 document.body.classList.add('source-pdf');
 reviewFit.hidden=true;
 document.getElementById('reload-pdf').textContent='Reload PDF';
 pagesNode.setAttribute('aria-label','PDF pages');
 const rail=document.querySelector('.change-scrollbar');
 rail.setAttribute('aria-label','Scroll PDF');rail.title='Scroll PDF';
}
function setSourceTarget({location,notice}){
 pagesNode.querySelector('.source-location')?.remove();
 clearTimeout(noticeTimer);sourceNotice='';
 // A second jump may arrive before PDF.js has parsed the first message.
 sourceTarget={location,notice};
 if(pdfReady)revealSource();
}
// An older SyncTeX file can point to a different paragraph after edits.
// Only adjust a unique match on the page already selected by SyncTeX.
async function matchingBaseline(number,phrase){
 const proxy=await pdfDocument.getPage(number);
 const viewport=proxy.getViewport({scale:1});
 if(viewport.rotation)return;
 const {items}=await proxy.getTextContent(),rows=new Map();
 for(const item of items){
  if(!item.str||item.transform[1]||item.transform[2])continue;
  const words=item.str.normalize('NFKC').match(/\p{L}{2,}/gu);
  if(!words)continue;
  const [,y]=viewport.convertToViewportPoint(item.transform[4],item.transform[5]);
  const key=Math.round(y);
  if(!rows.has(key))rows.set(key,{y,parts:[]});
  rows.get(key).parts.push(words.join(' '));
 }
 const matches=[...rows.values()].filter(row=>(' '+row.parts.join(' ')+' ').includes(' '+phrase+' '));
 if(matches.length===1&&matches[0].y>0&&matches[0].y<viewport.height)return matches[0].y;
}
async function revealSource(){
 if(!sourceTarget)return;
 const target=sourceTarget,{location,notice}=target;
 const page=Number.isInteger(location?.page)?pages[location.page-1]:null;
 const valid=page&&Number.isFinite(location.x)&&Number.isFinite(location.y);
 if(valid&&!page.ready){goPage(page.number);return;}
 const inside=valid&&location.x>=0&&location.x<=page.width&&location.y>=0&&location.y<=page.height;
 let baseline=location?.y,approximate=false;
 if(inside&&typeof location.stalePhrase==='string'){
  let match;
  if(location.stalePhrase){
   try{match=await matchingBaseline(page.number,location.stalePhrase);}catch{/* Keep the original SyncTeX estimate. */}
   if(sourceTarget!==target)return;
  }
  if(match===undefined)approximate=true;
  else baseline=match;
 }
 sourceTarget=null;
 sourceNotice=approximate?'The source is newer than SyncTeX. This position is approximate. Recompile the original PDF.':
  typeof notice==='string'&&notice?notice:inside?'':'Could not locate this line in the PDF. Check SyncTeX.';
 updateStatus();
 if(sourceNotice)noticeTimer=setTimeout(()=>{sourceNotice='';updateStatus();},6000);
 if(!inside)return;
 // SyncTeX positions use PDF points measured from the top left. Percentages
 // follow the actual rounded page size and stay aligned across zoom changes.
 document.getElementById('page-number').value=String(page.number);
 const x=location.x/page.width,y=baseline/page.height;
 const box=page.node.getBoundingClientRect(),bounds=pagesNode.getBoundingClientRect();
 pagesNode.scrollBy(box.left+x*box.width-bounds.left-pagesNode.clientWidth/2,
  box.top+y*box.height-bounds.top-pagesNode.clientHeight/2);
 highlightRow(page,y);
 schedule();
}
function highlightRow(page,y){
 const marker=document.createElement('div');
 marker.className='source-location';marker.setAttribute('aria-hidden','true');
 marker.style.top=100*y+'%';
 page.node.append(marker);setTimeout(()=>marker.remove(),3000);
 return marker;
}
// Margin controls can be displaced by other rows. Resolve the original TeX
// baseline only on a jump, and only on the page of the validated widget.
async function reviewBaseline(pdf,page,id){
 try{
  const [dest,proxy]=await Promise.all([pdf.getDestination('rrreview.'+id),pdf.getPage(page.number)]);
  if(!Array.isArray(dest)||dest.length!==5||dest[1]?.name!=='XYZ'||!proxy.ref||dest[0]?.num!==proxy.ref.num||
     dest[0]?.gen!==proxy.ref.gen||!Number.isFinite(dest[2])||!Number.isFinite(dest[3]))return;
  const viewport=proxy.getViewport({scale:1});
  const [x,y]=viewport.convertToViewportPoint(dest[2],dest[3]);
  if(x>=0&&x<=viewport.width&&y>=0&&y<=viewport.height)return y/viewport.height;
 }catch{/* Older or externally saved PDFs may lack readable named destinations. */}
}
let reviewHighlights=[];
function clearReviewHighlight(){
 pagesNode.querySelector('.source-location')?.remove();
 for(const animation of reviewHighlights)animation.cancel();
 reviewHighlights=[];
}
// A jump can arrive while PDF.js is still parsing the export or before its page is painted.
async function revealReviewChange(){
 if(!pdfReady||!reviewTarget)return;
 const target=reviewTarget,{entryId,exportId}=target;
 if(exportId!==manifest.exportId||!entriesById.has(entryId)){reviewTarget=null;return;}
 const row=reviewMarkers.find(marker=>marker.entryId===entryId),page=row&&pages[row.page];
 if(page&&!page.ready){
  reviewTarget.page=page.number;
  pagesNode.scrollTop=page.node.offsetTop+row.top*page.node.offsetHeight-pagesNode.clientHeight/2;
  schedule();return;
 }
 const baseline=page&&await reviewBaseline(pdfDocument,page,entryId);
 if(reviewTarget!==target)return;
 reviewTarget=null;
 const control=page?.node.querySelector('.pdf-control.accepted[data-entry-id="'+CSS.escape(entryId)+'"]');
 if(!control){
  sourceNotice='Could not locate this change in the review PDF.';updateStatus();
  noticeTimer=setTimeout(()=>{sourceNotice='';updateStatus();},6000);return;
 }
 control.scrollIntoView({block:'center',inline:'nearest'});
 const marker=highlightRow(page,baseline??row.top+row.height*.75);
 // Leave space for numbers and TeX cues ahead of the first button column.
 let left=100;
 for(const button of page.node.querySelectorAll('.pdf-control')){
  left=Math.min(left,parseFloat(button.style.left)-2*parseFloat(button.style.width));
  if(button.dataset.entryId===entryId)reviewHighlights.push(button.animate(
   [{boxShadow:'0 0 0 2px #e5a506'},{boxShadow:'0 0 0 2px #e5a506'}],3000));
 }
 marker.style.right=(100-Math.max(0,left))+'%';
 if(baseline!==undefined)pagesNode.scrollTop+=marker.getBoundingClientRect().top-
  pagesNode.getBoundingClientRect().top-pagesNode.clientHeight/2;
 schedule();
}
async function load(message){
 if(queue.length){reloadRequired=true;showFailure('The PDF changed while choices were being saved. Your unsaved choices are still shown. Reload saved PDF discards them and opens the saved version.');return;}
 if(typeof message.base64!=='string'||message.base64.length>71000000||typeof message.pdfHash!=='string'||!/^[a-f0-9]{64}$/.test(message.pdfHash)
  ||(sourceMode?typeof message.filename!=='string':!Array.isArray(message.manifest?.entries)||!message.manifest.entries.length||message.manifest.entries.length>10000))return showFailure(sourceMode?'Invalid PDF data.':'Invalid PDF review data.');
 const generation=++loadGeneration;pdfReady=false;lastError='';reloadRequired=false;closeMenu();explanation.hidden=true;
 pdfHash=message.pdfHash;readOnly=sourceMode||message.readOnly===true;
 if(sourceMode)setSourceTarget(message);
 else {
  // Bind incoming jumps to the new export before awaiting teardown of the previous PDF.
  clearReviewHighlight();manifest=message.manifest;reviewTarget=null;reviewMarkers=[];clearTimeout(noticeTimer);sourceNotice='';
 }
 clearTimeout(zoomTimer);zoomTimer=0;wheelZoom=null;widest=0;fitWarning.hidden=true;reviewFit.removeAttribute('aria-busy');
 for(const page of pages)page.task?.cancel();pages=[];rendering=0;pagesNode.replaceChildren();overview.load();updateStatus();
 try{
  await loadingTask?.destroy();if(generation!==loadGeneration)return;pdfDocument=null;
  if(!sourceMode){
   if(!decisionsValid(message.decisions))throw Error('Invalid PDF review decisions.');
   // The overview and TeX menu use the original .rr numbers. Compact PDFs
   // supply only pending fragments, in the same order as their controls.
   if(manifest.formatVersion===2){
    const byIndex=[];
    manifest.entries.forEach((entry,order)=>{byIndex[entry.index]=manifest.request.request[order];});
    manifest={...manifest,request:{...manifest.request,request:byIndex}};
   }
   entriesById=new Map(manifest.entries.map(entry=>[entry.id,entry]));
   fields=new Map();more=new Map();
   for(const {id} of manifest.entries){fields.set('RRDecision_'+manifest.exportId+'_'+id,id);more.set('RRMore_'+manifest.exportId+'_'+id,id);}
   confirmed={...message.decisions};
  }
  const filename=sourceMode?message.filename:manifest.path+'.rr.pdf';
  document.getElementById('filename').textContent=filename;document.getElementById('filename').title=filename;
  if(sourceMode)document.title=filename;
  const worker=await prepareRenderer();if(generation!==loadGeneration)return;
  loadingTask=pdfjs.getDocument({worker,data:pdfBytes(message.base64),cMapUrl:assets+'cmaps/',cMapPacked:true,standardFontDataUrl:assets+'standard_fonts/',wasmUrl:assets+'wasm/',useWorkerFetch:false,disableAutoFetch:true,disableStream:true,enableXfa:false,isEvalSupported:false,disableWorkerRendering:true});
  const loaded=await loadingTask.promise;if(generation!==loadGeneration){await loaded.destroy();return;}pdfDocument=loaded;
  if(loaded.numPages>2000)throw Error('This PDF has too many pages to open in the review viewer.');
  const first=await loaded.getPage(1);if(generation!==loadGeneration)return;
  const base=pageSize(first);
  const layout=!sourceMode&&message.overview?.pages?.length===loaded.numPages?message.overview:null;
  if(layout)widest=Math.max(...layout.pages.map(page=>page.width));
  if(fit){scale=fitScale(base.width);minScale=Math.min(.25,scale);}
  pagesNode.style.setProperty('--pdf-pixel',1/displayRatio()+'px');
  pagesNode.style.setProperty('--pdf-scale',String(scale));
  updateZoom();
  const sections=document.createDocumentFragment();
  for(let number=1;number<=loaded.numPages;number++){
   const node=document.createElement('section');node.className='pdf-page';node.dataset.pageNumber=String(number);node.setAttribute('aria-label','Page '+number);
   const page={number,node,ready:false,task:null,busy:false,canvas:null};
   const size=layout?.pages[number-1]??base;
   setPageSize(page,size.width,size.height);pages.push(page);clearRender(page);sections.append(node);
  }
  pagesNode.append(sections);
  reviewMarkers=layout?.markers??[];
  overview.load(layout,pages,manifest);
  document.getElementById('page-number').max=String(loaded.numPages);document.getElementById('page-count').textContent='/ '+loaded.numPages;
  pdfReady=true;updateStatus();schedule();
  if(sourceMode)revealSource();else revealReviewChange();
  if(fit==='review')void fitReview();
 }catch(error){if(generation===loadGeneration)showFailure(error);}
}
window.addEventListener('message',event=>{
 const message=event.data;if(!message||typeof message!=='object')return;
 if(message.type==='sourcePdf'){
  if(!loadGeneration)openSourceMode();
  if(sourceMode)void load(message);
  return;
 }
 if(message.type==='pdfError'){showFailure(typeof message.error==='string'?message.error:'The PDF could not be opened.');return;}
 if(sourceMode){
  if(message.type==='sourceLocation'&&message.pdfHash===pdfHash)setSourceTarget(message);
  return;
 }
 if(message.type==='pdfState'){void load(message);return;}
 if(message.type==='pdfNavigationNotice'&&message.exportId===manifest?.exportId&&typeof message.notice==='string'){
  reviewTarget=null;
  clearReviewHighlight();
  clearTimeout(noticeTimer);sourceNotice=message.notice;updateStatus();
  return;
 }
 if(message.type==='revealReviewChange'){
  if(typeof message.entryId!=='string'||typeof message.exportId!=='string')return;
  if(message.exportId!==manifest?.exportId)return;
  closeMenu();explanation.hidden=true;clearReviewHighlight();
  clearTimeout(noticeTimer);sourceNotice='';updateStatus();
  reviewTarget={entryId:message.entryId,exportId:message.exportId};revealReviewChange();return;
 }
 if(message.type==='pdfSaved'){
  if(!sending.delete(message.sequence))return;
  if(message.sequence!==queue[0]?.sequence||typeof message.pdfHash!=='string'||!/^[a-f0-9]{64}$/.test(message.pdfHash)||!decisionsValid(message.decisions)){reloadRequired=true;showFailure('The save confirmation was invalid. Reload the saved PDF.');return;}
  confirmed={...message.decisions};pdfHash=message.pdfHash;queue.shift();updateStatus();return;
 }
 if(message.type==='pdfSaveError'){
  if(!sending.delete(message.sequence))return;
  showFailure(lastError|| (typeof message.error==='string'?message.error:'The PDF choices could not be saved.'));return;
 }
 if(message.type==='flush'&&typeof message.requestId==='string'){flushes.push(message.requestId);settleFlushes();}
});
document.getElementById('retry-save').addEventListener('click',()=>{if(reloadRequired||sending.size)return;lastError='';queue.forEach((choice,index)=>submit(choice,queue[index-1]));updateStatus();});
document.getElementById('reload-pdf').addEventListener('click',()=>{if(sending.size)return;queue=[];lastError='';pdfReady=false;updateStatus();post({type:'ready'});});
document.getElementById('close-explanation').addEventListener('click',()=>{explanation.hidden=true;});
document.addEventListener('pointerdown',event=>{if(!event.target.closest('.review-menu,.more-control'))closeMenu();if(!event.target.closest('.explanation,.review-menu'))explanation.hidden=true;});
document.addEventListener('keydown',event=>{if(event.key==='Escape'){closeMenu();explanation.hidden=true;}});
function goPage(value){
 if(!pdfReady)return;
 const number=Math.min(pages.length,Math.max(1,Math.trunc(Number(value))||1));
 document.getElementById('page-number').value=String(number);
 const page=pages[number-1].node;
 page.scrollIntoView({block:sourceMode&&page.offsetHeight<pagesNode.clientHeight?'center':'start',inline:'nearest'});
 schedule();
}
document.getElementById('previous-page').addEventListener('click',()=>goPage(Number(document.getElementById('page-number').value)-1));
document.getElementById('next-page').addEventListener('click',()=>goPage(Number(document.getElementById('page-number').value)+1));
document.getElementById('page-number').addEventListener('change',event=>goPage(event.target.value));
document.getElementById('page-number').addEventListener('blur',schedule);
document.getElementById('zoom-in').addEventListener('click',()=>changeScale(scale*1.2));
document.getElementById('zoom-out').addEventListener('click',()=>changeScale(scale/1.2));
document.getElementById('zoom-fit').addEventListener('click',()=>{
 if(!pdfReady)return;
 changeScale(fitScale(pages[0].width),'width');
 pagesNode.scrollLeft=0;
});
reviewFit.addEventListener('click',fitReview);
pagesNode.addEventListener('wheel',event=>{
 if(!event.ctrlKey||!event.deltaY||event.shiftKey||event.altKey)return;
 event.preventDefault();event.stopPropagation();
 if(!pdfReady)return;
 const units=event.deltaMode===1?32:event.deltaMode===2?100:1;
 const delta=Math.max(-240,Math.min(240,event.deltaY*units));
 const next=boundedScale((wheelZoom?.scale??scale)*Math.pow(1.2,-delta/100));
 if(next===(wheelZoom?.scale??scale))return;
 const page=event.target.closest('.pdf-page')??pages[Number(document.getElementById('page-number').value)-1]?.node??pages[0].node;
 wheelZoom={scale:next,page,x:event.clientX,y:event.clientY};
 // Resize the existing canvas and its controls immediately. Rasterize once the wheel settles.
 clearTimeout(zoomTimer);zoomTimer=setTimeout(()=>{zoomTimer=0;schedule();},120);
 schedule();
},{passive:false});
pagesNode.addEventListener('scroll',()=>{closeMenu();explanation.hidden=true;schedule();},{passive:true});
function refreshDisplay(){
 pagesNode.style.setProperty('--pdf-pixel',1/displayRatio()+'px');
 overview.layout();
 if(pdfReady&&fit==='width')changeScale(fitScale(pages[0].width),'width');
 else if(pdfReady&&fit==='review'&&widest)changeScale(fitScale(widest),'review');
 else schedule();
}
function watchResolution(){
 const query=matchMedia('(resolution: '+displayRatio()+'dppx)');
 query.addEventListener('change',()=>{watchResolution();refreshDisplay();},{once:true});
}
watchResolution();
window.addEventListener('resize',refreshDisplay);
post({type:'ready'});
void prepareRenderer().catch(showFailure);
