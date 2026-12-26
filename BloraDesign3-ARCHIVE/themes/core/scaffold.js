/* Blora themes — desktop scaffold and theme runtime.
 * One product desktop, four skins (基础 / 晶液 / 档案 / 仪表). Each skin is a stylesheet
 * (<link data-skin-css>, switched via media) plus optional JS registered with
 * Blora.registerSkin(name, { mount(scope), unmount() }); everything a skin adds through
 * `scope` is disposed automatically when the user switches away.
 * Offline: classic scripts, no modules, no network, no build step.
 * Load order: core/base.css, core/app-icons.css, skins/*.css → core/icons.js →
 * core/scaffold.js → skins/*.js
 */
(() => {
  'use strict';
  const CORE = new URL('.', document.currentScript.src).href;
  const ASSETS = new URL('../assets/', CORE).href;
  const ROOT = document.documentElement;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const emit = (name, detail) => document.dispatchEvent(new CustomEvent('blora:' + name, { detail }));

  /* ---------- Data ---------- */
  const WALLPAPERS = {
    ice: ['58170f443f90-ice-wallpaper', '01a5888505fe-ice-wallpaper-dark'],
    mineral: ['c5b10ba57cdd-wallpaper', '5b4706a8a2f2-wallpaper-dark'],
    sand: ['01c847f8d686-sand', '676e966140f9-sand-dark'],
    sage: ['bb8350728fcc-sage', '60dab627c474-sage-dark'],
    iris: ['8186c09057b9-iris', '19d759680e38-iris-dark'],
    rose: ['1923fad5f421-rose', 'df53c84f18aa-rose-dark'],
  };
  const PALETTES = { mineral: '青灰', ice: '冰蓝', sand: '暖砂', sage: '苔绿', iris: '雾紫', rose: '烟粉' };   // first = default
  const SKINS = { basic: '基础', liquid: '晶液', paper: '档案', instrument: '仪表' };
  const SCENES = {
    instances: { app: 'instances', title: '实例中心', tab: '全部实例', secondary: 'terminal' },
    files: { app: 'files', title: '文件管理器', tab: '工作室 · 主节点', secondary: 'tasks' },
    settings: { app: 'settings', title: '设置', tab: '外观与偏好', secondary: 'tasks' },
  };
  const APPS = [['instances', '实例中心'], ['files', '文件管理器'], ['editor', '编辑器'], ['terminal', '终端'], ['backups', '备份与计划'], ['monitor', '监控'], ['tasks', '任务中心'], ['settings', '设置'], ['nodes', '节点管理'], ['users', '用户与权限'], ['docker', '容器中心'], ['system', '系统管理']];
  const DOCK = ['launcher', 'instances', 'files', 'terminal', 'editor', 'backups', 'monitor', 'tasks', 'settings'];
  const INSTANCES = [
    { name: '网站服务', node: '工作室', role: '主节点', status: 'running', group: '生产环境', tag: 'web', cpu: 12, mem: '412 MB', up: '运行 3 天' },
    { name: '后台工作进程', node: '工作室', role: '主节点', status: 'running', group: '生产环境', tag: 'worker', cpu: 38, mem: '1.2 GB', up: '运行 3 天' },
    { name: '数据库 · 主库', node: '工作室', role: '主节点', status: 'running', group: '生产环境', tag: 'db', cpu: 7, mem: '2.1 GB', up: '运行 12 天' },
    { name: '预览环境', node: '边缘', role: '测试节点', status: 'stopped', group: '开发环境', tag: 'preview', cpu: 0, mem: '—', up: '2 小时前停止' },
    { name: '定时任务', node: '边缘', role: '测试节点', status: 'stopped', group: '开发环境', tag: 'worker', cpu: 0, mem: '—', up: '昨天停止' },
    { name: 'production-website-background-worker-on-edge-node-01', node: '边缘', role: '测试节点', status: 'offline', group: '开发环境', tag: 'worker', cpu: null, mem: '—', up: '连接中断 · 保留最近状态' },
  ];
  const STATUS = { running: '运行中', stopped: '已停止', offline: '离线', pending: '等待确认', connected: '已连接', online: '在线' };
  const FILES = [
    ['dir', 'website', '今天 14:20', '—', '文件夹'],
    ['dir', 'backups', '昨天 03:00', '—', '文件夹'],
    ['dir', 'logs', '今天 15:40', '—', '文件夹'],
    ['file', 'app.config.json', '今天 12:36', '2.4 KB', 'JSON'],
    ['file', 'docker-compose.yml', '10月27日', '1.1 KB', 'YAML'],
    ['file', 'README.md', '10月28日', '8.1 KB', 'Markdown'],
    ['file', 'server.log', '今天 15:42', '128 KB', '日志'],
  ];

  /* ---------- Glyphs (stroke icons, currentColor) ---------- */
  const svg = (body, cls = '') => `<svg class="ico${cls ? ' ' + cls : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  const I = {
    search: svg('<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>'),
    refresh: svg('<path d="M20.5 12a8.5 8.5 0 1 1-2.5-6l2.5 2.5"/><path d="M20.5 3.5v5h-5"/>'),
    chevronDown: svg('<path d="m6 9 6 6 6-6"/>'),
    chevronLeft: svg('<path d="m15 18-6-6 6-6"/>'),
    chevronRight: svg('<path d="m9 18 6-6-6-6"/>'),
    plus: svg('<path d="M12 5v14M5 12h14"/>'),
    x: svg('<path d="M17 7 7 17M7 7l10 10"/>'),
    minus: svg('<path d="M6 12h12"/>'),
    maximize: svg('<path d="M9 4H6a2 2 0 0 0-2 2v3M20 9V6a2 2 0 0 0-2-2h-3M4 15v3a2 2 0 0 0 2 2h3M15 20h3a2 2 0 0 0 2-2v-3"/>'),
    grid: svg('<rect x="4" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6"/>'),
    list: svg('<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>'),
    play: svg('<path d="M8 5.5v13l10-6.5Z"/>'),
    stop: svg('<rect x="6.5" y="6.5" width="11" height="11" rx="2"/>'),
    offline: svg('<circle cx="12" cy="12" r="8"/><path d="m6.5 6.5 11 11"/>'),
    server: svg('<rect x="4" y="4" width="16" height="7" rx="2"/><rect x="4" y="13" width="16" height="7" rx="2"/><path d="M8 7.5h.01M8 16.5h.01"/>'),
    folder: svg('<path d="M3.5 7.5a2 2 0 0 1 2-2h3.6l2 2h7.4a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/>'),
    folderPlus: svg('<path d="M3.5 7.5a2 2 0 0 1 2-2h3.6l2 2h7.4a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/><path d="M12 10.5v5M9.5 13h5"/>'),
    file: svg('<path d="M13.5 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9Z"/><path d="M13.5 3.5V9H19"/>'),
    upload: svg('<path d="M12 15V4M7.5 8.5 12 4l4.5 4.5"/><path d="M5 14.5v3.5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3.5"/>'),
    trash: svg('<path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l.9 12.5h9.2L17.5 7"/>'),
    copy: svg('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M15 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3"/>'),
    paste: svg('<rect x="8.5" y="3" width="7" height="3.5" rx="1"/><path d="M15.5 4.5H17a2 2 0 0 1 2 2V19a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6.5a2 2 0 0 1 2-2h1.5"/>'),
    move: svg('<path d="M4 12h15M14 7l5 5-5 5"/>'),
    star: svg('<path d="m12 4 2.4 5 5.4.6-4 3.7 1.1 5.3L12 16l-4.9 2.6 1.1-5.3-4-3.7 5.4-.6Z"/>'),
    home: svg('<path d="M4 11 12 4l8 7"/><path d="M6 9.5V20h12V9.5"/>'),
    sliders: svg('<path d="M5 20v-6M5 10V4M12 20v-8M12 8V4M19 20v-4M19 12V4M2.5 14h5M9.5 8h5M16.5 16h5"/>'),
    monitor: svg('<rect x="3" y="4" width="18" height="12.5" rx="2"/><path d="M8.5 20h7M12 16.5V20"/>'),
    bell: svg('<path d="M6.5 9a5.5 5.5 0 0 1 11 0c0 6 2.5 7.5 2.5 7.5h-16S6.5 15 6.5 9"/><path d="M10.2 20a2 2 0 0 0 3.6 0"/>'),
    shield: svg('<path d="M12 21s7.5-3.5 7.5-9.5V6L12 3 4.5 6v5.5C4.5 17.5 12 21 12 21"/>'),
    info: svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 16v-4.5M12 8h.01"/>'),
    alert: svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v5M12 16h.01"/>'),
    check: svg('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
    terminal: svg('<path d="m5 17 5-5-5-5M12.5 18H19"/>'),
    pause: svg('<path d="M9 6v12M15 6v12"/>'),
    clear: svg('<path d="M4 7h16M4 12h11M4 17h7"/><path d="m16 15 4 4M20 15l-4 4"/>'),
    send: svg('<path d="M5 12h13M13 6.5l5.5 5.5-5.5 5.5"/>'),
    arrowUpRight: svg('<path d="M7.5 16.5 16.5 7.5M8.5 7.5h8v8"/>'),
    clock: svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'),
    node: svg('<rect x="3.5" y="5" width="17" height="6" rx="2"/><rect x="3.5" y="13" width="17" height="6" rx="2"/><path d="M7 8h.01M7 16h.01"/>'),
    keyboard: svg('<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 10h.01M11 10h.01M15 10h.01M7 14h10"/>'),
    sun: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6 6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4"/>'),
    moon: svg('<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z"/>'),
  };

  /* ---------- Markup helpers ---------- */
  const esc = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const appIcon = (id, cls) => window.BloraIcons.render(id, cls);
  const select = (id, label, options, extra = '') => `<div class="styled-select"><button type="button" class="styled-select-trigger" role="combobox" aria-haspopup="listbox" aria-expanded="false" ${id ? `data-filter="${id}"` : ''} data-options="${esc(options.join('|'))}" aria-label="${esc(label)}" ${extra}><span class="styled-select-value">${esc(options[0])}</span><span class="styled-select-chevron">${I.chevronDown}</span></button></div>`;
  const chip = (status, text) => `<span class="status-chip" data-status="${status}"><i></i>${esc(text || STATUS[status])}</span>`;
  const tab = (label, selected, closable = true, extra = '') => `<div class="view-tab${selected ? ' selected' : ''}" ${extra}><button type="button" class="view-tab-button" role="tab" aria-selected="${selected}"><span class="view-tab-label">${esc(label)}</span></button>${closable ? `<button type="button" class="view-tab-close" aria-label="关闭标签 ${esc(label)}">${I.x}</button>` : ''}</div>`;

  const instanceRow = d => {
    const offline = d.status === 'offline';
    const meter = d.cpu == null ? '<span class="meter is-empty"><span class="meter-track"></span><small>—</small></span>'
      : `<span class="meter" style="--v:${d.cpu / 100}"><span class="meter-track"><i></i></span><small>${d.cpu}%</small></span>`;
    return `<div class="instance-row" data-name="${esc(d.name)}" data-node="${d.node}" data-status="${d.status}" data-group="${d.group}" data-tag="${d.tag}">
      <label class="check"><input type="checkbox" aria-label="选择 ${esc(d.name)}"></label>
      <div class="resource-name"><span class="resource-icon" data-status="${d.status}">${I.server}</span><div><strong title="${esc(d.name)}">${esc(d.name)}</strong><small>${d.node} · ${d.group} · <span class="mono">${d.tag}</span></small></div></div>
      ${chip(d.status)}
      ${meter}
      <span class="mono cell-mem">${d.mem}</span>
      <span class="cell-up">${d.up}</span>
      <button type="button" class="btn subtle small row-action" ${offline ? 'disabled' : `data-toast="已打开 ${esc(d.name)} 的管理页（示例反馈）"`}>${offline ? '等待连接' : `管理${I.arrowUpRight}`}</button>
    </div>`;
  };
  const fileRow = ([kind, name, date, size, type], i) => `<div class="file-row${i === 0 ? ' selected' : ''}" tabindex="0" data-file="${esc(name)}" data-kind="${kind}" aria-selected="${i === 0}">
      <span class="file-name"><span class="file-icon" data-kind="${kind}">${kind === 'dir' ? I.folder : I.file}</span><b>${esc(name)}</b></span><span>${date}</span><span class="mono">${size}</span><span>${type}</span></div>`;

  const sceneInstances = () => {
    const count = s => INSTANCES.filter(d => d.status === s).length;
    return `<section class="application scene instances-browser" data-scene="instances" aria-label="实例中心">
    <aside class="resource-sidebar" aria-label="资源库">
      <div class="sidebar-section"><small class="sidebar-caption">资源库</small>
        <nav class="sidebar-list" data-indicator><span class="indicator" aria-hidden="true"></span>
          <button type="button" class="sidebar-item selected" data-instance-filter="all">${I.grid}<span>全部实例</span><small class="sidebar-count">${INSTANCES.length}</small></button>
          <button type="button" class="sidebar-item" data-instance-filter="running">${I.play}<span>运行中</span><small class="sidebar-count">${count('running')}</small></button>
          <button type="button" class="sidebar-item" data-instance-filter="stopped">${I.stop}<span>已停止</span><small class="sidebar-count">${count('stopped')}</small></button>
          <button type="button" class="sidebar-item" data-instance-filter="offline">${I.offline}<span>离线</span><small class="sidebar-count">${count('offline')}</small></button>
        </nav></div>
      <div class="sidebar-section"><small class="sidebar-caption">节点</small>
        <nav class="sidebar-list" data-indicator><span class="indicator" aria-hidden="true"></span>
          <button type="button" class="sidebar-item selected" data-node-filter="全部节点">${I.server}<span>全部节点</span><small class="sidebar-count">${INSTANCES.length}</small></button>
          <button type="button" class="sidebar-item" data-node-filter="工作室"><span class="node-dot" data-status="online"></span><span>工作室 · 主节点</span><small class="sidebar-count">${INSTANCES.filter(d => d.node === '工作室').length}</small></button>
          <button type="button" class="sidebar-item" data-node-filter="边缘"><span class="node-dot" data-status="offline"></span><span>边缘 · 测试节点</span><small class="sidebar-count">${INSTANCES.filter(d => d.node === '边缘').length}</small></button>
        </nav></div>
      <p class="sidebar-foot">${I.shield}<span>仅显示已授权的资源</span></p>
    </aside>
    <div class="resource-main">
      <header class="app-heading"><div><h2>全部可见实例 <span class="count" id="instance-total">${INSTANCES.length}</span></h2><p>集中管理各节点上的服务</p></div>
        <button type="button" class="btn primary" data-open-dialog="创建实例">${I.plus}<span>创建实例</span></button></header>
      <div class="toolbar">
        <label class="search-field">${I.search}<input id="instance-search" type="search" placeholder="搜索实例名称…" aria-label="搜索实例" autocomplete="off"></label>
        ${select('node', '节点筛选', ['全部节点', '工作室', '边缘'])}
        <button type="button" class="btn" data-toast="实例状态已刷新（示例反馈）">${I.refresh}<span>刷新</span></button>
        <div class="segmented" role="group" aria-label="展示方式" data-indicator><span class="indicator" aria-hidden="true"></span><button type="button" aria-pressed="true" data-view="list">${I.list}<span>列表</span></button><button type="button" aria-pressed="false" data-view="cards">${I.grid}<span>卡片</span></button></div>
      </div>
      <div class="filter-row">${select('status', '状态筛选', ['全部状态', '运行中', '已停止', '离线'])}${select('group', '分组筛选', ['全部分组', '生产环境', '开发环境'])}${select('tag', '标签筛选', ['全部标签', 'web', 'worker', 'db', 'preview'])}</div>
      <div class="list-actions"><label class="check"><input type="checkbox" id="select-all"><span>选择当前筛选全部</span></label><small id="selection-count">已选 0 项</small><button type="button" class="btn small" id="batch-action" disabled>批量操作</button></div>
      <div class="instance-list" id="instance-list" role="table" aria-label="实例列表">
        <div class="list-header instance-row" role="row"><span></span><span>名称 / 节点</span><span>状态</span><span>CPU</span><span>内存</span><span class="cell-up">运行</span><span></span></div>
        <div class="instance-rows" id="instance-rows">${INSTANCES.map(instanceRow).join('')}</div>
      </div>
      <div class="empty-state" id="instances-empty" hidden><span class="empty-icon">${I.search}</span><strong>没有符合筛选的实例</strong><p>试试更改搜索名称或筛选条件。</p><button type="button" class="btn" id="clear-filters">清除筛选</button></div>
      <footer class="resource-footer"><span id="instance-count">${INSTANCES.length} 个实例</span><span>关闭窗口不会停止正在运行的服务</span></footer>
    </div></section>`;
  };

  const sceneFiles = () => `<section class="application scene files-browser" data-scene="files" aria-label="文件管理器" hidden>
    <aside class="resource-sidebar" aria-label="位置">
      <div class="sidebar-section"><small class="sidebar-caption">位置</small>
        <nav class="sidebar-list" data-indicator><span class="indicator" aria-hidden="true"></span>
          <button type="button" class="sidebar-item selected" data-location>${I.node}<span>工作室 · 主节点</span></button>
          <button type="button" class="sidebar-item" data-location data-toast="边缘节点离线，显示最近一次缓存（示例反馈）">${I.node}<span>边缘 · 测试节点</span><span class="node-dot" data-status="offline"></span></button>
          <button type="button" class="sidebar-item" data-location data-toast="回收区为空（示例反馈）">${I.trash}<span>回收区</span></button>
        </nav></div>
      <div class="sidebar-section"><small class="sidebar-caption">快速访问</small>
        <div class="sidebar-list">
          <button type="button" class="sidebar-item" data-toast="已定位到服务目录（示例反馈）">${I.star}<span>服务目录</span></button>
          <button type="button" class="sidebar-item" data-toast="已定位到备份目录（示例反馈）">${I.star}<span>备份目录</span></button>
          <button type="button" class="sidebar-item" data-toast="已定位到日志目录（示例反馈）">${I.star}<span>日志</span></button>
        </div></div>
      <p class="sidebar-foot">${I.home}<span>根目录 · Linux</span></p>
    </aside>
    <div class="resource-main" data-files-area>
      <header class="app-heading"><div><h2>文件管理器</h2><p>按节点管理文件。右键文件或空白处查看内置菜单。</p></div>
        <button type="button" class="btn primary" data-toast="service-assets.tar.gz 已加入上传队列（示例反馈）" data-toast-kind="success">${I.upload}<span>上传文件</span></button></header>
      <div class="toolbar path-toolbar">
        <button type="button" class="btn icon" aria-label="返回上级目录" data-toast="已返回上级目录（示例反馈）">${I.chevronLeft}</button>
        <nav class="path-field" aria-label="当前路径"><button type="button" class="crumb">${I.home}</button><span class="crumb-sep">/</span><button type="button" class="crumb">srv</button><span class="crumb-sep">/</span><button type="button" class="crumb">blora</button><span class="crumb-sep">/</span><button type="button" class="crumb" aria-current="page">services</button></nav>
        <button type="button" class="btn icon" aria-label="刷新" data-toast="文件列表已刷新（示例反馈）">${I.refresh}</button>
      </div>
      <div class="action-row">
        <button type="button" class="btn" data-open-dialog="新建目录">${I.folderPlus}<span>新建目录</span></button>
        <button type="button" class="btn" data-toast="已复制所选文件（示例反馈）">${I.copy}<span>复制</span></button>
        <button type="button" class="btn" disabled title="剪贴板为空">${I.paste}<span>粘贴</span></button>
        <button type="button" class="btn" data-toast="请先选择目标目录（示例反馈）" data-toast-kind="warning">${I.move}<span>移动到…</span></button>
      </div>
      <div class="file-list" role="grid" aria-label="文件列表" aria-multiselectable="true">
        <div class="file-head"><span>名称</span><span>修改时间</span><span>大小</span><span>类型</span></div>
        <div class="file-rows" id="file-rows">${FILES.map(fileRow).join('')}</div>
      </div>
      <footer class="resource-footer"><span id="file-count">${FILES.length} 项 · 已选 1 项</span><span>编辑器使用独立 VS Code 工作台</span></footer>
    </div></section>`;

  const sceneSettings = () => `<section class="application scene settings-app" data-scene="settings" aria-label="设置" hidden>
    <aside class="resource-sidebar" aria-label="设置分类">
      <div class="sidebar-section"><small class="sidebar-caption">偏好</small>
        <nav class="sidebar-list" data-indicator><span class="indicator" aria-hidden="true"></span>
          <button type="button" class="sidebar-item selected" data-settings-nav>${I.sliders}<span>外观与偏好</span></button>
          <button type="button" class="sidebar-item" data-settings-nav>${I.monitor}<span>工作区</span></button>
          <button type="button" class="sidebar-item" data-settings-nav>${I.bell}<span>通知</span><small class="sidebar-count">2</small></button>
          <button type="button" class="sidebar-item" data-settings-nav>${I.keyboard}<span>快捷键</span></button>
        </nav></div>
      <div class="sidebar-section"><small class="sidebar-caption">账户</small>
        <div class="sidebar-list">
          <button type="button" class="sidebar-item" data-settings-nav>${I.shield}<span>账户与安全</span></button>
          <button type="button" class="sidebar-item" data-settings-nav>${I.info}<span>关于 Blora</span></button>
        </div></div>
      <p class="sidebar-foot">${I.info}<span>0.1.0-beta · 示例</span></p>
    </aside>
    <div class="resource-main">
      <header class="app-heading"><div><h2>外观与偏好</h2><p>主题、明暗与配色相互独立，可以任意组合。</p></div>
        <button type="button" class="btn primary" data-toast="偏好已保存（示例反馈）" data-toast-kind="success">${I.check}<span>保存设置</span></button></header>
      <section class="settings-section"><h3>外观</h3>
        <div class="settings-rows">
          <div class="setting-row"><div><strong>主题</strong><small>基础主题没有任何特效，适合低配设备与长时间阅读</small></div>
            <div class="segmented" role="group" aria-label="主题" data-indicator><span class="indicator" aria-hidden="true"></span>${Object.entries(SKINS).map(([k, v]) => `<button type="button" data-set-skin="${k}" aria-pressed="false"><span>${v}</span></button>`).join('')}</div></div>
          <div class="setting-row"><div><strong>明暗模式</strong><small>深色使用专门设计的图标配色</small></div>
            <div class="segmented" role="group" aria-label="明暗模式" data-indicator><span class="indicator" aria-hidden="true"></span><button type="button" data-set-theme="light" aria-pressed="true">${I.sun}<span>浅色</span></button><button type="button" data-set-theme="dark" aria-pressed="false">${I.moon}<span>深色</span></button></div></div>
          <div class="setting-row"><div><strong>主题配色</strong><small>六种配色各自带有壁纸</small></div>
            <div class="setting-palette">${select('', '主题配色', Object.values(PALETTES), 'data-palette-select')}</div></div>
        </div></section>
      <section class="settings-section"><h3>工作区</h3>
        <div class="form-grid">
          <label class="field"><span class="field-label">工作区名称</span><input class="input" value="个人桌面" autocomplete="off"></label>
          <label class="field"><span class="field-label">默认节点</span><input class="input" value="工作室 · 主节点" readonly><small class="field-hint">只读字段：由管理员分配，不是禁用。</small></label>
          <label class="field span-2"><span class="field-label">备注</span><textarea class="input" rows="3" placeholder="为这个工作区添加描述…"></textarea></label>
          <div class="field span-2 toggles">
            <label class="check"><input type="checkbox" checked><span>恢复上次窗口布局</span></label>
            <label class="check"><input type="checkbox" checked><span>保留未发送的输入草稿</span></label>
            <label class="check"><input type="checkbox" id="mixed-checkbox"><span>同步到所有设备（部分）</span></label>
            <label class="check"><input type="checkbox" disabled><span>紧凑布局（需管理员开启）</span></label>
          </div>
        </div></section>
      <section class="settings-section"><h3>字段状态</h3>
        <div class="form-grid">
          <label class="field"><span class="field-label">无效输入</span><input class="input" aria-invalid="true" value="名称包含 / 字符"><small class="field-error">名称不能包含斜线。</small></label>
          <label class="field"><span class="field-label">聚焦检查</span><input class="input" placeholder="按 Tab 检查焦点边缘"></label>
          <label class="field"><span class="field-label">不可用</span><input class="input" placeholder="节点离线时不可修改" disabled></label>
          <div class="field"><span class="field-label">目标节点</span>${select('', '目标节点', ['工作室 · 主节点', '边缘 · 测试节点', '离线节点（不可用）'])}</div>
        </div></section>
      <section class="settings-section"><h3>控件与反馈</h3>
        <div class="specimen-grid">
          <div class="specimen"><small class="specimen-label">按钮 · 悬停 / 按下 / 焦点 / 禁用</small>
            <div class="action-row"><button type="button" class="btn primary" data-toast="操作已保存（示例反馈）" data-toast-kind="success">主要操作</button><button type="button" class="btn" data-toast="次要操作（示例反馈）">次要操作</button><button type="button" class="btn subtle" data-toast="文字操作（示例反馈）">文字操作</button><button type="button" class="btn" disabled>不可用</button><button type="button" class="btn danger" data-open-dialog="删除确认">删除…</button></div></div>
          <div class="specimen"><small class="specimen-label">状态</small>
            <div class="chip-row">${chip('running')}${chip('stopped')}${chip('offline')}${chip('pending')}</div></div>
          <div class="specimen"><small class="specimen-label">进度 · 下载更新</small>
            <div class="task-line"><b>下载更新</b><span class="mono">64%</span></div><div class="progress" role="progressbar" aria-valuenow="64" aria-valuemin="0" aria-valuemax="100" style="--v:.64"><i></i></div><small class="muted">24.8 MB / 38.7 MB · 尚未应用</small></div>
          <div class="specimen"><small class="specimen-label">加载 / 空</small>
            <div class="mini-states"><div class="skeleton" aria-label="正在读取"><i></i><i></i><i></i></div><div class="empty-state mini"><span class="empty-icon">${I.folder}</span><strong>此目录为空</strong><small class="muted">上传文件，或新建目录。</small></div></div></div>
        </div></section>
    </div></section>`;

  const terminalLines = [
    ['dim', '15:42:01 '], ['green', '✓ '], ['', 'Starting website service\n'],
    ['dim', '15:42:01 '], ['blue', 'INFO  '], ['', 'Listening on http://0.0.0.0:3000\n'],
    ['dim', '15:42:02 '], ['blue', 'INFO  '], ['', 'Database pool ready '], ['dim', '(4/16)\n'],
    ['dim', '15:42:02 '], ['yellow', 'WARN  '], ['', 'Cache warming up — 1,284 keys pending\n'],
    ['dim', '15:42:03 '], ['magenta', 'GET   '], ['', '/api/instances '], ['green', '200'], ['dim', ' · 12ms\n'],
    ['dim', '15:42:03 '], ['magenta', 'GET   '], ['', '/api/files?path=/srv '], ['green', '200'], ['dim', ' · 31ms\n'],
    ['dim', '15:42:04 '], ['red', 'ERROR '], ['', 'Upstream timeout: edge-node-01 '], ['dim', '(retry 1/3)\n'],
    ['dim', '15:42:05 '], ['cyan', 'POST  '], ['', '/api/tasks '], ['green', '201'], ['dim', ' · 48ms\n'],
    ['green', 'blora@studio'], ['', ':'], ['blue', '~/website'], ['', '$ '],
  ];
  const terminalApp = () => `<section class="application terminal-app" data-sub="terminal">
      <div class="terminal-toolbar">${chip('connected')}<small class="muted">颜色与密度样本 · 非连接会话</small><span class="spacer"></span>
        <button type="button" class="btn icon subtle small" aria-label="暂停滚动" data-toast="已暂停自动滚动（示例反馈）">${I.pause}</button>
        <button type="button" class="btn icon subtle small" aria-label="清屏" data-toast="已清屏（示例反馈）">${I.clear}</button></div>
      <pre class="terminal console-log-viewport" tabindex="0">${terminalLines.map(([c, t]) => c ? `<span class="t-${c}">${esc(t)}</span>` : esc(t)).join('')}<span class="caret"> </span></pre>
      <form class="terminal-input" data-terminal-form><span class="prompt mono">$</span><input class="mono" placeholder="辅助输入：输入命令…" aria-label="辅助输入" autocomplete="off"><button type="submit" class="btn primary small">${I.send}<span>发送</span></button></form>
    </section>`;
  const task = (title, right, body, extra = '') => `<article class="task-card">${extra}<div class="task-line"><b>${title}</b>${right}</div>${body}</article>`;
  const tasksApp = () => `<section class="application tasks-app" data-sub="tasks" hidden>
      <header class="app-heading compact"><div><h3>后台任务</h3><p>关闭窗口不会取消任务。</p></div><span class="count">4</span></header>
      <div class="task-list">
        ${task('上传 service-assets.tar.gz', '<span class="mono">64%</span>', '<div class="progress" role="progressbar" aria-valuenow="64" style="--v:.64"><i></i></div><small class="muted">24.8 MB / 38.7 MB · 预计剩余 8 秒</small>')}
        ${task('备份网站服务', '<span class="task-done">' + I.check + '已完成</span>', '<small class="muted">今天 03:00 · 耗时 12 秒</small>')}
        ${task('检查边缘节点', chip('pending', '等待连接'), '<small class="muted">等待节点上线，未执行远程操作。</small>')}
        ${task('同步配置到边缘节点', chip('offline', '失败'), '<small class="muted">节点离线 · 将在恢复连接后重试</small>')}
      </div>
    </section>`;

  const contextMenu = () => `<div class="menu context-menu" id="context-menu" role="menu" aria-label="上下文菜单" hidden>
    <small class="menu-caption" id="context-target">当前目录</small>
    <button type="button" class="menu-item" role="menuitem" data-menu-action="打开"><span>打开</span><kbd>↵</kbd></button>
    <button type="button" class="menu-item" role="menuitem" data-menu-action="复制"><span>复制</span><kbd>⌘C</kbd></button>
    <button type="button" class="menu-item" role="menuitem" data-menu-action="重命名"><span>重命名…</span><kbd>F2</kbd></button>
    <hr class="menu-sep">
    <button type="button" class="menu-item" role="menuitem" data-menu-action="新建目录"><span>新建目录…</span><kbd>⇧⌘N</kbd></button>
    <button type="button" class="menu-item" role="menuitem" data-menu-action="刷新"><span>刷新</span><kbd>⌘R</kbd></button>
    <button type="button" class="menu-item" role="menuitem" disabled><span>粘贴</span><kbd>⌘V</kbd></button>
    <hr class="menu-sep">
    <button type="button" class="menu-item danger" role="menuitem" data-menu-action="移入回收区"><span>移入回收区</span><kbd>⌘⌫</kbd></button>
  </div>`;

  function buildDesktop() {
    const desktopIcons = [['instances', '实例中心'], ['backups', '备份与计划'], ['files', '文件管理器'], ['settings', '设置']];
    const html = `
    <div class="desktop" id="desktop" aria-label="Blora 桌面">
      <div class="wallpaper" aria-hidden="true"></div>
      <div class="stress-art" aria-hidden="true"><b>BLORA 0123456789</b><b>通透 · 对比 · 层级</b></div>
      <header class="topbar" aria-label="桌面菜单栏">
        <div class="topbar-group topbar-start">
          <button type="button" class="topbar-logo" data-launcher aria-label="应用面板"><span class="brand-mark">B</span></button>
          <strong class="topbar-brand">Blora</strong><span class="topbar-sep" aria-hidden="true"></span><span class="topbar-app" id="current-app-name">实例中心</span>
        </div>
        <div class="topbar-group topbar-end">
          <button type="button" class="topbar-icon" data-toast="暂无新通知（示例反馈）" aria-label="通知">${I.bell}</button>
          <button type="button" class="topbar-icon" id="workspace-trigger" aria-haspopup="menu" aria-expanded="false" aria-label="工作区：个人桌面" title="工作区：个人桌面">${I.grid}</button>
          <span class="topbar-date" id="clock-date">10月30日 周五</span><b class="topbar-time" id="clock-time">15:42</b>
          <button type="button" class="account-trigger" aria-label="用户菜单" data-toast="已登录：林（示例反馈）">林</button>
        </div>
      </header>
      <nav class="desktop-icons" aria-label="桌面快捷方式">${desktopIcons.map(([id, name]) => `<button type="button" class="desktop-icon" ${SCENES[id] ? `data-open-scene="${id}"` : `data-toast="${name}（示例反馈）"`}>${appIcon(id, 'desktop-icon-art')}<span class="desktop-icon-label">${name}</span></button>`).join('')}</nav>

      <section class="app-window win-main focused" id="win-main" data-window="main" tabindex="-1" aria-label="实例中心">
        <header class="window-chrome" data-drag>
          <div class="window-heading">${appIcon('instances', 'window-app-icon')}<span class="window-title" id="main-title">实例中心</span></div>
          <div class="view-tabs" role="tablist" data-indicator><span class="indicator" aria-hidden="true"></span>${tab('全部实例', true, false, 'data-main-tab')}${tab('网站服务', false)}<button type="button" class="view-tab-add" aria-label="新建标签">${I.plus}</button></div>
          <div class="window-controls"><button type="button" class="wc wc-min" data-win-action="minimize" aria-label="收起窗口">${I.minus}</button><button type="button" class="wc wc-max" data-win-action="maximize" aria-label="最大化窗口">${I.maximize}</button><button type="button" class="wc wc-close" data-win-action="close" aria-label="关闭窗口">${I.x}</button></div>
        </header>
        <div class="window-body">${sceneInstances()}${sceneFiles()}${sceneSettings()}</div>
      </section>

      <section class="app-window win-secondary" id="win-secondary" data-window="secondary" data-app="terminal" tabindex="-1" aria-label="网站服务 · 控制台">
        <header class="window-chrome" data-drag>
          <div class="window-heading">${appIcon('terminal', 'window-app-icon')}<span class="window-title" id="secondary-title">网站服务 · 控制台</span></div>
          <div class="view-tabs" role="tablist" data-indicator><span class="indicator" aria-hidden="true"></span>${tab('控制台', true, false)}${tab('运行记录', false, false)}</div>
          <div class="window-controls"><button type="button" class="wc wc-min" data-win-action="minimize" aria-label="收起窗口">${I.minus}</button><button type="button" class="wc wc-close" data-win-action="close" aria-label="关闭窗口">${I.x}</button></div>
        </header>
        <div class="window-body">${terminalApp()}${tasksApp()}</div>
      </section>

      <nav class="dock taskbar" id="dock" aria-label="程序坞"><div class="dock-surface dock-backdrop" aria-hidden="true"></div>${DOCK.map(id => {
        const name = id === 'launcher' ? '应用' : APPS.find(a => a[0] === id)[1];
        const action = id === 'launcher' ? 'data-launcher' : SCENES[id] ? `data-open-scene="${id}"` : id === 'terminal' || id === 'tasks' ? `data-open-secondary="${id}"` : `data-toast="${id === 'editor' ? '产品使用真实 VS Code 工作台；演示只覆盖宿主材质。' : name + '（示例反馈）'}"`;
        return `<button type="button" class="dock-item" data-app="${id}" ${action} aria-label="${name}">${appIcon(id, 'dock-art')}<span class="dock-tooltip">${name}</span></button>${id === 'launcher' ? '<span class="dock-divider" aria-hidden="true"></span>' : ''}`;
      }).join('')}</nav>

      <section class="launcher" id="launcher" aria-label="应用面板" hidden>
        <label class="search-field launcher-search">${I.search}<input id="launcher-search" placeholder="搜索应用…" aria-label="搜索应用" autocomplete="off"></label>
        <div class="launcher-grid" id="launcher-grid">${APPS.map(([id, name]) => `<button type="button" class="launcher-item" data-name="${name}" ${SCENES[id] ? `data-open-scene="${id}"` : id === 'terminal' || id === 'tasks' ? `data-open-secondary="${id}"` : `data-toast="${name}（示例反馈）"`}>${appIcon(id, 'launcher-art')}<span class="launcher-label">${name}</span></button>`).join('')}</div>
        <footer class="launcher-foot">${APPS.length} 个应用 · 深浅色使用各自的专用图标</footer>
      </section>

      <section class="menu workspace-menu" id="workspace-menu" role="menu" aria-label="工作区" hidden>
        <small class="menu-caption">工作区</small>
        <button type="button" class="menu-item" role="menuitemradio" aria-checked="true" data-workspace="个人桌面"><span class="menu-check">${I.check}</span><span>个人桌面</span><kbd>⌃1</kbd></button>
        <button type="button" class="menu-item" role="menuitemradio" aria-checked="false" data-workspace="运维桌面"><span class="menu-check">${I.check}</span><span>运维桌面</span><kbd>⌃2</kbd></button>
        <hr class="menu-sep">
        <button type="button" class="menu-item" role="menuitem" data-toast="新建工作区（示例反馈）"><span class="menu-check">${I.plus}</span><span>新建工作区</span></button>
      </section>

      <div class="toast-stack" id="toast-stack" aria-live="polite" aria-label="操作反馈"></div>

      <div class="window-dialog-layer" id="dialog-layer" hidden>
        <section class="window-dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title" tabindex="-1">
          <header class="dialog-head"><h3 id="dialog-title">创建实例</h3><button type="button" class="btn icon subtle" id="close-dialog" aria-label="关闭对话框">${I.x}</button></header>
          <form id="sample-form" class="dialog-form" novalidate>
            <p class="muted">这是示例表单，不会创建真实资源。</p>
            <label class="field"><span class="field-label">名称</span><input class="input" id="dialog-name" placeholder="例如：网站服务" autocomplete="off"><small class="field-error" id="dialog-error" hidden>请输入不含斜线的名称。</small></label>
            <div class="field"><span class="field-label">目标节点</span>${select('', '目标节点', ['工作室 · 主节点', '边缘 · 测试节点', '离线节点（不可用）'])}</div>
            <label class="field"><span class="field-label">工作目录</span><input class="input mono" value="/srv/blora/services/website" autocomplete="off"></label>
            <label class="check"><input type="checkbox" checked><span>失败后自动重启</span></label>
            <footer class="dialog-actions"><button type="button" class="btn" id="cancel-dialog">取消</button><button type="submit" class="btn primary" id="dialog-submit">创建实例</button></footer>
          </form>
        </section>
      </div>
    </div>
    <div class="menu styled-select-popover" id="select-popover" role="listbox" hidden></div>
    ${contextMenu()}`;
    document.body.insertAdjacentHTML('afterbegin', html);
  }

  /* ---------- Demo bar (shadow DOM, isolated from skin CSS) ---------- */
  function buildDemoBar() {
    const host = document.createElement('blora-demo-bar');
    host.setAttribute('aria-label', '演示控制');
    document.body.prepend(host);
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>
      :host{all:initial;position:fixed;z-index:2147483000;top:0;left:0;right:0;display:block;font:12px/1.3 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif;color:#d9dde3;-webkit-font-smoothing:antialiased}
      .bar{display:flex;align-items:center;gap:6px 12px;padding:6px 12px;background:#0c0d10;border-bottom:1px solid #22252b;min-height:40px;box-sizing:border-box;white-space:nowrap;overflow-x:auto;scrollbar-width:none}
      a,button,summary{all:unset;cursor:pointer;box-sizing:border-box}
      .home,.link{color:#8b929c;padding:4px 6px;border-radius:6px}.home:hover,.link:hover{color:#fff;background:#1d2026}
      .seg{display:flex;background:#16181c;border-radius:7px;padding:2px}.seg button{padding:4px 8px;border-radius:5px;color:#9aa1ab}.seg button:hover{color:#fff}
      .seg button[aria-pressed=true]{background:#2d3138;color:#fff}.seg[hidden]{display:none}
      .skins{border-radius:8px}.skins button{padding:5px 11px;border-radius:6px}
      .skins button[aria-pressed=true]{background:#f2f3f5;color:#0c0d10;font-weight:600}
      .group{display:flex;align-items:center;gap:5px}
      .sw{width:15px;height:15px;border-radius:50%;box-shadow:inset 0 0 0 1px #0004;outline-offset:2px}.sw[aria-pressed=true]{outline:2px solid #e8eaee}
      .more{position:relative}.more summary{padding:5px 9px;border-radius:7px;background:#16181c;color:#aab1bb}.more summary:hover,.more[open] summary{color:#fff;background:#23262c}
      .more summary::-webkit-details-marker{display:none}
      .pop{position:fixed;margin-top:6px;display:flex;flex-direction:column;gap:2px;padding:6px;min-width:170px;background:#16181c;border:1px solid #2a2e35;border-radius:10px;box-shadow:0 12px 30px #0008}
      .pop button{padding:6px 9px;border-radius:6px;color:#c9ced6}.pop button:hover{background:#262a31;color:#fff}
      .pop hr{border:0;border-top:1px solid #2a2e35;margin:4px 2px}
      label{display:flex;align-items:center;gap:6px;color:#aab1bb;cursor:pointer;padding:5px 9px}input{accent-color:#e8eaee;margin:0}
      .sp{flex:1}.keys{color:#5c636c;font-size:11px}
      :focus-visible{outline:2px solid #8ab4ff;outline-offset:1px}
      @media (max-width:1560px){.keys{display:none}}
    </style>
    <div class="bar">
      <a class="home" href="../index.html" title="返回总览">◂ 总览</a>
      <div class="seg skins" role="group" aria-label="主题" title="主题 · T">${Object.entries(SKINS).map(([k, v]) => `<button data-skin="${k}">${v}</button>`).join('')}</div>
      <div class="seg" title="明暗 · D"><button data-theme="light">浅色</button><button data-theme="dark">深色</button></div>
      <div class="group" title="配色 · P">${Object.entries(PALETTES).map(([k, v]) => `<button class="sw" data-palette="${k}" title="${v}" aria-label="${v}" style="background:${{ ice: '#6899da', mineral: '#638a8b', sand: '#bb9971', sage: '#8caa79', iris: '#a095c0', rose: '#bb8fa4' }[k]}"></button>`).join('')}</div>
      <div class="seg" title="壁纸 · W"><button data-wall="theme">主题壁纸</button><button data-wall="product">原壁纸</button></div>
      <div class="seg" title="图标 · I"><button data-icons="new">新图标</button><button data-icons="classic">原图标</button></div>
      <div class="seg" data-liquid-only title="晶液图标样式 · G"><button data-licon="standard">彩色</button><button data-licon="clear">透明</button><button data-licon="frost">磨砂</button></div>
      <div class="seg" title="场景 · 1/2/3"><button data-scene="instances">实例</button><button data-scene="files">文件</button><button data-scene="settings">设置</button></div>
      <details class="more"><summary>浮层与检查 ▾</summary><div class="pop"><button data-open="launcher">应用面板</button><button data-open="menu">右键菜单</button><button data-open="select">下拉选择</button><button data-open="dialog">模态弹窗</button><button data-open="error">错误提示</button><button data-open="success">成功提示</button><hr><label><input type="checkbox" data-stress>复杂背景</label><label><input type="checkbox" data-motion>减少动态效果</label></div></details>
      <a class="link" href="icons.html" target="_blank">图标规范 ↗</a>
      <span class="sp"></span><span class="keys">T 主题 · D 明暗 · P 配色 · W 壁纸 · I 图标 · G 晶液图标样式 · 1/2/3 场景 · H 隐藏</span>
    </div>`;
    const sync = () => {
      const press = (sel, key, val) => shadow.querySelectorAll(sel).forEach(b => b.setAttribute('aria-pressed', b.dataset[key] === val));
      press('[data-skin]', 'skin', state.skin);
      press('[data-theme]', 'theme', state.theme);
      press('[data-palette]', 'palette', state.palette);
      press('[data-wall]', 'wall', state.wallpaper);
      press('[data-icons]', 'icons', state.icons);
      press('[data-licon]', 'licon', state.licon);
      shadow.querySelector('[data-liquid-only]').hidden = state.skin !== 'liquid';
      press('[data-scene]', 'scene', state.scene);
      shadow.querySelector('[data-stress]').checked = state.stress;
      shadow.querySelector('[data-motion]').checked = state.reduceMotion;
    };
    shadow.addEventListener('click', e => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.skin) setAppearance({ skin: b.dataset.skin });
      if (b.dataset.theme) setAppearance({ theme: b.dataset.theme });
      if (b.dataset.palette) setAppearance({ palette: b.dataset.palette });
      if (b.dataset.wall) setAppearance({ wallpaper: b.dataset.wall });
      if (b.dataset.icons) setAppearance({ icons: b.dataset.icons });
      if (b.dataset.licon) setAppearance({ licon: b.dataset.licon });
      if (b.dataset.scene) setScene(b.dataset.scene);
      if (b.dataset.open) demoOpen(b.dataset.open);
    });
    const more = shadow.querySelector('.more');
    more.addEventListener('toggle', () => { if (!more.open) return; const r = more.querySelector('summary').getBoundingClientRect(); const pop = more.querySelector('.pop'); pop.style.left = r.left + 'px'; pop.style.top = r.bottom + 'px'; });
    shadow.addEventListener('click', e => { if (e.target.closest('.pop button')) more.open = false; });
    document.addEventListener('pointerdown', e => { if (!e.composedPath().includes(more)) more.open = false; });
    shadow.querySelector('[data-stress]').addEventListener('change', e => setAppearance({ stress: e.target.checked }));
    shadow.querySelector('[data-motion]').addEventListener('change', e => setAppearance({ reduceMotion: e.target.checked }));
    const bar = shadow.querySelector('.bar');
    new ResizeObserver(() => ROOT.style.setProperty('--demo-bar-h', host.hidden ? '0px' : bar.offsetHeight + 'px')).observe(bar);
    return { host, sync, toggle(show = host.hidden) { host.hidden = !show; ROOT.style.setProperty('--demo-bar-h', show ? bar.offsetHeight + 'px' : '0px'); requestAnimationFrame(updateIndicators); } };
  }

  /* ---------- State ---------- */
  const params = new URLSearchParams(location.search);
  // 晶液 icon styles → data-icon-mode: standard = liquid (彩色), clear, frost; white / dark / tonal
  // are 彩色 candidates under review (reachable by URL, e.g. from liquid-icons.html).
  const LICONS = ['standard', 'clear', 'frost', 'soft'];   // soft: the previous 彩色, by URL only
  const embedded = params.get('embed') === '1'; // framed by a comparison page: don't touch saved preferences
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('blora-theme-appearance') || '{}'); } catch { /* storage unavailable */ }
  if (saved.v !== 3) delete saved.palette;   // v3: the default palette became 青灰; forget any earlier saved palette once
  const pick = (key, allowed, fallback) => allowed.includes(params.get(key)) ? params.get(key) : allowed.includes(saved[key]) ? saved[key] : fallback;
  const state = {
    theme: pick('theme', ['light', 'dark'], ROOT.dataset.theme || 'light'),
    palette: pick('palette', Object.keys(PALETTES), ROOT.dataset.palette || 'mineral'),
    skin: pick('skin', Object.keys(SKINS), ROOT.dataset.skin || 'liquid'),
    icons: pick('icons', ['new', 'classic'], 'new'),
    licon: pick('licon', LICONS, 'standard'),
    wallpaper: pick('wallpaper', ['theme', 'product'], 'theme'),
    scene: Object.hasOwn(SCENES, params.get('scene')) ? params.get('scene') : 'instances',
    stress: params.get('stress') === '1',
    reduceMotion: params.get('motion') === 'reduce',
  };

  buildDesktop();
  const desktop = $('#desktop'), main = $('#win-main'), secondary = $('#win-secondary');
  const popover = $('#select-popover'), context = $('#context-menu'), dialog = $('#dialog-layer'), launcher = $('#launcher'), wsMenu = $('#workspace-menu');
  const bar = buildDemoBar();
  if (params.get('hud') === '0') bar.toggle(false);
  $('#mixed-checkbox').indeterminate = true;

  /* ---------- Skins: stylesheet switch + JS lifecycle ---------- */
  const skins = {};
  let mountedSkin = null, skinScope = null, domReady = false;
  function createScope() {
    const disposers = [];
    const add = fn => { disposers.push(fn); return fn; };
    return {
      on(name, fn) { const h = e => fn(e.detail); document.addEventListener('blora:' + name, h); add(() => document.removeEventListener('blora:' + name, h)); },
      listen(target, type, fn, opts) { target.addEventListener(type, fn, opts); add(() => target.removeEventListener(type, fn, opts)); },
      observe(observer) { add(() => observer.disconnect()); return observer; },
      interval(fn, ms) { const id = setInterval(fn, ms); add(() => clearInterval(id)); return id; },
      cleanup: add,
      dispose() { disposers.splice(0).reverse().forEach(fn => { try { fn(); } catch (err) { console.error(err); } }); },
    };
  }
  function applySkinStyles() {
    $$('link[data-skin-css]').forEach(link => { link.media = link.dataset.skinCss === state.skin ? 'all' : 'not all'; });
    ROOT.dataset.skin = state.skin;
  }
  function mountSkin() {
    if (!domReady || mountedSkin === state.skin) return;
    if (mountedSkin) {
      skinScope.dispose();
      try { skins[mountedSkin]?.unmount?.(); } catch (err) { console.error(err); }
      const wp = $('.wallpaper');
      wp.replaceChildren();
      wp.removeAttribute('style');
    }
    mountedSkin = state.skin;
    skinScope = createScope();
    try { skins[mountedSkin]?.mount?.(skinScope); } catch (err) { console.error(err); }
    requestAnimationFrame(updateIndicators);
    emit('skin', mountedSkin);
  }
  function registerSkin(name, def) {
    skins[name] = def;
    if (domReady && mountedSkin === name) def.mount?.(skinScope);
  }

  function setAppearance(patch) {
    if (patch.skin && patch.skin !== state.skin) hideContext();
    Object.assign(state, patch);
    applySkinStyles();
    ROOT.dataset.theme = state.theme;
    ROOT.dataset.palette = state.palette;
    ROOT.dataset.wallpaper = state.wallpaper;
    ROOT.dataset.icons = state.icons;
    ROOT.dataset.iconMode = state.skin !== 'liquid' ? state.skin : state.licon === 'standard' ? 'liquid' : 'liquid-' + state.licon;
    ROOT.dataset.reduceMotion = String(state.reduceMotion);
    desktop.classList.toggle('stress', state.stress);
    ROOT.style.setProperty('--product-wallpaper', `url("${ASSETS}wallpapers/${WALLPAPERS[state.palette][state.theme === 'dark' ? 1 : 0]}.svg")`);
    $$('[data-set-theme]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.setTheme === state.theme)));
    $$('[data-set-skin]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.setSkin === state.skin)));
    $('[data-palette-select] .styled-select-value').textContent = PALETTES[state.palette];
    if (!embedded) try { localStorage.setItem('blora-theme-appearance', JSON.stringify({ v: 3, skin: state.skin, theme: state.theme, palette: state.palette, wallpaper: state.wallpaper, icons: state.icons, licon: state.licon })); } catch { /* ignore */ }
    bar.sync();
    mountSkin();
    requestAnimationFrame(updateIndicators);
    emit('appearance', { ...state });
  }

  /* ---------- Selection indicators: --ind-x/y/w/h on [data-indicator] ---------- */
  function updateIndicator(box) {
    const sel = box.querySelector(':scope > .selected, :scope > [aria-pressed="true"], :scope > [aria-selected="true"]');
    if (!sel || !box.offsetParent || !sel.offsetWidth) { box.style.setProperty('--ind-o', '0'); return; }
    box.style.setProperty('--ind-x', sel.offsetLeft + 'px');
    box.style.setProperty('--ind-y', sel.offsetTop + 'px');
    box.style.setProperty('--ind-w', sel.offsetWidth + 'px');
    box.style.setProperty('--ind-h', sel.offsetHeight + 'px');
    box.style.setProperty('--ind-o', '1');
    if (!box.hasAttribute('data-ind-ready')) requestAnimationFrame(() => box.setAttribute('data-ind-ready', ''));
  }
  function updateIndicators() { $$('[data-indicator]').forEach(updateIndicator); }
  const indicatorObserver = new ResizeObserver(entries => entries.forEach(e => updateIndicator(e.target)));
  $$('[data-indicator]').forEach(box => indicatorObserver.observe(box));

  /* ---------- Windows ---------- */
  let stack = [secondary, main];
  function focusWindow(win) {
    if (!win) return;
    stack = stack.filter(w => w !== win).concat(win);
    stack.forEach((w, i) => { w.style.zIndex = String(10 + i); w.classList.toggle('focused', w === win); });
    $('#current-app-name').textContent = $('.window-title', win).textContent;
    syncDock();
    emit('window-focus', win);
  }
  function showWindow(win) { win.removeAttribute('data-state'); focusWindow(win); requestAnimationFrame(updateIndicators); emit('window-show', win); }
  function hideWindow(win, how) {
    win.dataset.state = how;
    win.classList.remove('focused');
    const next = stack.slice().reverse().find(w => w !== win && !w.dataset.state);
    if (next) focusWindow(next); else syncDock();
    emit('window-hide', win);
  }
  function setSecondary(app) {
    secondary.dataset.app = app;
    const terminal = app === 'terminal';
    $('[data-sub="terminal"]', secondary).hidden = !terminal;
    $('[data-sub="tasks"]', secondary).hidden = terminal;
    $('#secondary-title').textContent = terminal ? '网站服务 · 控制台' : '任务中心';
    secondary.setAttribute('aria-label', $('#secondary-title').textContent);
    $$('.view-tab-label', secondary).forEach((el, i) => { el.textContent = terminal ? ['控制台', '运行记录'][i] : ['进行中', '已完成'][i]; });
    $('.window-app-icon', secondary).outerHTML = appIcon(app, 'window-app-icon');
    requestAnimationFrame(updateIndicators);
  }
  function syncDock() {
    const mainApp = SCENES[state.scene].app;
    $$('.dock-item').forEach(item => {
      const id = item.dataset.app;
      const open = (id === mainApp && !main.dataset.state) || (id === secondary.dataset.app && !secondary.dataset.state);
      const minimized = (id === mainApp && main.dataset.state === 'minimized') || (id === secondary.dataset.app && secondary.dataset.state === 'minimized');
      item.classList.toggle('running', open || minimized);
      item.classList.toggle('active', (id === mainApp && main.classList.contains('focused')) || (id === secondary.dataset.app && secondary.classList.contains('focused')));
    });
  }
  function setScene(id) {
    if (!Object.hasOwn(SCENES, id)) return;
    const s = SCENES[id];
    state.scene = id;
    ROOT.dataset.scene = id;
    $$('.scene', main).forEach(el => { el.hidden = el.dataset.scene !== id; });
    $('#main-title').textContent = s.title;
    main.setAttribute('aria-label', s.title);
    $('[data-main-tab] .view-tab-label').textContent = s.tab;
    $('.window-app-icon', main).outerHTML = appIcon(s.app, 'window-app-icon');
    selectTab($('[data-main-tab]'));
    setSecondary(s.secondary);
    closeLayers();
    if (main.dataset.state) main.removeAttribute('data-state');
    if (secondary.dataset.state === 'closed') secondary.removeAttribute('data-state');
    focusWindow(main);
    bar.sync();
    requestAnimationFrame(updateIndicators);
    emit('scene', id);
  }
  function selectTab(tabEl) {
    const list = tabEl.closest('.view-tabs');
    $$('.view-tab', list).forEach(t => { const on = t === tabEl; t.classList.toggle('selected', on); $('.view-tab-button', t).setAttribute('aria-selected', String(on)); });
    updateIndicator(list);
  }
  function makeDraggable(win) {
    const handle = $('[data-drag]', win);
    handle.addEventListener('pointerdown', e => {
      if (e.button !== 0 || e.target.closest('button, input, a')) return;
      if (win.classList.contains('maximized')) return;
      const desk = desktop.getBoundingClientRect(), r = win.getBoundingClientRect();
      const ox = e.clientX - r.left, oy = e.clientY - r.top;
      handle.setPointerCapture(e.pointerId);
      win.classList.add('dragging');
      let frame = 0;
      const move = ev => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          const x = clamp(ev.clientX - desk.left - ox, 120 - r.width, desk.width - 120);
          const y = clamp(ev.clientY - desk.top - oy, 0, desk.height - 64); // the topbar floats: windows may pass under it
          Object.assign(win.style, { left: x + 'px', top: y + 'px', right: 'auto', bottom: 'auto' });
          emit('window-move', win);
        });
      };
      const stop = () => { win.classList.remove('dragging'); handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', stop); handle.removeEventListener('pointercancel', stop); emit('window-move', win); };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', stop);
      handle.addEventListener('pointercancel', stop);
    });
    handle.addEventListener('dblclick', e => { if (!e.target.closest('button')) toggleMaximize(win); });
  }
  function toggleMaximize(win) { win.classList.toggle('maximized'); requestAnimationFrame(updateIndicators); emit('window-move', win); }

  /* ---------- Layers ---------- */
  let popupTrigger = null, popupActive = 0;
  function hideSelect(returnFocus = false) {
    const old = popupTrigger;
    if (old) { old.setAttribute('aria-expanded', 'false'); old.removeAttribute('aria-activedescendant'); }
    if (!popover.hidden) { popover.hidden = true; emit('layer', { el: popover, open: false }); }
    popupTrigger = null;
    if (returnFocus && old?.isConnected) old.focus({ preventScroll: true });
  }
  function activeOption(index, dir = 1) {
    const options = [...popover.children];
    if (!options.length) return;
    popupActive = (index + options.length) % options.length;
    for (let n = 0; options[popupActive].disabled && n < options.length; n++) popupActive = (popupActive + dir + options.length) % options.length;
    options.forEach((b, i) => b.classList.toggle('active', i === popupActive));
    popupTrigger?.setAttribute('aria-activedescendant', options[popupActive].id);
    options[popupActive].scrollIntoView({ block: 'nearest' });
  }
  function chooseOption(label) {
    const trigger = popupTrigger;
    if (!trigger) return;
    trigger.querySelector('.styled-select-value').textContent = label;
    if (trigger.hasAttribute('data-palette-select')) setAppearance({ palette: Object.keys(PALETTES).find(k => PALETTES[k] === label) });
    hideSelect(true);
    applyFilters();
  }
  function showSelect(trigger) {
    if (popupTrigger === trigger) { hideSelect(); return; }
    hideSelect(); hideContext();
    popupTrigger = trigger;
    const labels = trigger.dataset.options.split('|');
    const current = trigger.querySelector('.styled-select-value').textContent;
    popover.replaceChildren(...labels.map((label, i) => {
      const o = document.createElement('button');
      o.type = 'button'; o.className = 'menu-item styled-select-option'; o.id = 'select-option-' + i; o.role = 'option'; o.tabIndex = -1;
      o.disabled = label.includes('不可用');
      o.setAttribute('aria-selected', String(label === current));
      o.innerHTML = `<span class="menu-check">${label === current ? I.check : ''}</span><span>${esc(label)}</span>`;
      o.addEventListener('pointerenter', () => activeOption(i));
      o.addEventListener('click', () => chooseOption(label));
      return o;
    }));
    popover.setAttribute('aria-label', trigger.getAttribute('aria-label'));
    popover.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    trigger.setAttribute('aria-controls', 'select-popover');
    placeSelect();
    activeOption(Math.max(0, labels.indexOf(current)));
    emit('layer', { el: popover, open: true });
    trackSelect();
  }
  function placeSelect() {
    const r = popupTrigger.getBoundingClientRect(), width = Math.min(Math.max(r.width, 180), innerWidth - 24);
    popover.style.width = width + 'px';
    popover.style.left = clamp(r.left, 12, innerWidth - width - 12) + 'px';
    const height = popover.getBoundingClientRect().height;
    const below = r.bottom + height + 10 <= innerHeight;
    popover.style.top = (below ? r.bottom + 6 : Math.max(8, r.top - height - 6)) + 'px';
    popover.dataset.side = below ? 'bottom' : 'top';
    popover.style.setProperty('--origin-x', (r.left + r.width / 2 - parseFloat(popover.style.left)) + 'px');
  }
  // The popover is fixed-positioned, so follow its trigger while open: a theme switch, a window
  // drag or a scroll moves the trigger without any event the popover would otherwise hear.
  let popupFrame = 0;
  function trackSelect() {
    cancelAnimationFrame(popupFrame);
    let last = '';
    const tick = () => {
      if (!popupTrigger || popover.hidden) return;
      if (!popupTrigger.isConnected || !popupTrigger.getClientRects().length) { hideSelect(); return; }
      const r = popupTrigger.getBoundingClientRect();
      const key = [r.left, r.top, r.width, r.height, popover.offsetHeight, innerWidth, innerHeight].join();
      if (key !== last) { last = key; placeSelect(); }
      popupFrame = requestAnimationFrame(tick);
    };
    tick();
  }
  function hideContext(returnFocus = false) {
    if (context.hidden) return;
    const old = context.returnTarget;
    context.hidden = true;
    emit('layer', { el: context, open: false });
    if (returnFocus && old?.isConnected) old.focus({ preventScroll: true });
  }
  function openContext(x, y, target) {
    hideSelect(); launcher.hidden = true; wsMenu.hidden = true;
    context.returnTarget = target instanceof HTMLElement ? target : main;
    const file = target?.closest?.('[data-file]'), inst = target?.closest?.('.instance-row:not(.list-header)');
    if (file) { $$('[data-file]').forEach(r => { const on = r === file; r.classList.toggle('selected', on); r.setAttribute('aria-selected', String(on)); }); syncFileCount(); }
    $('#context-target').textContent = file?.dataset.file || inst?.dataset.name || (target?.closest?.('[data-files-area]') ? '当前目录 · services' : target?.closest?.('.app-window') ? $('.window-title', target.closest('.app-window')).textContent : '桌面');
    context.hidden = false;
    const b = context.getBoundingClientRect();
    context.style.left = clamp(x, 8, innerWidth - b.width - 8) + 'px';
    context.style.top = clamp(y, 8, innerHeight - b.height - 8) + 'px';
    context.style.setProperty('--origin-x', (x - parseFloat(context.style.left)) + 'px');
    context.style.setProperty('--origin-y', (y - parseFloat(context.style.top)) + 'px');
    $('.menu-item', context).focus({ preventScroll: true });
    emit('layer', { el: context, open: true });
  }
  function toggleLayer(el, show = el.hidden) {
    if (el.hidden === !show) return;
    el.hidden = !show;
    if (el === wsMenu) {
      const trigger = $('#workspace-trigger');
      trigger.setAttribute('aria-expanded', String(show));
      // drops from its icon in the topbar: centred under it, kept inside the desktop
      if (show) {
        const r = trigger.getBoundingClientRect(), d = desktop.getBoundingClientRect(), w = wsMenu.offsetWidth;
        const x = clamp(r.left + r.width / 2 - w / 2 - d.left, 8, d.width - w - 8);
        wsMenu.style.left = x + 'px';
        wsMenu.style.setProperty('--origin-x', (r.left + r.width / 2 - d.left - x) + 'px');
      }
    }
    if (show && el === launcher) { $('#launcher-search').value = ''; filterLauncher(); setTimeout(() => $('#launcher-search').focus({ preventScroll: true }), 30); }
    emit('layer', { el, open: show });
  }
  function closeLayers() { hideSelect(); hideContext(); toggleLayer(launcher, false); toggleLayer(wsMenu, false); }
  function filterLauncher() {
    const q = $('#launcher-search').value.trim();
    $$('.launcher-item').forEach(b => { b.hidden = q && !b.dataset.name.includes(q); });
  }

  let modalReturn = null, modalInert = [];
  function openDialog(trigger, title = '创建实例') {
    closeLayers();
    modalReturn = trigger instanceof HTMLElement ? trigger : null;
    $('#dialog-title').textContent = title;
    $('#dialog-submit').textContent = title === '删除确认' ? '确认删除' : title === '移入回收区' ? '移入回收区' : title.replace('…', '');
    $('#dialog-submit').classList.toggle('danger', /删除|回收/.test(title));
    $('#dialog-submit').classList.toggle('primary', !/删除|回收/.test(title));
    $('#dialog-error').hidden = true;
    $('#dialog-name').removeAttribute('aria-invalid');
    $('#dialog-name').value = title === '重命名' ? ($('[data-file].selected')?.dataset.file || '') : '';
    dialog.hidden = false;
    modalInert = [...desktop.children].filter(el => el !== dialog && !el.inert);
    modalInert.forEach(el => { el.inert = true; });
    $('#dialog-name').focus({ preventScroll: true });
    emit('layer', { el: dialog, open: true });
  }
  function closeDialog() {
    hideSelect();
    dialog.hidden = true;
    modalInert.forEach(el => { el.inert = false; });
    modalInert = [];
    if (modalReturn?.isConnected) modalReturn.focus({ preventScroll: true });
    modalReturn = null;
    emit('layer', { el: dialog, open: false });
  }

  const TOAST_TITLE = { info: '提示', success: '已完成', warning: '需要注意', error: '操作结果尚未确认' };
  function toast(message, kind = 'info', opts = {}) {
    const card = document.createElement('section');
    card.className = 'app-toast';
    card.dataset.kind = kind;
    card.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    card.innerHTML = `<span class="toast-symbol">${kind === 'success' ? I.check : kind === 'info' ? I.info : I.alert}</span><div class="toast-body"><strong>${esc(opts.title || TOAST_TITLE[kind])}</strong><p>${esc(message)}</p>${opts.action ? `<button type="button" class="btn subtle small toast-action">${esc(opts.action.label)}</button>` : ''}</div><button type="button" class="toast-close" aria-label="关闭提示">${I.x}</button>`;
    const dismiss = () => { if (!card.isConnected || card.classList.contains('leaving')) return; card.classList.add('leaving'); setTimeout(() => card.remove(), state.reduceMotion ? 0 : 180); };
    $('.toast-close', card).addEventListener('click', dismiss);
    if (opts.action) $('.toast-action', card).addEventListener('click', () => { opts.action.fn?.(); dismiss(); });
    const stack = $('#toast-stack');
    while (stack.children.length >= 3) stack.firstElementChild.remove();
    stack.append(card);
    // Errors stay until dismissed; confirmations time out.
    if (kind !== 'error') setTimeout(dismiss, 5200);
    emit('toast', card);
    return card;
  }

  /* ---------- Instances: filters & selection ---------- */
  let sidebarFilter = 'all';
  function selection() {
    const visible = $$('#instance-rows > .instance-row:not([hidden]) input');
    const n = visible.filter(b => b.checked).length;
    $('#selection-count').textContent = `已选 ${n} 项`;
    $('#select-all').checked = n > 0 && n === visible.length;
    $('#select-all').indeterminate = n > 0 && n < visible.length;
    $('#batch-action').disabled = !n;
    $$('#instance-rows > .instance-row').forEach(r => r.classList.toggle('selected', $('input', r).checked));
  }
  function applyFilters() {
    const statusMap = { '运行中': 'running', '已停止': 'stopped', '离线': 'offline' };
    const q = $('#instance-search').value.trim().toLowerCase();
    const f = Object.fromEntries($$('[data-filter]').map(b => [b.dataset.filter, b.querySelector('.styled-select-value').textContent]));
    let count = 0;
    $$('#instance-rows > .instance-row').forEach(row => {
      const d = row.dataset;
      const show = d.name.toLowerCase().includes(q) && (sidebarFilter === 'all' || d.status === sidebarFilter)
        && (!statusMap[f.status] || d.status === statusMap[f.status]) && (f.node === '全部节点' || d.node === f.node)
        && (f.group === '全部分组' || d.group === f.group) && (f.tag === '全部标签' || d.tag === f.tag);
      row.hidden = !show;
      if (show) count++;
    });
    // the sidebar's 节点 list mirrors the 节点 dropdown (either one can set it)
    $$('[data-node-filter]').forEach(b => b.classList.toggle('selected', b.dataset.nodeFilter === f.node));
    $$('.instances-browser .sidebar-list[data-indicator]').forEach(updateIndicator);
    $('#instances-empty').hidden = !!count;
    $('#instance-list').hidden = !count;
    $('#instance-count').textContent = `${count} 个实例`;
    $('#instance-total').textContent = count;
    selection();
  }
  function clearFilters() {
    $('#instance-search').value = '';
    sidebarFilter = 'all';
    $$('[data-filter]').forEach(b => { b.querySelector('.styled-select-value').textContent = b.dataset.options.split('|')[0]; });
    $$('[data-instance-filter]').forEach(b => b.classList.toggle('selected', b.dataset.instanceFilter === 'all'));
    applyFilters();
    updateIndicators();
  }
  function syncFileCount() {
    const n = $$('[data-file].selected').length;
    $('#file-count').textContent = `${FILES.length} 项 · 已选 ${n} 项`;
  }
  // own = only within the button's own list (the 实例中心 sidebar holds two independent filters:
  // status and node); otherwise one selection spans the whole sidebar (文件 / 设置 navigation).
  function selectInList(btn, own = false) {
    const list = btn.closest('.sidebar-list, .resource-sidebar');
    $$('.sidebar-item', own ? list : btn.closest('.resource-sidebar')).forEach(b => b.classList.toggle('selected', b === btn));
    $$('[data-indicator]', btn.closest('.resource-sidebar')).forEach(updateIndicator);
    return list;
  }

  /* ---------- Events ---------- */
  document.addEventListener('click', e => {
    const t = e.target.closest('button');
    if (!t || t.disabled || t.closest('blora-demo-bar')) return;
    if (t.hasAttribute('data-toast')) toast(t.dataset.toast, t.dataset.toastKind || 'info');
    if (t.dataset.openScene) setScene(t.dataset.openScene);
    if (t.dataset.openSecondary) { setSecondary(t.dataset.openSecondary); showWindow(secondary); }
    if (t.hasAttribute('data-launcher')) { toggleLayer(wsMenu, false); toggleLayer(launcher); }
    if (t.hasAttribute('data-options')) showSelect(t);
    if (t.dataset.openDialog) openDialog(t, t.dataset.openDialog);
    if (t.id === 'close-dialog' || t.id === 'cancel-dialog') closeDialog();
    if (t.id === 'workspace-trigger') { toggleLayer(launcher, false); toggleLayer(wsMenu); }
    if (t.dataset.workspace) {
      for (const k of ['aria-label', 'title']) $('#workspace-trigger').setAttribute(k, `工作区：${t.dataset.workspace}`);
      $$('[data-workspace]').forEach(b => b.setAttribute('aria-checked', String(b === t)));
      closeLayers();
      toast(`已切换到「${t.dataset.workspace}」（示例反馈）`);
    }
    if (t.dataset.menuAction) {
      const a = t.dataset.menuAction;
      hideContext(true);
      if (a === '重命名' || a === '新建目录') openDialog(context.returnTarget, a);
      else if (a === '移入回收区') toast(`「${$('#context-target').textContent}」已移入回收区（示例）。`, 'warning', { title: '已移入回收区', action: { label: '撤销', fn: () => toast('已撤销（示例反馈）') } });
      else toast(`${a}：${$('#context-target').textContent}（示例反馈）`);
    }
    const win = t.closest('.app-window');
    if (t.dataset.winAction && win) {
      if (t.dataset.winAction === 'maximize') toggleMaximize(win);
      else hideWindow(win, t.dataset.winAction === 'close' ? 'closed' : 'minimized');
    }
    if (t.classList.contains('view-tab-button')) selectTab(t.closest('.view-tab'));
    if (t.classList.contains('view-tab-close')) {
      const tabEl = t.closest('.view-tab'), list = tabEl.closest('.view-tabs');
      const wasSelected = tabEl.classList.contains('selected');
      tabEl.remove();
      if (wasSelected) selectTab($('.view-tab', list));
      updateIndicator(list);
    }
    if (t.classList.contains('view-tab-add')) {
      const list = t.closest('.view-tabs');
      if ($$('.view-tab', list).length >= 5) { toast('演示最多展示 5 个标签。', 'warning'); return; }
      t.insertAdjacentHTML('beforebegin', tab('新标签', false));
      selectTab(t.previousElementSibling);
    }
    if (t.dataset.instanceFilter) { sidebarFilter = t.dataset.instanceFilter; selectInList(t, true); applyFilters(); }
    if (t.dataset.nodeFilter) { $('[data-filter=node] .styled-select-value').textContent = t.dataset.nodeFilter; selectInList(t, true); applyFilters(); }
    if (t.hasAttribute('data-location') || t.hasAttribute('data-settings-nav')) selectInList(t);
    if (t.id === 'clear-filters') clearFilters();
    if (t.dataset.view) {
      $('#instance-list').classList.toggle('cards', t.dataset.view === 'cards');
      $$('[data-view]').forEach(b => b.setAttribute('aria-pressed', String(b === t)));
      updateIndicator(t.closest('[data-indicator]'));
    }
    if (t.dataset.setTheme) setAppearance({ theme: t.dataset.setTheme });
    if (t.dataset.setSkin) setAppearance({ skin: t.dataset.setSkin });
    if (t.id === 'batch-action') toast('批量操作已提交，请在任务中心查看进度（示例反馈）。', 'success');
    if (t.classList.contains('crumb')) toast(`已定位到 ${t.textContent || '根目录'}（示例反馈）`);
  });

  document.addEventListener('pointerdown', e => {
    if (e.target.closest('blora-demo-bar')) return;
    if (!e.target.closest('[data-options], #select-popover')) hideSelect();
    if (!e.target.closest('#context-menu')) hideContext();
    if (!e.target.closest('#workspace-menu, #workspace-trigger')) toggleLayer(wsMenu, false);
    if (!e.target.closest('#launcher, [data-launcher]')) toggleLayer(launcher, false);
    const win = e.target.closest('.app-window');
    if (win) focusWindow(win);
    const file = e.target.closest('[data-file]');
    if (file && e.button === 0) {
      const multi = e.metaKey || e.ctrlKey;
      $$('[data-file]').forEach(r => { const on = multi ? (r === file ? !r.classList.contains('selected') : r.classList.contains('selected')) : r === file; r.classList.toggle('selected', on); r.setAttribute('aria-selected', String(on)); });
      syncFileCount();
    }
  });
  document.addEventListener('dblclick', e => {
    const file = e.target.closest('[data-file]');
    if (file) toast(file.dataset.kind === 'dir' ? `打开目录 ${file.dataset.file}（示例反馈）` : `已在编辑器中打开 ${file.dataset.file}（示例反馈）`);
    const icon = e.target.closest('.desktop-icon');
    if (icon) icon.click();
  });

  document.addEventListener('keydown', e => {
    if (e.target.closest?.('blora-demo-bar')) return;
    if (popupTrigger && e.target === popupTrigger) {
      if (['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' ', 'Escape'].includes(e.key)) e.preventDefault();
      if (e.key === 'ArrowDown') activeOption(popupActive + 1);
      if (e.key === 'ArrowUp') activeOption(popupActive - 1, -1);
      if (e.key === 'Home') activeOption(0);
      if (e.key === 'End') activeOption(popover.children.length - 1, -1);
      if (e.key === 'Enter' || e.key === ' ') popover.children[popupActive]?.click();
      if (e.key === 'Escape') hideSelect(true);
      if (e.key === 'Tab') hideSelect();
      return;
    }
    const trigger = e.target.closest?.('[data-options]');
    if (trigger && ['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) { e.preventDefault(); showSelect(trigger); return; }
    if (!context.hidden) {
      const items = $$('.menu-item:not(:disabled)', context), i = items.indexOf(document.activeElement);
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
        e.preventDefault();
        items[e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
      }
      if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); hideContext(true); }
      return;
    }
    if (!dialog.hidden) {
      if (e.key === 'Escape') { e.preventDefault(); closeDialog(); return; }
      if (e.key === 'Tab') {
        const items = $$('button:not(:disabled), input:not(:disabled), textarea:not(:disabled)', dialog);
        const i = items.indexOf(document.activeElement);
        if (e.shiftKey && i <= 0) { e.preventDefault(); items.at(-1).focus(); }
        else if (!e.shiftKey && i === items.length - 1) { e.preventDefault(); items[0].focus(); }
      }
      return;
    }
    if (e.key === 'Escape') { closeLayers(); return; }
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      const r = document.activeElement.getBoundingClientRect();
      openContext(r.left + 12, r.bottom, document.activeElement);
      return;
    }
    const typing = e.target.closest?.('input, textarea, [contenteditable]');
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'd') setAppearance({ theme: state.theme === 'dark' ? 'light' : 'dark' });
    if (k === 't') { const keys = Object.keys(SKINS); setAppearance({ skin: keys[(keys.indexOf(state.skin) + (e.shiftKey ? keys.length - 1 : 1)) % keys.length] }); }
    if (k === 'w') setAppearance({ wallpaper: state.wallpaper === 'product' ? 'theme' : 'product' });
    if (k === 'i') setAppearance({ icons: state.icons === 'classic' ? 'new' : 'classic' });
    if (k === 'g') { const keys = LICONS.slice(0, 3), i = Math.max(0, keys.indexOf(state.licon)); setAppearance({ licon: keys[(i + (e.shiftKey ? 2 : 1)) % 3] }); }
    if (k === 'p') { const keys = Object.keys(PALETTES); setAppearance({ palette: keys[(keys.indexOf(state.palette) + (e.shiftKey ? keys.length - 1 : 1)) % keys.length] }); }
    if (k === 'h') bar.toggle();
    if (['1', '2', '3'].includes(k)) setScene(Object.keys(SCENES)[+k - 1]);
  });

  desktop.addEventListener('contextmenu', e => {
    if (e.target.closest('input, textarea, .terminal')) return;
    e.preventDefault();
    openContext(e.clientX, e.clientY, e.target);
  });
  $('#instance-search').addEventListener('input', applyFilters);
  $('#launcher-search').addEventListener('input', filterLauncher);
  $('#select-all').addEventListener('change', e => { $$('#instance-rows > .instance-row:not([hidden]) input').forEach(b => { b.checked = e.target.checked; }); selection(); });
  $('#instance-rows').addEventListener('change', selection);
  $('[data-terminal-form]').addEventListener('submit', e => { e.preventDefault(); toast('这是外观样本，不会发送真实命令。', 'warning'); });
  $('#sample-form').addEventListener('submit', e => {
    e.preventDefault();
    const v = $('#dialog-name').value.trim();
    if (!v || v.includes('/')) { $('#dialog-error').hidden = false; $('#dialog-name').setAttribute('aria-invalid', 'true'); $('#dialog-name').focus(); return; }
    const title = $('#dialog-title').textContent;
    closeDialog();
    toast(`「${v}」已${title === '重命名' ? '重命名' : '保存'}（示例反馈，不创建实际资源）。`, 'success');
  });
  // URL-driven overlays stay pinned until the first real interaction (headless captures fire resize).
  let pinned = ['menu', 'select'].some(k => params.get(k) === '1');
  ['pointerdown', 'keydown', 'wheel'].forEach(t => addEventListener(t, () => { pinned = false; }, { capture: true, once: true }));
  document.addEventListener('scroll', e => { if (pinned) return; if (!popover.contains(e.target)) hideSelect(); hideContext(); }, true);
  addEventListener('resize', () => { if (pinned) return; hideSelect(); hideContext(); });
  [main, secondary].forEach(makeDraggable);

  function tick() {
    const now = new Date();
    $('#clock-date').textContent = `${now.getMonth() + 1}月${now.getDate()}日 周${'日一二三四五六'[now.getDay()]}`;
    $('#clock-time').textContent = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  }
  tick();
  setInterval(tick, 15000);

  function demoOpen(what) {
    if (what === 'launcher') { toggleLayer(wsMenu, false); toggleLayer(launcher); }
    if (what === 'menu') { const r = main.getBoundingClientRect(); openContext(r.left + r.width * .52, r.top + r.height * .42, $('.resource-main', $(`.scene[data-scene="${state.scene}"]`)) || main); }
    if (what === 'select') { const trig = $(`.scene[data-scene="${state.scene}"] [data-options]`); if (trig) showSelect(trig); }
    if (what === 'dialog') openDialog(null, '创建实例');
    if (what === 'error') toast('网络连接失败。请刷新状态后再重试。', 'error');
    if (what === 'success') toast('备份计划已保存，下次运行：今天 23:00。', 'success');
  }

  window.Blora = { CORE, ASSETS, I, state, PALETTES, SKINS, $, $$, emit, toast, setAppearance, setScene, focusWindow, openDialog, updateIndicators, demoOpen, registerSkin,
    on(name, fn) { const h = e => fn(e.detail); document.addEventListener('blora:' + name, h); return () => document.removeEventListener('blora:' + name, h); } };
  // Skin scripts load after this one (defer order); mount once they have all registered.
  document.addEventListener('DOMContentLoaded', () => { domReady = true; mountSkin(); }, { once: true });

  setAppearance({});
  setScene(state.scene);
  focusWindow(secondary);
  if (params.get('max') === '1') { toggleMaximize(main); focusWindow(main); }
  if (params.get('focus') === 'main') focusWindow(main);
  requestAnimationFrame(() => { updateIndicators(); ROOT.dataset.ready = ''; emit('ready'); });
  // Param-driven overlays open after the first layout/resize settles, so they are not dismissed.
  setTimeout(() => {
    if (params.get('dialog') === '1') openDialog(null);
    if (params.get('toast') === '1') toast('网络连接失败。请刷新状态后再重试。', 'error');
    if (params.get('toast') === '2') { toast('备份计划已保存，下次运行：今天 23:00。', 'success'); toast('网络连接失败。请刷新状态后再重试。', 'error'); }
    if (params.get('launcher') === '1') toggleLayer(launcher, true);
    if (params.get('workspace') === '1') toggleLayer(wsMenu, true);
    if (params.get('view') === 'cards') $('[data-view="cards"]').click();
    if (params.has('q')) { $('#instance-search').value = params.get('q'); applyFilters(); }
    if (params.get('menu') === '1') demoOpen('menu');
    if (params.get('select') === '1') demoOpen('select');
  }, 350);
})();
