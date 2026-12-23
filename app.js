"use strict";
(() => {
  const $ = id => document.getElementById(id);
  const DEFAULT_CROP = {x:.24,y:.03,w:.52,h:.27};
  const state = {
    title:"새 캐릭터", base:null, items:[], crop:{...DEFAULT_CROP},
    pageSize:48, columns:8, format:"a4", theme:"light",
    repeatStanding:false, showStanding:false, page:0, sourceSize:null
  };
  const EDIT_SIZE=48; let editPage=0;
  let baseImage = null, cropBounds = null, cropDrag = null;
  let thumbnailVersion = 0, thumbnailTimer = null, saveTimer = null;
  let toastTimer = null, movingId = null, busy = false, dbPromise = null;
  const encoder = new TextEncoder(), decoder = new TextDecoder();
  const MAGIC = "PATLAS01";

  const clamp = (n,a,b) => Math.max(a,Math.min(b,n));
  const id = () => (typeof crypto !== "undefined" && crypto.randomUUID)
    ? crypto.randomUUID() : String(Date.now())+"-"+Math.random().toString(36).slice(2);
  const formatNumber = n => String(n).padStart(2,"0");
  const filename = s => (s || "portrait-atlas").trim().replace(/[\\/:*?"<>|]+/g,"_").replace(/\s+/g,"_").slice(0,70) || "portrait-atlas";
  const naturalSort = (a,b) => a.name.localeCompare(b.name,"ko",{numeric:true,sensitivity:"base"});
  const sleepFrame = () => new Promise(resolve => requestAnimationFrame(resolve));

  function notify(message,error=false) {
    const box=$("toast");
    box.textContent=message; box.className="toast show"+(error?" error":"");
    clearTimeout(toastTimer);
    toastTimer=setTimeout(()=>box.className="toast",3600);
  }

  function db() {
    if (!("indexedDB" in window)) return Promise.reject(new Error("브라우저 저장소를 사용할 수 없습니다."));
    if (!dbPromise) dbPromise=new Promise((resolve,reject)=>{
      const req=indexedDB.open("portrait-atlas-storage",1);
      req.onupgradeneeded=()=>{
        const data=req.result;
        if(!data.objectStoreNames.contains("files")) data.createObjectStore("files",{keyPath:"id"});
        if(!data.objectStoreNames.contains("meta")) data.createObjectStore("meta",{keyPath:"key"});
      };
      req.onsuccess=()=>resolve(req.result);
      req.onerror=()=>reject(req.error);
    });
    return dbPromise;
  }
  const waitTransaction=tx=>new Promise((resolve,reject)=>{
    tx.oncomplete=()=>resolve();
    tx.onerror=()=>reject(tx.error||new Error("저장소 오류"));
    tx.onabort=()=>reject(tx.error||new Error("저장 취소됨"));
  });
  const requestResult=req=>new Promise((resolve,reject)=>{
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error);
  });
  function serialMeta() {
    return {
      title:state.title, crop:{...state.crop}, pageSize:state.pageSize,
      columns:state.columns, format:state.format, theme:state.theme,
      repeatStanding:state.repeatStanding, showStanding:state.showStanding, page:state.page,
      sourceSize:state.sourceSize, baseId:state.base?.id||null,
      items:state.items.map(x=>({id:x.id,label:x.label||""}))
    };
  }
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer=setTimeout(()=>saveMeta().catch(e=>console.warn("Autosave unavailable",e)),450);
  }
  async function saveMeta() {
    const data=await db(), tx=data.transaction("meta","readwrite");
    tx.objectStore("meta").put({key:"active",value:serialMeta()});
    await waitTransaction(tx);
  }
  async function putFiles(entries) {
    if(!entries.length)return;
    const data=await db(),tx=data.transaction("files","readwrite");
    const store=tx.objectStore("files");
    entries.forEach(x=>store.put({
      id:x.id,blob:x.file,name:x.name,type:x.type,
      width:x.width||null,height:x.height||null
    }));
    await waitTransaction(tx);
  }
  async function deleteFiles(ids) {
    if(!ids.length)return;
    const data=await db(),tx=data.transaction("files","readwrite");
    ids.forEach(x=>tx.objectStore("files").delete(x));
    await waitTransaction(tx);
  }
  async function clearDb() {
    const data=await db(),tx=data.transaction(["files","meta"],"readwrite");
    tx.objectStore("files").clear(); tx.objectStore("meta").clear();
    await waitTransaction(tx);
  }

  async function measure(file) {
    const bmp=await createImageBitmap(file);
    const dimensions={width:bmp.width,height:bmp.height};
    bmp.close(); return dimensions;
  }
  function labelFromFilename(name) {
    const stem=String(name||"").replace(/\.[^.]+$/,"").normalize("NFC").trim();
    return /^\d+$/.test(stem) ? "" : stem.slice(0,50);
  }
  function suitable(file) {
    return file && (file.type.startsWith("image/") || /\.(png|jpe?g|webp)$/i.test(file.name));
  }
  async function setBase(file,store=true) {
    if(!suitable(file)){notify("PNG, JPG, WEBP 이미지만 지원합니다.",true);return;}
    let dimensions;
    try {dimensions=await measure(file);}catch(e){notify("기본 이미지를 읽지 못했습니다.",true);return;}
    const oldId=state.base?.id;
    if(state.base?.url) URL.revokeObjectURL(state.base.url);
    const entry={id:id(),name:file.name,type:file.type||"image/png",file,...dimensions};
    entry.url=URL.createObjectURL(file);
    state.base=entry; state.sourceSize={...dimensions};
    $("baseFileName").textContent=file.name;
    await loadBaseImage();
    clearThumbs();render();
    if(store) {
      try {await putFiles([entry]); if(oldId)await deleteFiles([oldId]); scheduleSave();}
      catch(e){notify("기기 자동저장에 실패했습니다. 프로젝트 파일로 저장해 주세요.",true);}
    }
    notify("기본 스탠딩이 등록되었습니다. 얼굴 영역을 지정해 보세요.");
  }
  function loadBaseImage() {
    return new Promise(resolve=>{
      if(!state.base){baseImage=null;drawCrop();resolve();return;}
      const img=new Image();
      img.onload=()=>{baseImage=img;drawCrop();drawSample();resolve();};
      img.onerror=()=>{baseImage=null;drawCrop();resolve();};
      img.src=state.base.url;
    });
  }
  async function addFaces(files) {
    const selections=[...files].filter(suitable).sort(naturalSort);
    if(!selections.length){notify("추가할 이미지가 없습니다.",true);return;}
    const previous=new Set(state.items.map(x=>x.name+"|"+x.file.size+"|"+(x.file.lastModified||0)));
    const incoming=selections.filter(f=>!previous.has(f.name+"|"+f.size+"|"+(f.lastModified||0)));
    if(!incoming.length){notify("선택한 이미지가 모두 이미 등록되어 있습니다.");return;}
    if(!state.sourceSize) {
      try{state.sourceSize=await measure(incoming[0]);}
      catch(e){notify("이미지를 읽을 수 없습니다.",true);return;}
    }
    const additions=incoming.map(f=>({
      id:id(),name:f.name,type:f.type||"image/png",file:f,
      label:labelFromFilename(f.name),thumb:null
    }));
    state.items.push(...additions);
    render();
    try{await putFiles(additions);scheduleSave();}
    catch(e){notify("자동저장 공간이 부족할 수 있습니다. 프로젝트 파일로 저장해 주세요.",true);}
    notify(additions.length+"개 포트레이트를 추가했습니다.");
  }
  function cropPixels(width,height) {
    const c=state.crop;
    const x=clamp(Math.round(c.x*width),0,width-1);
    const y=clamp(Math.round(c.y*height),0,height-1);
    const w=clamp(Math.round(c.w*width),1,width-x);
    const h=clamp(Math.round(c.h*height),1,height-y);
    return {x,y,w,h};
  }
  async function createCroppedBitmap(file,dimensions,maxSide=0) {
    const s=dimensions||state.sourceSize||await measure(file);
    const c=cropPixels(s.width,s.height);
    const scale=maxSide?Math.min(1,maxSide/Math.max(c.w,c.h)):1;
    return createImageBitmap(file,c.x,c.y,c.w,c.h,scale<1?{resizeWidth:Math.max(1,Math.round(c.w*scale)),resizeHeight:Math.max(1,Math.round(c.h*scale)),resizeQuality:"high"}:{});
  }
  function drawContained(ctx,image,x,y,w,h) {
    const iw=image.width||image.naturalWidth,ih=image.height||image.naturalHeight;
    if(!(iw>0&&ih>0))return;
    const scale=Math.min(w/iw,h/ih);
    const dw=iw*scale,dh=ih*scale;
    ctx.drawImage(image,x+(w-dw)/2,y+(h-dh)/2,dw,dh);
  }
  function releaseThumb(item){if(item.thumb)URL.revokeObjectURL(item.thumb);item.thumb=null;}
  function clearThumbs(){++thumbnailVersion;clearTimeout(thumbnailTimer);state.items.forEach(releaseThumb);}
  function queueThumbnails(invalidate=false){
    if(invalidate){clearThumbs();renderCards();renderPreview();}
    clearTimeout(thumbnailTimer);
    const version=++thumbnailVersion;
    const entries=[...new Map([...onPage(),...state.items.slice(editPage*EDIT_SIZE,(editPage+1)*EDIT_SIZE)].map(x=>[x.id,x])).values()];
    const ids=new Set(entries.map(x=>x.id));
    state.items.forEach(x=>{if(x.thumb&&!ids.has(x.id))releaseThumb(x);});
    thumbnailTimer=setTimeout(()=>generateThumbnails(version,entries),100);
  }
  async function generateThumbnails(version,entries){
    const canvas=document.createElement("canvas"),ctx=canvas.getContext("2d");
    try{
      for(let i=0;i<entries.length;i++){
        const item=entries[i];
        if(version!==thumbnailVersion)return;
        while(busy){await sleepFrame();if(version!==thumbnailVersion)return;}
        if(!item.thumb){
          let bmp;
          try{
            bmp=await createCroppedBitmap(item.file,null,360);
            if(version!==thumbnailVersion)return;
            canvas.width=bmp.width;canvas.height=bmp.height;ctx.drawImage(bmp,0,0);
            const blob=await new Promise(resolve=>canvas.toBlob(resolve,"image/png"));
            if(version!==thumbnailVersion)return;
            if(blob)item.thumb=URL.createObjectURL(blob);
          }catch(e){console.warn("Thumbnail failed",item.name,e);}
          finally{bmp?.close();}
        }
        if(version!==thumbnailVersion)return;
        if(item.thumb)for(const host of [$("cards"),$("pagePreview")]){
          const target=host.querySelector('[data-id="'+CSS.escape(item.id)+'"]');
          const art=target?.querySelector(".expression-art")||target;
          if(!art)continue;
          let img=art.querySelector("img");
          if(!img){art.querySelector(".thumb-placeholder")?.remove();img=document.createElement("img");img.alt=item.label||item.name;img.decoding="async";art.prepend(img);}
          img.src=item.thumb;
        }
        if(i%4===3||i===entries.length-1){$("cropStatus").textContent="현재 화면 · "+(i+1)+" / "+entries.length;await sleepFrame();}
      }
    }finally{canvas.width=canvas.height=1;}
  }
  function updateCrop(c) {
    const x=clamp(Number(c.x)||0,0,.99);
    const y=clamp(Number(c.y)||0,0,.99);
    const w=clamp(Number(c.w)||0,.01,1-x);
    const h=clamp(Number(c.h)||0,.01,1-y);
    state.crop={x,y,w,h};
    setCropInputs(); drawCrop(); drawSample(); queueThumbnails(true); scheduleSave();
  }
  function setCropInputs(){
    const c=state.crop;
    [["cropX",c.x],["cropY",c.y],["cropW",c.w],["cropH",c.h]].forEach(([key,val])=>{
      $(key).value=Math.round(val*100);
    });
  }
  function drawCrop() {
    const cvs=$("cropCanvas"),ctx=cvs.getContext("2d"),w=cvs.width,h=cvs.height;
    ctx.clearRect(0,0,w,h);
    $("cropEmpty").hidden=!!baseImage;
    if(!baseImage){cropBounds=null;return;}
    const scale=Math.min((w-20)/baseImage.naturalWidth,(h-20)/baseImage.naturalHeight);
    const iw=baseImage.naturalWidth*scale,ih=baseImage.naturalHeight*scale;
    const ox=(w-iw)/2,oy=(h-ih)/2;
    cropBounds={x:ox,y:oy,w:iw,h:ih};
    ctx.drawImage(baseImage,ox,oy,iw,ih);
    const c=cropDrag ? rectFromDrag(cropDrag) : state.crop;
    const rx=ox+c.x*iw,ry=oy+c.y*ih,rw=c.w*iw,rh=c.h*ih;
    ctx.fillStyle="rgba(17,21,28,.45)";
    ctx.fillRect(ox,oy,iw,Math.max(0,ry-oy));
    ctx.fillRect(ox,ry,Math.max(0,rx-ox),rh);
    ctx.fillRect(rx+rw,ry,Math.max(0,ox+iw-rx-rw),rh);
    ctx.fillRect(ox,ry+rh,iw,Math.max(0,oy+ih-ry-rh));
    ctx.strokeStyle="#f7db9b";ctx.lineWidth=3;
    ctx.strokeRect(rx,ry,rw,rh);
    ctx.lineWidth=1;ctx.strokeStyle="rgba(255,255,255,.8)";
    ctx.strokeRect(rx+4,ry+4,Math.max(0,rw-8),Math.max(0,rh-8));
  }
  function drawSample() {
    const canvas=$("sampleCanvas"),ctx=canvas.getContext("2d");
    ctx.clearRect(0,0,canvas.width,canvas.height);
    if(!baseImage)return;
    const crop=cropPixels(baseImage.naturalWidth,baseImage.naturalHeight);
    const scale=Math.min(116/crop.w,116/crop.h);
    const w=crop.w*scale,h=crop.h*scale;
    ctx.drawImage(baseImage,crop.x,crop.y,crop.w,crop.h,(120-w)/2,(120-h)/2,w,h);
  }
  function rectFromDrag(d){
    return {x:Math.min(d.x,d.x2),y:Math.min(d.y,d.y2),w:Math.abs(d.x2-d.x),h:Math.abs(d.y2-d.y)};
  }
  function toCropPoint(e){
    const c=$("cropCanvas"),rect=c.getBoundingClientRect();
    const px=(e.clientX-rect.left)*(c.width/rect.width),py=(e.clientY-rect.top)*(c.height/rect.height);
    if(!cropBounds)return null;
    return {x:clamp((px-cropBounds.x)/cropBounds.w,0,1),y:clamp((py-cropBounds.y)/cropBounds.h,0,1)};
  }
  function bindCrop(){
    const cvs=$("cropCanvas");
    cvs.addEventListener("pointerdown",e=>{
      if(!baseImage)return;
      const p=toCropPoint(e);if(!p)return;
      cropDrag={x:p.x,y:p.y,x2:p.x,y2:p.y};
      cvs.setPointerCapture(e.pointerId);
    });
    cvs.addEventListener("pointermove",e=>{
      if(!cropDrag)return;
      const p=toCropPoint(e);if(!p)return;
      cropDrag.x2=p.x;cropDrag.y2=p.y;drawCrop();
    });
    const complete=e=>{
      if(!cropDrag)return;
      const p=toCropPoint(e);
      if(p){cropDrag.x2=p.x;cropDrag.y2=p.y;}
      const rect=rectFromDrag(cropDrag);cropDrag=null;
      if(rect.w>=.015&&rect.h>=.015)updateCrop(rect);
      else drawCrop();
    };
    cvs.addEventListener("pointerup",complete);
    cvs.addEventListener("pointercancel",()=>{cropDrag=null;drawCrop();});
    ["cropX","cropY","cropW","cropH"].forEach(id=>{
      $(id).addEventListener("change",()=>{
        updateCrop({x:Number($("cropX").value)/100,y:Number($("cropY").value)/100,
          w:Number($("cropW").value)/100,h:Number($("cropH").value)/100});
      });
    });
    $("resetCrop").addEventListener("click",()=>updateCrop(DEFAULT_CROP));
  }

  const pages=()=>Math.max(1,Math.ceil(state.items.length/state.pageSize));
  const onPage=()=>state.items.slice(state.page*state.pageSize,(state.page+1)*state.pageSize);
  function renderCounts() {
    $("faceCount").textContent=state.items.length+"장";
    $("pageNumber").textContent=formatNumber(state.page+1)+" / "+formatNumber(pages());
    $("pageDescription").textContent=state.items.length?state.items.length+"개 표정 · 페이지당 "+state.pageSize+"개":"이미지를 추가하면 도감이 만들어집니다.";
    $("prevPage").disabled=state.page===0;
    $("nextPage").disabled=state.page>=pages()-1;
    $("downloadPage").disabled=busy||!state.items.length;
    $("downloadAll").disabled=busy||!state.items.length;
  }
  function node(tag,className,text) {
    const el=document.createElement(tag);
    if(className)el.className=className;
    if(text!==undefined)el.textContent=text;
    return el;
  }
  function pageLayout(pageIndex){
    const [w,h]=state.format==="a4"?[3508,2480]:[2560,1440];
    const list=state.items.slice(pageIndex*state.pageSize,(pageIndex+1)*state.pageSize);
    const showStanding=!!state.base&&state.showStanding&&(state.repeatStanding||pageIndex===0);
    const m=w*.018,y=h*.065,gap=w*.004,standingW=showStanding?w*.20:0;
    const x=m+(showStanding?standingW+gap:0),gridH=h-y-h*.018;
    const cols=state.columns,rows=Math.max(1,Math.ceil(state.pageSize/cols));
    const cw=(w-m-x-gap*(cols-1))/cols,ch=(gridH-gap*(rows-1))/rows;
    return {w,h,m,y,gap,x,standingW,gridH,cw,ch,cols,font:Math.max(10,Math.min(cw*.09,ch*.12,28)),list,showStanding};
  }
  function position(el,x,y,w,h,g){
    Object.assign(el.style,{left:(x/g.w*100)+"%",top:(y/g.h*100)+"%",width:(w/g.w*100)+"%",height:(h/g.h*100)+"%"});
  }
  function renderPreview(){
    const host=$("pagePreview"),g=pageLayout(state.page);
    host.classList.toggle("a4",state.format==="a4");host.replaceChildren();
    if(!state.base&&!state.items.length){const empty=node("div","poster-empty");empty.append(node("strong",null,"이미지를 추가해 주세요"));host.append(empty);return;}
    const poster=node("div","poster"),header=node("div","poster-top");
    header.append(node("div","poster-title",state.title||"새 캐릭터"),node("span","poster-page",formatNumber(state.page+1)+" / "+formatNumber(pages())));
    position(header,g.m,0,g.w-g.m*2,g.y,g);poster.append(header);
    if(g.showStanding){
      const standing=node("div","poster-standing");position(standing,g.m,g.y,g.standingW,g.gridH,g);
      const img=document.createElement("img");img.src=state.base.url;img.alt="기본 전신 스탠딩";standing.append(img);poster.append(standing);
    }
    g.list.forEach((item,i)=>{
      const chip=node("div","face-chip");chip.dataset.id=item.id;
      position(chip,g.x+(i%g.cols)*(g.cw+g.gap),g.y+Math.floor(i/g.cols)*(g.ch+g.gap),g.cw,g.ch,g);
      if(item.thumb){const img=document.createElement("img");img.src=item.thumb;img.alt=item.label||item.name;img.decoding="async";chip.append(img);}
      else chip.append(node("span","thumb-placeholder","…"));
      const label=node("span","face-label",item.label.trim()||formatNumber(state.page*state.pageSize+i+1));
      label.style.fontSize=(g.font/g.w*100)+"cqw";chip.append(label);poster.append(chip);
    });
    host.append(poster);
  }
  function renderCards() {
    const host=$("cards");host.replaceChildren();
    const total=Math.max(1,Math.ceil(state.items.length/EDIT_SIZE));editPage=clamp(editPage,0,total-1);
    $("editNumber").textContent=(editPage+1)+" / "+total;$("editPrev").disabled=editPage===0;$("editNext").disabled=editPage>=total-1;
    if(!state.items.length){
      const empty=node("div","empty-state");
      empty.append(node("span","empty-symbol","✳"),node("strong",null,"아직 등록된 표정이 없습니다."),
        node("p",null,"표정 스탠딩 여러 장을 한 번에 추가해 주세요."));
      host.append(empty);return;
    }
    state.items.slice(editPage*EDIT_SIZE,(editPage+1)*EDIT_SIZE).forEach((item,localIndex)=>{const index=editPage*EDIT_SIZE+localIndex;
      const card=node("article","expression-card");
      card.dataset.id=item.id;
      const art=node("div","expression-art");
      if(item.thumb) {
        const img=document.createElement("img");img.src=item.thumb;img.alt=item.label||"표정 미리보기";img.loading="lazy";img.decoding="async";art.append(img);
      } else art.append(node("span","thumb-placeholder muted","얼굴 추출 중…"));
      art.append(node("span","card-index",formatNumber(index+1)));
      const actions=node("div","card-actions");
      const grab=node("button","tiny-btn","⠿");grab.type="button";grab.draggable=true;grab.title="잡고 끌어 순서 변경";grab.setAttribute("aria-label","순서 드래그");
      grab.addEventListener("dragstart",e=>{movingId=item.id;e.dataTransfer.effectAllowed="move";e.dataTransfer.setData("text/plain",item.id);card.classList.add("dragging");});
      grab.addEventListener("dragend",()=>{movingId=null;document.querySelectorAll(".drag-target,.dragging").forEach(el=>el.classList.remove("drag-target","dragging"));});
      actions.append(grab);
      const up=node("button","tiny-btn","↑");up.type="button";up.title="앞으로";up.disabled=index===0;
      up.addEventListener("click",()=>moveItem(index,index-1));
      const down=node("button","tiny-btn","↓");down.type="button";down.title="뒤로";down.disabled=index===state.items.length-1;
      down.addEventListener("click",()=>moveItem(index,index+1));
      const remove=node("button","tiny-btn delete","×");remove.type="button";remove.title="표정 삭제";remove.setAttribute("aria-label","표정 삭제");
      remove.addEventListener("click",()=>removeItem(item.id));
      actions.append(up,down,remove);art.append(actions);
      const body=node("div","card-body");
      const input=document.createElement("input");
      input.className="name-input";input.type="text";input.placeholder="표정 이름 입력";input.maxLength=50;input.value=item.label||"";
      input.setAttribute("aria-label",item.name+"의 표정 이름");
      input.addEventListener("input",()=>{item.label=input.value;renderPreview();scheduleSave();});
      const source=document.createElement("input");
      source.className="name-input";source.type="text";source.value=item.name;
      source.title="파일명 수정 (원본 파일은 변경하지 않음)";
      source.setAttribute("aria-label","등록 파일명 수정");
      source.addEventListener("change",async()=>{
        const next=source.value.trim();if(!next){source.value=item.name;return;}
        const oldLabel=labelFromFilename(item.name);
        if(!item.label||item.label===oldLabel)item.label=labelFromFilename(next);
        item.name=next;
        renderCards();renderPreview();queueThumbnails();scheduleSave();
        try{await putFiles([item]);}catch(e){notify("파일명 자동저장 실패",true);}
      });
      body.append(input,source);
      card.append(art,body);
      card.addEventListener("dragover",e=>{if(!movingId)return;e.preventDefault();e.dataTransfer.dropEffect="move";card.classList.add("drag-target");});
      card.addEventListener("dragleave",()=>card.classList.remove("drag-target"));
      card.addEventListener("drop",e=>{
        e.preventDefault();card.classList.remove("drag-target");
        if(!movingId)return;
        const from=state.items.findIndex(x=>x.id===movingId);
        const to=state.items.findIndex(x=>x.id===item.id);
        if(from>=0&&to>=0&&from!==to)moveItem(from,to);
        movingId=null;
      });
      host.append(card);
    });
  }
  function render(){
    state.page=clamp(state.page,0,pages()-1);
    $("projectTitle").value=state.title;
    $("pageSize").value=String(state.pageSize);
    $("columns").value=String(state.columns);
    $("format").value=state.format;
    $("showStanding").checked=state.showStanding;
    $("repeatStanding").checked=state.repeatStanding;$("repeatStanding").disabled=!state.showStanding;
    $("baseFileName").textContent=state.base?.name||"클릭 또는 파일을 끌어다 놓기";
    setCropInputs();renderCounts();renderCards();renderPreview();drawCrop();drawSample();queueThumbnails();
  }
  function moveItem(from,to){
    if(from===to||from<0||to<0||to>=state.items.length)return;
    const [entry]=state.items.splice(from,1);
    state.items.splice(to,0,entry);
    editPage=Math.floor(to/EDIT_SIZE);renderCounts();renderCards();renderPreview();queueThumbnails();scheduleSave();
  }
  async function removeItem(itemId){
    const item=state.items.find(x=>x.id===itemId);if(item)releaseThumb(item);++thumbnailVersion;clearTimeout(thumbnailTimer);
    state.items=state.items.filter(x=>x.id!==itemId);
    try{await deleteFiles([itemId]);}catch(e){console.warn(e);}
    render();scheduleSave();
  }
  function updateOptions(){
    state.pageSize=Number($("pageSize").value);
    state.columns=Number($("columns").value);
    state.format=$("format").value;
    state.showStanding=$("showStanding").checked;
    state.repeatStanding=$("repeatStanding").checked;$("repeatStanding").disabled=!state.showStanding;
    state.page=clamp(state.page,0,pages()-1);
    renderCounts();renderPreview();queueThumbnails();scheduleSave();
  }

  async function drawPage(pageIndex){
    const g=pageLayout(pageIndex),{w,h}=g,canvas=document.createElement("canvas");
    canvas.width=w;canvas.height=h;const ctx=canvas.getContext("2d",{alpha:false});
    try{
      ctx.fillStyle="#fff";ctx.fillRect(0,0,w,h);
      ctx.fillStyle="#242424";ctx.font="600 "+Math.round(h*.027)+"px sans-serif";ctx.textBaseline="middle";ctx.textAlign="left";
      ctx.fillText(state.title||"새 캐릭터",g.m,g.y*.5,w*.78);
      ctx.font="400 "+Math.round(h*.017)+"px sans-serif";ctx.textAlign="right";
      ctx.fillText(formatNumber(pageIndex+1)+" / "+formatNumber(pages()),w-g.m,g.y*.5);
      if(g.showStanding){let bmp;try{bmp=await createImageBitmap(state.base.file);drawContained(ctx,bmp,g.m,g.y,g.standingW,g.gridH);}finally{bmp?.close();}}
      for(let i=0;i<g.list.length;i++){
        const item=g.list[i],x=g.x+i%g.cols*(g.cw+g.gap),y=g.y+Math.floor(i/g.cols)*(g.ch+g.gap);
        let bmp;try{bmp=await createCroppedBitmap(item.file,null,Math.ceil(Math.max(g.cw,g.ch)));drawContained(ctx,bmp,x,y,g.cw,g.ch);}
        catch(e){throw new Error(item.name+" 이미지 내보내기 실패");}finally{bmp?.close();}
        const label=item.label.trim()||formatNumber(pageIndex*state.pageSize+i+1),pad=g.font*.22,max=g.cw-pad*4;
        ctx.font="600 "+Math.round(g.font)+"px sans-serif";ctx.textAlign="left";ctx.textBaseline="top";
        let shown=label;if(ctx.measureText(shown).width>max){const chars=Array.from(label);while(chars.length&&ctx.measureText(chars.join("")+"…").width>max)chars.pop();shown=chars.join("")+"…";}
        ctx.fillStyle="#fff";ctx.fillRect(x+pad,y+pad,Math.min(g.cw-pad*2,ctx.measureText(shown).width+pad*2),g.font+pad*2);
        ctx.fillStyle="#242424";ctx.fillText(shown,x+pad*2,y+pad*2,max);
        if(i%4===3)await sleepFrame();
      }
      return await new Promise((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(new Error("PNG를 만들지 못했습니다.")),"image/png"));
    }finally{canvas.width=canvas.height=1;}
  }
  function download(blob,name){
    const url=URL.createObjectURL(blob);
    const a=document.createElement("a");a.href=url;a.download=name;
    document.body.append(a);a.click();a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),60000);
  }
  async function crc32(blob){
    let c=-1;
    for(let offset=0;offset<blob.size;offset+=1048576){
      const bytes=new Uint8Array(await blob.slice(offset,offset+1048576).arrayBuffer());
      for(let i=0;i<bytes.length;i++)c=(c>>>8)^CRC_TABLE[(c^bytes[i])&255];
      await sleepFrame();
    }
    return (c^-1)>>>0;
  }
  const CRC_TABLE=(()=>{
    const table=new Uint32Array(256);
    for(let n=0;n<256;n++){
      let c=n;
      for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;
      table[n]=c>>>0;
    }
    return table;
  })();
  async function zipFiles(files){
    if(files.length>65535||files.reduce((n,f)=>n+f.blob.size+512,22)>=0xffffffff)throw new Error("ZIP 용량 제한을 초과했습니다. 페이지별 PNG를 이용해 주세요.");
    const local=[],central=[];let offset=0,centralSize=0;
    for(const file of files){
      const name=encoder.encode(file.name),data=file.blob,crc=await crc32(data);
      const header=new Uint8Array(30+name.length),h=new DataView(header.buffer);
      h.setUint32(0,0x04034b50,true);h.setUint16(4,20,true);
      h.setUint16(6,0x0800,true);h.setUint16(8,0,true);
      h.setUint32(14,crc,true);h.setUint32(18,data.size,true);h.setUint32(22,data.size,true);
      h.setUint16(26,name.length,true);header.set(name,30);
      local.push(header,data);
      const record=new Uint8Array(46+name.length),r=new DataView(record.buffer);
      r.setUint32(0,0x02014b50,true);r.setUint16(4,20,true);r.setUint16(6,20,true);
      r.setUint16(8,0x0800,true);r.setUint16(10,0,true);
      r.setUint32(16,crc,true);r.setUint32(20,data.size,true);r.setUint32(24,data.size,true);
      r.setUint16(28,name.length,true);r.setUint32(42,offset,true);
      record.set(name,46);central.push(record);
      offset+=header.length+data.size;centralSize+=record.length;
    }
    const end=new Uint8Array(22),dv=new DataView(end.buffer);
    dv.setUint32(0,0x06054b50,true);
    dv.setUint16(8,files.length,true);dv.setUint16(10,files.length,true);
    dv.setUint32(12,centralSize,true);dv.setUint32(16,offset,true);
    return new Blob([...local,...central,end],{type:"application/zip"});
  }
  async function withBusy(fn){
    if(busy)return;busy=true;renderCounts();document.querySelector(".shell").inert=true;document.querySelector(".topbar").inert=true;
    try{await fn();}
    catch(e){console.error(e);notify("작업 중 오류가 발생했습니다: "+e.message,true);}
    finally{busy=false;document.querySelector(".shell").inert=false;document.querySelector(".topbar").inert=false;renderCounts();}
  }
  async function downloadCurrent() {
    if(!state.items.length)return notify("표정 이미지를 먼저 추가해 주세요.",true);
    await withBusy(async()=>{
      notify("현재 페이지를 PNG로 만들고 있습니다.");
      const blob=await drawPage(state.page);
      download(blob,filename(state.title)+"_"+formatNumber(state.page+1)+".png");
      notify("PNG를 저장했습니다.");
    });
  }
  async function downloadAll() {
    if(!state.items.length)return notify("표정 이미지를 먼저 추가해 주세요.",true);
    await withBusy(async()=>{
      const files=[];
      for(let p=0;p<pages();p++){
        notify("전체 도감 제작 중 · "+(p+1)+" / "+pages()+"페이지");
        const png=await drawPage(p);
        files.push({name:filename(state.title)+"_"+formatNumber(p+1)+".png",blob:png});
        await sleepFrame();
      }
      notify("ZIP 파일 정리 중…");const zipped=await zipFiles(files);
      download(zipped,filename(state.title)+"_ATLAS.zip");
      notify("총 "+files.length+"페이지를 ZIP으로 저장했습니다.");
    });
  }

  async function exportProject(){
    await withBusy(async()=>{
      const entries=[];
      if(state.base)entries.push({...state.base,role:"base",label:""});
      state.items.forEach(x=>entries.push({...x,role:"expression"}));
      const manifest={
        version:1,meta:serialMeta(),
        files:entries.map(x=>({
          id:x.id,role:x.role,name:x.name,type:x.type,size:x.file.size,
          width:x.width||null,height:x.height||null,label:x.label||""
        }))
      };
      const metaBytes=encoder.encode(JSON.stringify(manifest));
      const length=new Uint8Array(4);new DataView(length.buffer).setUint32(0,metaBytes.length,true);
      const data=new Blob([encoder.encode(MAGIC),length,metaBytes,...entries.map(x=>x.file)],{type:"application/octet-stream"});
      download(data,filename(state.title)+".patlas");
      notify("이미지까지 포함된 프로젝트 파일을 저장했습니다.");
    });
  }
  async function importProject(file){
    await withBusy(async()=>{
      const head=await file.slice(0,12).arrayBuffer();
      if(head.byteLength!==12||decoder.decode(new Uint8Array(head,0,8))!==MAGIC)
        throw new Error("PORTRAIT ATLAS 프로젝트 파일이 아닙니다.");
      const len=new DataView(head).getUint32(8,true);
      if(len>2000000||len===0)throw new Error("프로젝트 정보가 올바르지 않습니다.");
      const manifest=JSON.parse(await file.slice(12,12+len).text());
      if(manifest.version!==1||!Array.isArray(manifest.files))throw new Error("지원하지 않는 프로젝트 버전입니다.");
      let offset=12+len;
      const entries=[];
      for(const entry of manifest.files){
        if(!Number.isSafeInteger(entry.size)||entry.size<0||offset+entry.size>file.size)throw new Error("이미지 데이터가 손상되었습니다.");
        const blob=file.slice(offset,offset+entry.size,entry.type||"application/octet-stream");
        entries.push({id:entry.id||id(),name:entry.name||"image.png",type:entry.type||"image/png",
          file:blob,width:entry.width,height:entry.height,label:String(entry.label||"").trim()?entry.label:labelFromFilename(entry.name),role:entry.role});
        offset+=entry.size;
      }
      if(state.base?.url)URL.revokeObjectURL(state.base.url);
      clearThumbs();editPage=0;state.base=null;state.items=[];
      const meta=manifest.meta||{};
      Object.assign(state,{
        title:String(meta.title||"새 캐릭터"),
        crop:meta.crop||{...DEFAULT_CROP},
        pageSize:[12,20,30,40,48,64,80,96].includes(meta.pageSize)?meta.pageSize:48,
        columns:[4,5,6,8,10,12].includes(meta.columns)?meta.columns:8,
        format:meta.format==="wide"?"wide":"a4",theme:"light",
        repeatStanding:meta.repeatStanding===true, showStanding:meta.showStanding===true,
        page:Math.max(0,Number(meta.page)||0),sourceSize:meta.sourceSize||null
      });
      for(const entry of entries) {
        if(entry.role==="base"&&!state.base){
          entry.url=URL.createObjectURL(entry.file);state.base=entry;
        }else if(entry.role==="expression")state.items.push(entry);
      }
      if(state.base&&!state.sourceSize)state.sourceSize={width:state.base.width,height:state.base.height};
      await loadBaseImage();render();
      try{await clearDb();await putFiles(entries);await saveMeta();}
      catch(e){notify("파일은 열렸지만 브라우저 자동저장에 실패했습니다.",true);return;}
      notify("프로젝트 "+state.items.length+"개 표정을 복원했습니다.");
    });
  }
  async function loadSaved(){
    try{
      const data=await db();
      const tx=data.transaction(["meta","files"],"readonly");
      const metaPromise=requestResult(tx.objectStore("meta").get("active"));
      const filesPromise=requestResult(tx.objectStore("files").getAll());
      const [stored,entries]=await Promise.all([metaPromise,filesPromise]);
      if(!stored||!stored.value)return;
      const s=stored.value,map=new Map(entries.map(x=>[x.id,x]));
      Object.assign(state,{
        title:s.title||"새 캐릭터",
        crop:s.crop||{...DEFAULT_CROP},
        pageSize:[12,20,30,40,48,64,80,96].includes(s.pageSize)?s.pageSize:48,
        columns:[4,5,6,8,10,12].includes(s.columns)?s.columns:8,
        format:s.format==="wide"?"wide":"a4",
        theme:"light",
        repeatStanding:s.repeatStanding===true, showStanding:s.showStanding===true,
        page:s.page||0,sourceSize:s.sourceSize||null
      });
      const base=s.baseId?map.get(s.baseId):null;
      if(base){state.base={...base,file:base.blob,url:URL.createObjectURL(base.blob)};delete state.base.blob;}
      state.items=(s.items||[]).map(x=>{
        const f=map.get(x.id);
        return f?{...f,file:f.blob,label:String(x.label||"").trim()?x.label:labelFromFilename(f.name),thumb:null}:null;
      }).filter(Boolean);
      if(state.base||state.items.length){
        await loadBaseImage();render();
        notify("이전 작업을 복원했습니다.");
      }
    }catch(e){console.warn("Could not restore browser workspace",e);}
  }
  async function resetProject(){
    if((state.base||state.items.length)&&!confirm("현재 작업을 초기화할까요? 먼저 .patlas 프로젝트로 저장해 두는 것을 권장합니다."))return;
    clearThumbs();editPage=0;clearTimeout(saveTimer);
    if(state.base?.url)URL.revokeObjectURL(state.base.url);
    state.base=null;state.items=[];state.title="새 캐릭터";state.crop={...DEFAULT_CROP};
    state.sourceSize=null;state.page=0;state.pageSize=48;state.columns=8;
    state.format="a4";state.theme="light";state.repeatStanding=false;state.showStanding=false;
    baseImage=null;$("cropStatus").textContent="";
    try{await clearDb();}catch(e){console.warn(e);}
    render();notify("새 프로젝트를 시작했습니다.");
  }
  function attachDrop(labelId,inputId,handler){
    const target=$(labelId),input=$(inputId);
    input.addEventListener("change",async()=>{
      if(input.files?.length)await handler([...input.files]);
      input.value="";
    });
    target.addEventListener("dragover",e=>{e.preventDefault();target.classList.add("dragover");});
    target.addEventListener("dragleave",()=>target.classList.remove("dragover"));
    target.addEventListener("drop",async e=>{
      e.preventDefault();target.classList.remove("dragover");
      if(e.dataTransfer.files?.length)await handler([...e.dataTransfer.files]);
    });
  }
  function init(){
    bindCrop();
    const toolbar=node("div","panel");
    const find=document.createElement("input");find.className="text-input";find.placeholder="찾을 문자열 (캐릭터 이름)";
    const replacement=document.createElement("input");replacement.className="text-input";replacement.value="@";replacement.placeholder="바꿀 문자열";
    const preview=node("p","muted caption","찾을 문자열을 입력하세요.");
    const apply=node("button","btn outline","전체 표정명 치환");apply.type="button";
    const fill=node("button","btn subtle","빈 표정명에 파일명 적용");fill.type="button";
    const changes=()=>{const key=find.value.normalize("NFC");return key?state.items.map(item=>{const before=item.label||labelFromFilename(item.name);return {item,before,after:before.normalize("NFC").split(key).join(replacement.value).slice(0,50)};}).filter(x=>x.before!==x.after):[];};
    const refresh=()=>{const rows=changes();preview.textContent=rows.length?rows.length+"개 변경: "+rows.slice(0,3).map(x=>x.before+" → "+x.after).join(" / "):"변경할 표정명이 없습니다.";};
    find.addEventListener("input",refresh);replacement.addEventListener("input",refresh);
    apply.addEventListener("click",()=>{const rows=changes();if(!rows.length){refresh();return;}if(!confirm(rows.length+"개 표정명을 변경할까요?"))return;rows.forEach(x=>x.item.label=x.after);renderCards();renderPreview();queueThumbnails();scheduleSave();refresh();notify(rows.length+"개 표정명을 변경했습니다.");});
    fill.addEventListener("click",()=>{let count=0;state.items.forEach(item=>{if(!String(item.label||"").trim()&&labelFromFilename(item.name)){item.label=labelFromFilename(item.name);count++;}});renderCards();renderPreview();queueThumbnails();scheduleSave();refresh();notify(count+"개 표정명을 채웠습니다.");});
    const overwrite=node("button","btn outline","전체 표정명을 파일명으로 변경");overwrite.type="button";
    overwrite.addEventListener("click",()=>{const rows=state.items.filter(item=>labelFromFilename(item.name)&&item.label!==labelFromFilename(item.name));if(!rows.length){notify("변경할 정상 파일명이 없습니다.");return;}if(!confirm(rows.length+"개 표정명을 파일명으로 변경할까요?"))return;rows.forEach(item=>item.label=labelFromFilename(item.name));renderCards();renderPreview();queueThumbnails();scheduleSave();refresh();notify(rows.length+"개 표정명을 변경했습니다.");});
    toolbar.append(node("strong",null,"표정명 일괄 편집"),find,replacement,preview,apply,fill,overwrite,node("p","muted caption","숫자 파일명은 자동 복원할 수 없습니다. 카드의 두 번째 입력란에서 등록 파일명을 수정하세요."));
    $("cards").before(toolbar);
    attachDrop("baseDrop","baseInput",async files=>setBase(files[0]));
    attachDrop("facesDrop","facesInput",addFaces);
    $("projectTitle").addEventListener("input",e=>{
      state.title=e.target.value;renderPreview();scheduleSave();
    });
    ["pageSize","columns","format","showStanding","repeatStanding"].forEach(key=>$(key).addEventListener("change",updateOptions));
    $("prevPage").addEventListener("click",()=>{state.page=Math.max(0,state.page-1);renderCounts();renderPreview();queueThumbnails();scheduleSave();});
    $("nextPage").addEventListener("click",()=>{state.page=Math.min(pages()-1,state.page+1);renderCounts();renderPreview();queueThumbnails();scheduleSave();});
    $("editPrev").addEventListener("click",()=>{editPage--;renderCards();queueThumbnails();});
    $("editNext").addEventListener("click",()=>{editPage++;renderCards();queueThumbnails();});
    $("downloadPage").addEventListener("click",downloadCurrent);
    $("downloadAll").addEventListener("click",downloadAll);
    $("saveProject").addEventListener("click",exportProject);
    $("importProject").addEventListener("click",()=>$("projectInput").click());
    $("projectInput").addEventListener("change",async e=>{
      if(e.target.files?.[0])await importProject(e.target.files[0]);
      e.target.value="";
    });
    $("newProject").addEventListener("click",resetProject);
    $("sortByName").addEventListener("click",()=>{
      state.items.sort(naturalSort);editPage=0;renderCards();renderPreview();queueThumbnails();scheduleSave();notify("파일명순으로 정렬했습니다.");
    });
    $("removeAllFaces").addEventListener("click",async()=>{
      if(!state.items.length)return;
      if(!confirm("등록된 표정 "+state.items.length+"개를 모두 삭제할까요?"))return;
      clearThumbs();editPage=0;
      const ids=state.items.map(x=>x.id);state.items=[];state.page=0;
      try{await deleteFiles(ids);}catch(e){console.warn(e);}
      render();scheduleSave();notify("표정 목록을 비웠습니다.");
    });
    render();loadSaved();
  }
  init();
})();