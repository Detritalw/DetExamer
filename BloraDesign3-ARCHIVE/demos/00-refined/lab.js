/* Offline preview behavior only. No API, auth, storage, remote fonts or service worker. */
(() => {
  'use strict';
  const $ = selector => document.querySelector(selector);
  const $$ = selector => [...document.querySelectorAll(selector)];
  const root = document.documentElement, desktop = $('.lab-desktop');
  if(location.protocol==='file:'){const download=$('.lab-download');download.removeAttribute('href');download.removeAttribute('download');download.textContent='已打开离线样板';}
  const primary = $('.lab-primary-window'), secondary = $('.lab-secondary-window');
  const palettes = {ice:'冰蓝', mineral:'青灰', sand:'暖砂', sage:'苔绿', iris:'雾紫', rose:'烟粉'};
  const scenes = {instances:['实例中心','instances','全部实例'], files:['文件管理器','files','工作室 · 主节点'], settings:['设置','settings','外观与偏好']};
  const apps = [['launcher','应用'],['instances','实例中心'],['files','文件管理器'],['editor','编辑器'],['terminal','终端'],['backups','备份与计划'],['monitor','监控'],['settings','设置'],['tasks','任务中心'],['nodes','节点管理'],['users','用户与权限'],['docker','容器中心'],['system','系统管理']];
  const instances = [
    ['网站服务','工作室','running','生产环境','web'],
    ['后台工作进程','工作室','running','生产环境','worker'],
    ['预览环境','边缘','stopped','开发环境','preview'],
    ['归档服务','边缘','offline','开发环境','worker'],
  ];
  const files = [['▱','website','今天 14:20','—'],['▱','backups','昨天 03:00','—'],['▤','app.config.json','今天 12:36','2.4 KB'],['▤','README.md','10月28日','8.1 KB'],['▤','server.log','今天 15:42','128 KB']];
  const esc = text => String(text).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const image = kind => `<img class="application-art" data-app-icon="${kind}" alt="">`;
  const sceneForApp = id => id === 'instances' || id === 'files' || id === 'settings' ? id : null;
  $('#dock').insertAdjacentHTML('beforeend', apps.slice(0,8).map(([id,name]) => `<button class="dock-item ${['instances','files','terminal'].includes(id)?'running':''}" ${sceneForApp(id)?`data-open-scene="${id}"`:id==='launcher'?'data-launcher':id==='terminal'?'data-secondary':`data-demo-toast="${id==='editor'?'产品使用真实 VS Code；样板只覆盖宿主材质，不仿制编辑器内部。':name+'（示例反馈）'}"`} aria-label="${name}">${image(id)}<span class="dock-tooltip">${name}</span></button>`).join(''));
  $('#launcher-grid').innerHTML = apps.slice(1).map(([id,name]) => `<button ${sceneForApp(id)?`data-open-scene="${id}"`:`data-demo-toast="${name}（示例反馈）"`}>${image(id)}<span>${name}</span></button>`).join('');
  $('#instance-rows').innerHTML = instances.map(([name,node,status,group,tag]) => `<div class="instance-row lab-grid-row" data-name="${name}" data-node="${node}" data-status="${status}" data-group="${group}" data-tag="${tag}"><input type="checkbox" aria-label="选择${name}"><div class="lab-resource-name"><span class="lab-server-icon">▤</span><div><strong>${name}</strong><small>${node} · ${node==='工作室'?'主节点':'测试节点'}</small><small>${status==='offline'?'连接中断 · 保留最近状态':group+' · '+tag}</small></div></div><span class="status-chip ${status==='running'?'running':status==='offline'?'lab-offline':''}">● ${status.toUpperCase()}</span><button class="lab-row-action" ${status==='offline'?'disabled':`data-demo-toast="已打开${name}（示例反馈）"`}>${status==='offline'?'等待连接':'管理实例 ↗'}</button></div>`).join('');
  $('#extra-filters').innerHTML = [['status','状态','全部状态|运行中|已停止|离线'],['group','分组','全部分组|生产环境|开发环境'],['tag','标签','全部标签|web|worker|preview']].map(([id,name,options]) => `<div class="styled-select"><button class="styled-select-trigger" role="combobox" aria-haspopup="listbox" aria-expanded="false" data-filter="${id}" data-options="${options}" aria-label="${name}筛选"><span class="styled-select-value">${options.split('|')[0]}</span><span class="styled-select-chevron"></span></button></div>`).join('');
  $('#file-rows').innerHTML = files.map(([icon,name,date,size],i) => `<div class="file-row lab-file-row ${i===0?'selected':''}" tabindex="0" data-file="${name}" aria-label="${name}"><span>${icon} <b>${name}</b></span><span>${date}</span><span>${size}</span></div>`).join('');
  $('#mixed-checkbox').indeterminate = true;
  let currentScene = 'instances', sidebarFilter = 'all', serial = 0, popupTrigger = null, popupActive = 0, modalReturn = null, modalInert = [];
  const popup = $('#select-popup'), context = $('#context-menu'), dialog = $('#dialog-layer');
  const params = new URLSearchParams(location.search);
  if (['light','dark'].includes(params.get('theme'))) root.dataset.theme = params.get('theme');
  if (Object.hasOwn(palettes,params.get('palette'))) root.dataset.palette = params.get('palette');
  if (['on','off'].includes(params.get('glass'))) root.dataset.translucency = params.get('glass');
  function syncAppearance() {
    $$('[data-theme-choice]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.themeChoice === root.dataset.theme)));
    $$('[data-palette-choice]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.paletteChoice === root.dataset.palette)));
    $('#glass-switch').setAttribute('aria-checked', String(root.dataset.translucency === 'on'));
    $('#glass-switch span').textContent = root.dataset.translucency === 'on' ? '通透开启' : '通透关闭';
    $('#preview-label').textContent = `${palettes[root.dataset.palette]} · ${root.dataset.theme==='dark'?'深色':'浅色'} · ${root.dataset.translucency==='on'?'通透':'实色'}`;
    $$('[data-app-icon]').forEach(img => {img.src = window.BLORA_REFERENCE_ICONS[root.dataset.theme][img.dataset.appIcon] || window.BLORA_REFERENCE_ICONS[root.dataset.theme].launcher;});
    $('[data-palette-select] .styled-select-value').textContent = palettes[root.dataset.palette];
  }
  function setScene(id) {
    if (!Object.hasOwn(scenes,id)) return;
    currentScene = id;
    for (const key of Object.keys(scenes)) $('#scene-'+key).hidden = key!==id;
    $$('[data-scene]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.scene===id)));
    $('#current-app-name').textContent = $('#window-title').textContent = scenes[id][0];
    $('#overview-tab-title').textContent = scenes[id][2];
    $('#main-window-icon').dataset.appIcon = scenes[id][1];
    primary.hidden = false; secondary.hidden = false;
    $('#terminal-specimen').hidden = id!=='instances'; $('#task-specimen').hidden = id==='instances';
    $('#secondary-title').textContent = id==='instances'?'网站服务 · 控制台':'任务中心';
    $('#launcher').hidden = true;
    selectMainTab('overview'); focusWindow(primary); syncAppearance();
  }
  function focusWindow(win) {
    $$('.lab-desktop .app-window').forEach(w => {w.classList.toggle('focused',w===win);w.style.zIndex=w===win?'8':'3';});
  }
  function selectMainTab(id) {
    $$('[data-main-tab]').forEach(b => b.classList.toggle('selected',b.dataset.mainTab===id));
    if(id==='detail'){secondary.hidden=false;focusWindow(secondary);}
  }
  function selection() {
    const visible = $$('#instance-rows>.instance-row:not([hidden]) input');
    const selected = visible.filter(box=>box.checked).length;
    $('#selection-count').textContent = `已选 ${selected} 项`;
    $('#select-all').checked = selected>0 && selected===visible.length;
    $('#select-all').indeterminate = selected>0 && selected<visible.length;
    $('#batch-action').disabled = !selected;
  }
  function applyFilters() {
    const state = {'运行中':'running','已停止':'stopped','离线':'offline'};
    const query = $('#instance-search').value.trim().toLowerCase();
    const filters = Object.fromEntries($$('[data-filter]').map(b=>[b.dataset.filter,b.querySelector('.styled-select-value').textContent]));
    let count=0;
    $$('#instance-rows>.instance-row').forEach(row => {
      const d=row.dataset;
      const show=d.name.toLowerCase().includes(query) && (sidebarFilter==='all'||d.status===sidebarFilter) && (!state[filters.status]||d.status===state[filters.status]) && (filters.node==='全部节点'||d.node===filters.node) && (filters.group==='全部分组'||d.group===filters.group) && (filters.tag==='全部标签'||d.tag===filters.tag);
      row.hidden = !show;if(show)count++;
    });
    $('#instances-empty').hidden=!!count;$('#instance-list').hidden=!count;$('#instance-count').textContent=`${count} 个实例`;
    selection();
  }
  function clearFilters() {
    $('#instance-search').value='';sidebarFilter='all';
    $$('[data-filter]').forEach(b=>b.querySelector('.styled-select-value').textContent=b.dataset.options.split('|')[0]);
    $$('[data-instance-filter]').forEach(b=>b.classList.toggle('selected',b.dataset.instanceFilter==='all'));applyFilters();
  }
  function hideSelect(returnFocus=false) {
    const old=popupTrigger;
    if(old){old.setAttribute('aria-expanded','false');old.removeAttribute('aria-activedescendant');}
    popup.hidden=true;popupTrigger=null;
    if(returnFocus && old?.isConnected) old.focus({preventScroll:true});
  }
  function activeOption(index,direction=1) {
    const options=[...popup.children];
    popupActive=(index+options.length)%options.length;
    for(let skipped=0;options[popupActive].disabled&&skipped<options.length;skipped++)popupActive=(popupActive+direction+options.length)%options.length;
    options.forEach((b,i)=>b.classList.toggle('lab-option-active',i===popupActive));
    popupTrigger?.setAttribute('aria-activedescendant',options[popupActive].id);
    options[popupActive].scrollIntoView({block:'nearest'});
  }
  function chooseOption(label) {
    const trigger=popupTrigger;if(!trigger)return;
    trigger.querySelector('.styled-select-value').textContent=label;
    if(trigger.hasAttribute('data-palette-select')){root.dataset.palette=Object.keys(palettes).find(k=>palettes[k]===label);syncAppearance();}
    hideSelect(true);applyFilters();
  }
  function showSelect(trigger) {
    if(popupTrigger===trigger){hideSelect();return;}
    hideSelect();context.hidden=true;popupTrigger=trigger;
    const labels=trigger.dataset.options.split('|');
    popup.replaceChildren(...labels.map((label,i)=>{const option=document.createElement('button');option.type='button';option.className='styled-select-option';option.id='lab-option-'+i;option.role='option';option.tabIndex=-1;option.disabled=label.includes('不可用');option.setAttribute('aria-selected',String(label===trigger.querySelector('.styled-select-value').textContent));const check=document.createElement('span');check.className='styled-select-check';check.textContent=option.getAttribute('aria-selected')==='true'?'✓':'';const text=document.createElement('span');text.textContent=label;option.append(check,text);option.addEventListener('pointerenter',()=>activeOption(i));option.addEventListener('click',()=>chooseOption(label));return option;}));
    popup.setAttribute('aria-label',trigger.getAttribute('aria-label'));popup.hidden=false;
    trigger.setAttribute('aria-expanded','true');trigger.setAttribute('aria-controls','select-popup');
    const rect=trigger.getBoundingClientRect(),width=Math.min(Math.max(rect.width,170),innerWidth-24);
    popup.style.width=width+'px';popup.style.maxHeight='220px';
    popup.style.left=Math.min(Math.max(12,rect.left),innerWidth-width-12)+'px';
    const height=popup.getBoundingClientRect().height;
    popup.style.top=(rect.bottom+height+10>innerHeight?Math.max(8,rect.top-height-6):rect.bottom+6)+'px';
    activeOption(Math.max(0,labels.indexOf(trigger.querySelector('.styled-select-value').textContent)));
  }
  function toast(message,kind='info') {
    const card=document.createElement('section');card.className='app-toast';card.dataset.kind=kind;card.role=kind==='error'?'alert':'status';
    const symbol=document.createElement('span');symbol.className='toast-symbol';symbol.textContent=kind==='error'?'!':'✓';
    const body=document.createElement('div'),title=document.createElement('strong'),text=document.createElement('p');title.textContent=kind==='error'?'操作结果尚未确认':'示例反馈';text.textContent=message;body.append(title,text);
    const close=document.createElement('button');close.type='button';close.setAttribute('aria-label','关闭提示');close.textContent='×';close.onclick=()=>card.remove();card.append(symbol,body,close);
    const stack=$('#scene-toasts');while(stack.children.length>=3)stack.firstChild.remove();stack.append(card);
    // Explicit dismiss in a design reference keeps the inspected state stable.
  }
  function hideContext(returnFocus=false){const old=context.returnTarget;context.hidden=true;if(returnFocus&&old?.isConnected)old.focus({preventScroll:true});}
  function openContext(x,y,target) {
    hideSelect();$('#launcher').hidden=true;context.returnTarget=target instanceof HTMLElement?target:primary;
    const file=target?.closest('[data-file]');
    $('#context-target').textContent=file?.dataset.file || (currentScene==='files'?'当前目录':'桌面 / 窗口');
    context.hidden=false;const bounds=context.getBoundingClientRect();
    context.style.left=Math.max(8,Math.min(x,innerWidth-bounds.width-8))+'px';context.style.top=Math.max(8,Math.min(y,innerHeight-bounds.height-8))+'px';
    context.querySelector('button').focus({preventScroll:true});
  }
  function openDialog(trigger,title='创建实例') {
    hideSelect();hideContext();$('#launcher').hidden=true;modalReturn=trigger;
    $('#dialog-title').textContent=title;$('#dialog-error').hidden=true;$('#dialog-name').removeAttribute('aria-invalid');
    dialog.hidden=false;modalInert=[];
    // Keep the modal and its portalled custom select usable; make its background inert.
    let branch=dialog;
    while(branch.parentElement && branch.parentElement!==document.documentElement){
      for(const sibling of branch.parentElement.children)if(sibling!==branch && sibling!==popup && !sibling.inert && !['SCRIPT','LINK','TEMPLATE'].includes(sibling.tagName)){sibling.inert=true;modalInert.push(sibling);}
      branch=branch.parentElement;
    }
    $('#dialog-name').focus({preventScroll:true});
    const bounds=dialog.getBoundingClientRect();if(bounds.top<0||bounds.bottom>innerHeight)dialog.scrollIntoView({block:'center',behavior:'instant'});
  }
  function closeDialog() {
    hideSelect();dialog.hidden=true;for(const node of modalInert)node.inert=false;modalInert=[];
    if(modalReturn?.isConnected)modalReturn.focus({preventScroll:true});modalReturn=null;
  }
  function closeLayers() {hideSelect();hideContext();$('#launcher').hidden=true;$('#workspace-menu').hidden=true;$('#workspace-trigger').setAttribute('aria-expanded','false');}
  document.addEventListener('click',event=>{
    const target=event.target.closest('button');if(!target || target.disabled)return;
    if(target.dataset.themeChoice){root.dataset.theme=target.dataset.themeChoice;syncAppearance();}
    if(target.dataset.paletteChoice){root.dataset.palette=target.dataset.paletteChoice;syncAppearance();}
    if(target.id==='glass-switch'){root.dataset.translucency=root.dataset.translucency==='on'?'off':'on';syncAppearance();}
    if(target.dataset.scene || target.dataset.openScene)setScene(target.dataset.scene||target.dataset.openScene);
    if(target.hasAttribute('data-demo-toast'))toast(target.dataset.demoToast);
    if(target.hasAttribute('data-options'))showSelect(target);
    if(target.hasAttribute('data-main-tab'))selectMainTab(target.dataset.mainTab);
    if(target.hasAttribute('data-open-dialog')||target.id==='show-dialog')openDialog(target,target.textContent.includes('目录')?'新建目录':target.textContent.includes('删除')?'删除确认':'创建实例');
    if(['close-dialog','cancel-dialog'].includes(target.id))closeDialog();
    if(target.id==='show-toast')toast('网络连接失败。请刷新状态后再重试。','error');
    if(target.id==='show-launcher'||target.hasAttribute('data-launcher')){$('#launcher').hidden=!$('#launcher').hidden;$('#workspace-menu').hidden=true;}
    if(target.hasAttribute('data-close-layer'))closeLayers();
    if(target.id==='workspace-trigger'){$('#workspace-menu').hidden=!$('#workspace-menu').hidden;target.setAttribute('aria-expanded',String(!$('#workspace-menu').hidden));$('#launcher').hidden=true;}
    if(target.hasAttribute('data-workspace')){$('#workspace-trigger').textContent='▦ '+target.dataset.workspace+' ⌄';closeLayers();}
    if(target.id==='show-menu'){const rect=desktop.getBoundingClientRect();openContext(rect.left+rect.width*.45,rect.top+135,primary);}
    if(target.hasAttribute('data-menu-action')){const action=target.dataset.menuAction;hideContext(true);if(action.includes('名')||action.includes('新建')||action.includes('回收'))openDialog(context.returnTarget,action);else toast(action+'（示例反馈）');}
    if(target.id==='show-secondary'||target.hasAttribute('data-secondary')){secondary.hidden=false;focusWindow(secondary);}
    if(target.id==='hide-secondary')secondary.hidden=true;
    if(target.id==='minimize-window'||target.id==='close-window')primary.hidden=true;
    if(target.id==='maximize-window')primary.classList.toggle('lab-maximized');
    if(target.id==='new-tab'){
      if($$('[data-preview-tab]').length>=4){toast('样板最多展示 4 个附加标签。');return;}
      const tab=document.createElement('button');tab.className='view-tab';tab.dataset.previewTab=String(++serial);tab.textContent='新标签 '+serial+' ×';tab.onclick=()=>tab.remove();target.before(tab);tab.focus();
    }
    if(target.hasAttribute('data-instance-filter')){sidebarFilter=target.dataset.instanceFilter;$$('[data-instance-filter]').forEach(b=>b.classList.toggle('selected',b===target));applyFilters();}
    if(target.hasAttribute('data-node-filter')){$('[data-filter=node] .styled-select-value').textContent=target.dataset.nodeFilter;applyFilters();}
    if(target.id==='clear-filters')clearFilters();
    if(target.hasAttribute('data-view')){$('#instance-list').classList.toggle('lab-cards',target.dataset.view==='cards');$$('[data-view]').forEach(b=>b.setAttribute('aria-pressed',String(b===target)));}
    if(target.id==='batch-action')toast('批量操作已提交（示例反馈），请在任务中心查看。');
    if(target.id==='reset-preview')resetPreview();
    if(target.id==='export-tokens')exportTokens();
  });
  document.addEventListener('pointerdown',event=>{
    if(!event.target.closest('[data-options],#select-popup'))hideSelect();
    if(!event.target.closest('#context-menu,#show-menu'))hideContext();
    if(!event.target.closest('#workspace-menu,#workspace-trigger')){$('#workspace-menu').hidden=true;$('#workspace-trigger').setAttribute('aria-expanded','false');}
    if(!event.target.closest('#launcher,[data-launcher],#show-launcher'))$('#launcher').hidden=true;
    const win=event.target.closest('.lab-desktop .app-window');if(win)focusWindow(win);
    const file=event.target.closest('[data-file]');if(file){$$('[data-file]').forEach(row=>row.classList.toggle('selected',row===file));$('#file-count').textContent='5 项 · 已选 1 项';}
  });
  document.addEventListener('keydown',event=>{
    if(popupTrigger && event.target===popupTrigger){
      if(['ArrowDown','ArrowUp','Home','End','Enter',' ','Escape'].includes(event.key))event.preventDefault();
      if(event.key==='ArrowDown')activeOption(popupActive+1);
      if(event.key==='ArrowUp')activeOption(popupActive-1,-1);
      if(event.key==='Home')activeOption(0);
      if(event.key==='End')activeOption(popup.children.length-1,-1);
      if(event.key==='Enter'||event.key===' ')popup.children[popupActive].click();
      if(event.key==='Escape')hideSelect(true);
      if(event.key==='Tab')hideSelect();
      return;
    }
    const select=event.target.closest('[data-options]');
    if(select && ['ArrowDown','ArrowUp','Enter',' '].includes(event.key)){event.preventDefault();showSelect(select);return;}
    if(!context.hidden){const items=[...context.querySelectorAll('button')];const index=items.indexOf(document.activeElement);if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)){event.preventDefault();items[event.key==='Home'?0:event.key==='End'?items.length-1:(index+(event.key==='ArrowDown'?1:-1)+items.length)%items.length].focus();}if(event.key==='Escape'){event.preventDefault();hideContext(true);}return;}
    if(!dialog.hidden){
      if(event.key==='Escape'){event.preventDefault();closeDialog();return;}
      if(event.key==='Tab'){const items=[...dialog.querySelectorAll('button:not(:disabled),input:not(:disabled),textarea:not(:disabled),[tabindex="0"]')];const index=items.indexOf(document.activeElement);if(event.shiftKey&&index<=0){event.preventDefault();items.at(-1).focus();}else if(!event.shiftKey&&index===items.length-1){event.preventDefault();items[0].focus();}}
      return;
    }
    if(event.key==='Escape')closeLayers();
    if(event.key==='ContextMenu'||event.shiftKey&&event.key==='F10'){const rect=document.activeElement.getBoundingClientRect();event.preventDefault();openContext(rect.left,rect.bottom,document.activeElement);}
  });
  desktop.addEventListener('contextmenu',event=>{event.preventDefault();openContext(event.clientX,event.clientY,event.target);});
  $('#instance-search').addEventListener('input',applyFilters);
  $('#select-all').addEventListener('change',event=>{$$('#instance-rows>.instance-row:not([hidden]) input').forEach(box=>box.checked=event.target.checked);selection();});
  $('#instance-rows').addEventListener('change',selection);
  $('#stress-background').addEventListener('change',event=>desktop.classList.toggle('lab-stress',event.target.checked));
  $('#reduce-motion').addEventListener('change',event=>root.dataset.reduceMotion=String(event.target.checked));
  $('#sample-form').addEventListener('submit',event=>{
    event.preventDefault();const value=$('#dialog-name').value.trim();
    if(!value || value.includes('/')){$('#dialog-error').hidden=false;$('#dialog-name').setAttribute('aria-invalid','true');$('#dialog-name').focus();return;}
    closeDialog();toast(`“${value}”已保存（示例反馈，不创建实际资源）。`);
  });
  $$('.lab-drag-handle').forEach(handle=>handle.addEventListener('pointerdown',event=>{
    if(event.button!==0||event.target.closest('button'))return;
    const win=handle.closest('.app-window');if(win.classList.contains('lab-maximized'))return;
    const original=win.getBoundingClientRect(),bounds=desktop.getBoundingClientRect();
    const startX=event.clientX,startY=event.clientY;
    const x=original.left-bounds.left,y=original.top-bounds.top;
    handle.setPointerCapture(event.pointerId);event.preventDefault();
    const move=e=>{win.style.right='auto';win.style.left=Math.max(0,Math.min(bounds.width-original.width,x+e.clientX-startX))+'px';win.style.top=Math.max(68,Math.min(bounds.height-100,y+e.clientY-startY))+'px';};
    const stop=()=>{handle.removeEventListener('pointermove',move);handle.removeEventListener('pointerup',stop);handle.removeEventListener('pointercancel',stop);};
    handle.addEventListener('pointermove',move);handle.addEventListener('pointerup',stop);handle.addEventListener('pointercancel',stop);
  }));
  document.addEventListener('scroll',event=>{if(!popup.contains(event.target))hideSelect();hideContext();},true);
  addEventListener('resize',()=>{hideSelect();hideContext();});
  function resetPreview(){closeLayers();if(!dialog.hidden)closeDialog();root.dataset.theme='light';root.dataset.palette='ice';root.dataset.translucency='on';root.dataset.reduceMotion='false';$('#reduce-motion').checked=false;$('#stress-background').checked=false;desktop.classList.remove('lab-stress');primary.classList.remove('lab-maximized');primary.removeAttribute('style');secondary.removeAttribute('style');$$('[data-preview-tab]').forEach(tab=>tab.remove());$('#scene-toasts').replaceChildren();clearFilters();setScene('instances');}
  function exportTokens(){
    const names=['primary','on-primary','primary-container','on-primary-container','surface','surface-lowest','surface-low','surface-container','surface-high','surface-highest','on-surface','on-surface-variant','outline','outline-variant','focus-ring','work-surface','work-panel','work-control','work-border','work-text','work-muted','glass-face','glass-window','glass-menu','glass-sidebar','glass-edge','glass-reflection','dock-surface','dock-edge','dock-backdrop-filter','window-shadow','window-shadow-focus','menu-shadow','shape-xs','shape-sm','shape-md','shape-lg','shape-xl','shape-full','motion-fast','motion-standard','motion-easing'];
    const style=getComputedStyle(root),tokens=Object.fromEntries(names.map(name=>['--'+name,style.getPropertyValue('--'+name).trim()]));
    const data={contractVersion:1,palette:root.dataset.palette,theme:root.dataset.theme,translucency:root.dataset.translucency,tokens,note:'One-state computed snapshot only. Return the edited CSS files for all 24 combinations.'};
    const blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=`blora-design-${root.dataset.palette}-${root.dataset.theme}-${root.dataset.translucency}.json`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  syncAppearance();if(params.has('scene'))setScene(params.get('scene'));
  if(params.get('stress')==='1'){$('#stress-background').checked=true;desktop.classList.add('lab-stress');}
  if(params.get('dialog')==='1')openDialog($('#show-dialog'));
  if(params.get('toast')==='1')toast('网络连接失败。请刷新状态后再重试。','error');
})();
