const { isOriginalDownloadFile, hasDownloadRestriction } = require('./file-access');
const { EXPORT_FORMATS, emptyCatalog, entryKey, normalizeSelection, buildTaskFiles } = require('./selection-model');

// 引入浏览器兼容层
// Firefox (Manifest V3 with scripts): browser.js 通过 manifest.json 的 scripts 数组加载
// Chrome/Edge (Manifest V3 with service_worker): 使用 importScripts 加载
if (typeof importScripts !== 'undefined') {
  // Service Worker 环境 (Chrome/Edge)
  importScripts('browser.js');
}

// 石墨文档 API 配置
const SHIMO_API = {
  ROOT: 'https://shimo.im/lizard-api/files',
  LIST: 'https://shimo.im/lizard-api/files?folder=%s',
  SPACE: 'https://shimo.im/panda-api/file/spaces?orderBy=updatedAt',
  PINNED_SPACE: 'https://shimo.im/panda-api/file/pinned_spaces',
  EXPORT: 'https://shimo.im/lizard-api/office-gw/files/export?fileGuid=%s&type=%s',
  QUERY: 'https://shimo.im/lizard-api/office-gw/files/export/progress?taskId=%s'
};

const DEFAULT_TIMESTAMP_FORMAT = 'YYYY-MM-DD_HH-mm';
const DEFAULT_SUBFOLDER = '我的石墨文档';

// 石墨文档导出支持矩阵
const EXPORT_SUPPORT_MATRIX = {
  newdoc: ['md', 'jpg', 'docx', 'pdf'],
  modoc: ['docx', 'wps', 'pdf'],
  mosheet: ['xlsx'],
  presentation: ['pptx', 'pdf'],
  mindmap: ['xmind', 'jpg']
};

const UNSUPPORTED_TYPES = ['table', 'board', 'form'];

// 通用请求函数，添加必要的头部
async function makeRequest(url, options = {}) {
  // 模拟真实浏览器的请求头
  const defaultHeaders = {
    'Referer': 'https://shimo.im/desktop',
    'Accept': 'application/nd.shimo.v2+json, text/plain, */*',
    'X-Requested-With': 'SOS 2.0',
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
  };

  const requestOptions = {
    method: 'GET',
    credentials: 'include', // 关键: 让浏览器自动携带已设置的 cookies
    ...options,
    headers: {
      ...defaultHeaders,
      ...options.headers
    },
    signal: abortController.signal
  };

  return fetch(url, requestOptions);
}

// 全局状态
let exportState = {
  isExporting: false,
  isPaused: false,
  scope: 'all',
  taskId: null,
  totalFiles: 0,
  currentFileIndex: 0,
  fileList: [], // Each file will now have a 'status' property: pending, in_progress, success, failed
  exportType: 'auto',
  typeExportSettings: {},
  subfolder: DEFAULT_SUBFOLDER,
  preserveFileTimes: false,
  fileTimeFormat: DEFAULT_TIMESTAMP_FORMAT,
  fileTimeSource: 'createdAt',
  activeDownloadIds: [],
  logs: [],
};
let catalog = emptyCatalog();
let selectionDraft = { catalogRevision: null, selectedIds: [] };
let isScanning = false;
let runningExport = null;
let mutationQueue = Promise.resolve();
let abortController = new AbortController();
const pendingDownloadPathsByUrl = new Map();
const downloadFilenameOverrides = new Map();
const activeDownloadWaiters = new Map();

const defaultState = JSON.parse(JSON.stringify(exportState));

// --- 状态管理 ---
async function saveState() {
  await browser.storage.local.set({ exportState });
  sendMessageToPopup({ action: 'taskStateChanged', data: getUiState() });
}

function getUiState() {
  return { ...exportState, isScanning,
    catalogTotal: catalog.revision ? catalog.files.length : exportState.fileList.length,
    catalogTeamTotal: catalog.revision ? catalog.files.filter(file => file.folderPath.startsWith('团队空间/')).length : null,
    failedFiles: exportState.fileList.filter(file => file.status === 'failed') };
}

function runExport() {
  if (!runningExport) {
    runningExport = exportFiles().finally(() => { runningExport = null; });
  }
  return runningExport;
}

async function loadState() {
  try {
    const result = await browser.storage.local.get(['exportState', 'fileInfo', 'totalFiles', 'catalog', 'selectionDraft']);
    if (result.catalog?.revision && Array.isArray(result.catalog.files) && Array.isArray(result.catalog.folders)) {
      catalog = result.catalog;
      selectionDraft = { catalogRevision: catalog.revision,
        selectedIds: normalizeSelection(catalog, result.selectionDraft?.selectedIds || []) };
    }
    if (result.exportState) {
      Object.assign(exportState, result.exportState);
      if (!catalog.revision && !exportState.taskId && (!exportState.fileList || exportState.fileList.length === 0) && result.fileInfo) {
        exportState.fileList = result.fileInfo.fileList;
        exportState.totalFiles = result.fileInfo.totalFiles;
      }
      sendLog('任务状态已从存储中加载。');
    }
  } catch (error) {
    sendLog('加载之前的状态失败。');
  }
}

// 初始化
const stateReady = (async () => {
  await loadState();
  await recoverInterruptedDownloadState();
  if (exportState.isExporting && !exportState.isPaused) {
    sendLog('检测到中断的导出任务，正在恢复...');
    runExport();
  }
})();

browser.downloads.onChanged.addListener((delta) => {
  const waiter = activeDownloadWaiters.get(delta.id);
  if (delta.error?.current || delta.state?.current === 'interrupted' || delta.state?.current === 'complete') {
    downloadFilenameOverrides.delete(delta.id);
  }
  if (!waiter) return;

  if (delta.error?.current || delta.state?.current === 'interrupted') {
    activeDownloadWaiters.delete(delta.id);
    waiter?.cleanup?.();
    waiter?.reject(new Error(delta.error?.current || '下载被中断'));
    return;
  }

  if (delta.state?.current === 'complete') {
    activeDownloadWaiters.delete(delta.id);
    waiter?.cleanup?.();
    waiter?.resolve();
  }
});

browser.downloads.onCreated.addListener((downloadItem) => {
  const targetPath = consumePendingDownloadPath(downloadItem.url);
  if (!targetPath) return;
  downloadFilenameOverrides.set(downloadItem.id, targetPath);
});

browser.downloads.onDeterminingFilename.addListener((downloadItem) => {
  const targetPath = downloadFilenameOverrides.get(downloadItem.id);
  if (!targetPath) return undefined;
  downloadFilenameOverrides.delete(downloadItem.id);
  return { filename: targetPath, conflictAction: 'uniquify' };
});

const { normalizeAvatarUrl } = require('./account-model');
const { createAvatarRequestSetup } = require('./avatar-request');
const prepareAvatarRequest = createAvatarRequestSetup(browser);

// 获取用户信息
async function getUserInfo() {
  try {
    const response = await makeRequest('https://shimo.im/lizard-api/users/me');
    if (!response.ok) {
      return { success: false, status: response.status, error: `HTTP ${response.status}` };
    }
    const userData = await response.json();

    if (userData.errorCode && Number(userData.errorCode) !== 0) {
      return {
        success: false,
        error: userData.error || `业务错误: ${userData.errorCode}`
      };
    }
    
    // 头像会跳转到防盗链 CDN，需先准备本扩展专用的图片来源头。
    if (userData.avatar) {
      try { await prepareAvatarRequest(); }
      catch { console.warn('头像请求规则配置失败，将使用昵称首字回退'); }
    }
    return {
      success: true,
      data: {
        id: userData.id,
        name: userData.name,
        email: userData.email,
        avatarUrl: normalizeAvatarUrl(userData.avatar)
      }
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

// 监听来自 popup 的消息
browser.runtime.onMessage.addListener(async (message) => {
  await stateReady;
  if (message.action === 'getUiState') return { success: true, data: getUiState() };
  if (message.action === 'getSelectionState') {
    return { success: true, data: { catalog, selectionDraft, task: getUiState() } };
  }
  if (message.action === 'getUserInfo') return getUserInfo();
  const actions = {
    getFileInfo: () => handleGetFileInfo(),
    startExport: () => handleStartExport(message.data),
    togglePause: async () => { await handleTogglePause(message.data); return { success: true }; },
    retryFailedFiles: () => handleRetryFailedFiles(),
    resetExport: () => handleResetExport(),
    saveSelection: async () => {
      if (message.data?.catalogRevision !== catalog.revision || !catalog.revision) {
        throw new Error('文件列表已变化，请刷新后重新选择。');
      }
      if (!Array.isArray(message.data.selectedIds)) throw new Error('选择范围无效。');
      const next = { catalogRevision: catalog.revision, selectedIds: normalizeSelection(catalog, message.data.selectedIds) };
      await browser.storage.local.set({ selectionDraft: next });
      selectionDraft = next;
      return { success: true, data: selectionDraft };
    }
  };
  if (!actions[message.action]) return undefined;
  // 多窗口请求按顺序修改状态；导出队列本身独立运行。
  const operation = mutationQueue.then(actions[message.action]);
  mutationQueue = operation.catch(() => {});
  try { return await operation; }
  catch (error) { return { success: false, error: error.message }; }
});

// 处理取消并重置任务的请求
async function handleResetExport() {
  sendLog('正在取消所有任务并清除状态...');
  
  exportState.isExporting = false;
  exportState.isPaused = false;
  
  abortController.abort();
  abortController = new AbortController();
  await cancelTrackedDownloads();
  pendingDownloadPathsByUrl.clear();
  downloadFilenameOverrides.clear();
  for (const [downloadId, waiter] of activeDownloadWaiters.entries()) {
    waiter.cleanup?.();
    waiter.reject(new Error(`下载已取消 (ID: ${downloadId})`));
  }
  activeDownloadWaiters.clear();
  if (runningExport) await runningExport;

  exportState = JSON.parse(JSON.stringify(defaultState));
  await saveState();
  
  return { success: true, data: getUiState() };
}

// 同步 cookie
async function syncAllShimoCookies() {
  sendLog('开始同步所有 shimo.im cookies...');
  const cookies = await browser.cookies.getAll({ domain: 'shimo.im' });
  sendLog(`找到了 ${cookies.length} 个 cookies 来同步`);

  if (cookies.length === 0) {
      sendLog('警告: 未能从 shimo.im 域获取任何 cookies。请确保您已在该网站登录。');
      return;
  }

  for (const cookie of cookies) {
    const newCookie = {
      url: 'https://shimo.im' + (cookie.path || '/'),
      name: cookie.name,
      value: cookie.value,
      path: cookie.path,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      sameSite: cookie.sameSite
    };

    if (!cookie.hostOnly) {
      newCookie.domain = cookie.domain;
    }

    if (cookie.expirationDate && !cookie.session) {
      newCookie.expirationDate = cookie.expirationDate;
    }
    
    try {
      await browser.cookies.set(newCookie);
    } catch (error) {
      sendLog(`  设置 cookie: ${newCookie.name} 失败: ${error.message}`);
    }
  }
  
  sendLog('所有 shimo.im cookies 同步完成。');
  await new Promise(r => setTimeout(r, 200));
}

// 处理获取文件信息的请求
async function handleGetFileInfo() {
  if (exportState.isExporting) return { success: false, error: '请先完成或取消当前导出任务。' };
  isScanning = true;
  sendMessageToPopup({ action: 'taskStateChanged', data: getUiState() });
  try {
    sendLog('步骤 1: 开始同步 Cookies...');
    await syncAllShimoCookies();

    sendLog('步骤 2: 获取 shimo_sid...');
    const sidCookie = await browser.cookies.get({ url: 'https://shimo.im', name: 'shimo_sid' });
    if (!sidCookie) {
      throw new Error('未能获取 shimo_sid，请确保已登录石墨。');
    }
    sendLog('步骤 2: 已获取登录凭据');

    sendLog('步骤 3: 开始获取文件列表 (同时验证登录状态)...');
    const nextCatalog = await getAllFiles();
    const nextDraft = { catalogRevision: nextCatalog.revision,
      selectedIds: normalizeSelection(nextCatalog, selectionDraft.selectedIds) };
    const nextTask = { ...JSON.parse(JSON.stringify(defaultState)), logs: exportState.logs };
    await browser.storage.local.set({ catalog: nextCatalog, selectionDraft: nextDraft, exportState: nextTask,
      fileInfo: { totalFiles: nextCatalog.files.length, fileList: nextCatalog.files }, totalFiles: nextCatalog.files.length });
    catalog = nextCatalog;
    selectionDraft = nextDraft;
    exportState = nextTask;
    sendLog(`步骤 3: 成功获取 ${catalog.files.length} 个文件。`);
    return { success: true, data: { ...getUiState(), isScanning: false } };

  } catch (error) {
    let errorMessage = `后台错误: ${error.message}`;
    if (error.message.includes('401')) errorMessage = '登录凭据无效或已过期，请重新登录石墨。';
    else if (error.message.includes('403')) errorMessage = '无权访问文件列表，请检查账号权限。';
    else if (error.message.includes('未能获取 shimo_sid')) errorMessage = '请确保已登录石墨';
    
    sendLog(`获取文件信息时出错: ${error.stack}`);
    return { success: false, error: errorMessage };
  } finally {
    isScanning = false;
    sendMessageToPopup({ action: 'taskStateChanged', data: getUiState() });
  }
}

// 处理开始导出的请求
async function handleStartExport(data = {}) {
  if (exportState.isExporting || runningExport) return { success: false, error: '当前有任务在进行中。' };
  if (!EXPORT_FORMATS.includes(data.exportType)) throw new Error('不支持的导出格式。');
  const scope = data.scope || 'all';
  // 旧版本任务仍可全量导出；选择导出必须使用新扫描得到的目录。
  const source = catalog.revision ? catalog : { revision: 'legacy', files: exportState.fileList, folders: [] };
  if (scope === 'selected' && !catalog.revision) throw new Error('请先刷新文件列表，再选择导出内容。');
  const files = buildTaskFiles(source, { ...data, scope });
  const settings = await browser.storage.local.get(['subfolder', 'preserveFileTimes', 'fileTimeFormat', 'fileTimeSource', 'typeExportSettings']);
  const fileTimeSource = settings.fileTimeSource || 'off';
  const next = { ...JSON.parse(JSON.stringify(defaultState)),
    taskId: crypto.randomUUID(), scope, catalogRevision: source.revision,
    fileList: files, totalFiles: files.length, isExporting: true,
    exportType: data.exportType, typeExportSettings: settings.typeExportSettings || {},
    subfolder: typeof settings.subfolder === 'string' ? settings.subfolder : DEFAULT_SUBFOLDER,
    preserveFileTimes: Boolean(settings.preserveFileTimes) && fileTimeSource !== 'off',
    fileTimeFormat: settings.fileTimeFormat || DEFAULT_TIMESTAMP_FORMAT,
    fileTimeSource: fileTimeSource !== 'off' ? fileTimeSource : 'createdAt'
  };
  await browser.storage.local.set({ exportState: next });
  exportState = next;
  abortController = new AbortController();
  sendMessageToPopup({ action: 'taskStateChanged', data: getUiState() });
  runExport();
  return { success: true };
}

// 处理暂停/继续
async function handleTogglePause(data) {
  if (!exportState.isExporting) {
    sendComplete();
    return;
  }
  const next = { ...exportState, isPaused: Boolean(data?.isPaused) };
  await browser.storage.local.set({ exportState: next });
  if (!exportState.isExporting) return;
  exportState.isPaused = next.isPaused;
  sendLog(exportState.isPaused ? '导出已暂停' : '导出已继续');
  sendMessageToPopup({ action: 'taskStateChanged', data: getUiState() });
  if (!exportState.isPaused) runExport();
}

async function fetchSpacePage(url, label, firstPage = true) {
  const response = await makeRequest(url);
  if (!response.ok) throw new Error(`${label}: HTTP ${response.status}`);
  const data = response.status === 204 ? null : await response.json();
  if (data?.error || data?.success === false || (data?.errorCode && Number(data.errorCode) !== 0)) {
    throw new Error(`${label}接口返回错误`);
  }
  const spaces = Array.isArray(data) ? data : data?.spaces;
  if (Array.isArray(spaces) && spaces.every(space => space?.guid)) {
    return { spaces, next: data.next };
  }

  // 无团队时首页可能省略列表，但不能把未知响应或缺失的后续页当作扫描完成。
  if (firstPage && data === null) return { spaces: [] };
  if (firstPage && typeof data === 'object') {
    const empty = Object.entries(data).every(([key, value]) => {
      if (key === 'spaces') return value === null;
      if (key === 'next') return value === null || value === '';
      if (key === 'total' || key === 'count') return value === 0;
      if (key === 'hasMore') return value === false;
      return false;
    });
    if (empty) return { spaces: [] };
  }
  throw new Error(`${label}格式无效`);
}

// 获取所有文件列表
async function getAllFiles() {
  const allFiles = [];
  const folders = [{ id: 'personal', parentId: null, name: '个人空间' }, { id: 'teams', parentId: null, name: '团队空间' }];
  const seenFiles = new Set();
  const seenFolders = new Set(['personal', 'teams']);
  const issues = [];
  const teamSpacePrefix = '团队空间';
  
  async function getTeamSpaces() {
    const spacesMap = new Map(); // 使用 Map 来去重，key 为 guid
    
    // 1. 获取普通团队空间列表
    let nextUrl = SHIMO_API.SPACE;
    const visitedPages = new Set();
    while (nextUrl) {
      try {
        if (visitedPages.has(nextUrl)) throw new Error('团队空间分页存在循环');
        visitedPages.add(nextUrl);
        const { spaces, next } = await fetchSpacePage(nextUrl, '团队空间列表', visitedPages.size === 1);
        for (const space of spaces) spacesMap.set(space.guid, space);
        nextUrl = next ? (next.startsWith('http') ? next : `https://shimo.im${next}`) : '';
      } catch (error) {
        issues.push(error.message);
        sendLog(`获取团队空间列表时出错: ${error.message}，继续尝试获取置顶空间...`);
        break;
      }
    }
    
    // 2. 获取置顶团队空间列表
    try {
      const { spaces } = await fetchSpacePage(SHIMO_API.PINNED_SPACE, '置顶空间列表');
      for (const space of spaces) spacesMap.set(space.guid, space);
      sendLog(`从置顶空间接口获取到 ${spaces.length} 个空间`);
    } catch (error) {
      issues.push(error.message);
      sendLog(`获取置顶空间列表时出错: ${error.message}`);
    }
    
    // 3. 返回去重后的空间列表
    const uniqueSpaces = Array.from(spacesMap.values());
    sendLog(`合并后共获取到 ${uniqueSpaces.length} 个团队空间（已去重）`);
    return uniqueSpaces;
  }
  
  async function fetchFiles(folderId = '', currentPath = '', parentId = 'personal', ancestors = new Set()) {
    const url = folderId ? SHIMO_API.LIST.replace('%s', encodeURIComponent(folderId)) : SHIMO_API.ROOT;
    try {
      const response = await makeRequest(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      const files = await response.json();
      if (!Array.isArray(files)) throw new Error('文件列表格式无效');
      for (const file of files) {
        if (!file.guid || typeof file.name !== 'string' || typeof file.type !== 'string') throw new Error('文件信息缺少 ID、名称或类型');
        const sanitizedName = sanitizePathComponent(file.name);
        const key = entryKey(parentId, file.guid);
        if (file.type === 'folder') {
          const newPath = currentPath ? `${currentPath}/${sanitizedName}` : sanitizedName;
          if (ancestors.has(file.guid)) throw new Error('目录存在循环引用');
          if (seenFolders.has(key)) continue;
          seenFolders.add(key);
          folders.push({ id: key, parentId, name: file.name });
          await fetchFiles(file.guid, newPath, key, new Set([...ancestors, file.guid]));
        } else {
          if (seenFiles.has(key)) continue;
          seenFiles.add(key);
          allFiles.push({
            selectionId: key, folderId: parentId,
            id: file.guid,
            title: file.name,
            type: file.type,
            url: file.url || '',
            isCloudFile: Boolean(file.isCloudFile),
            nodeType: file.nodeType || null,
            subType: file.subType || '',
            downloadUrl: getFileDirectDownloadUrl(file),
            downloadable: getFileDownloadable(file),
            fileSize: file.fileSize || null,
            folderPath: currentPath,
            createdAt: file.createdAt || null,
            updatedAt: file.updatedAt || null
          });
        }
      }
    } catch (error) {
      issues.push(`${currentPath || "个人空间"}: ${error.message}`);
      sendLog(`获取文件夹内容失败 (ID: ${folderId}): ${error.message}`);
      if (error.message.includes('401') || error.message.includes('403') || error.message.includes('未登录')) {
        throw new Error('未能获取 shimo_sid，请确保已登录石墨。');
      }
    }
  }

  sendLog('开始获取个人空间文件列表...');
  await fetchFiles();
  sendLog('开始获取团队空间列表...');
  const teamSpaces = await getTeamSpaces();
  for (const space of teamSpaces) {
    const sanitizedSpaceName = sanitizePathComponent(space.name) || space.guid || '团队空间';
    const key = entryKey('teams', space.guid);
    folders.push({ id: key, parentId: 'teams', name: space.name || space.guid });
    await fetchFiles(space.guid, `${teamSpacePrefix}/${sanitizedSpaceName}`, key, new Set([space.guid]));
  }

  if (issues.length) throw new Error(`扫描未完成，已保留原列表。${issues[0]}`);
  return { revision: crypto.randomUUID(), files: allFiles, folders };
}

// 文件名处理
function sanitizePathComponent(name) {
  if (!name) return '';
  return name.replace(/[\\/<>:"|?*]/g, '_').trim().replace(/^\.+|\.+$/g, '');
}

function normalizeShimoUrl(url) {
  if (!url || typeof url !== 'string') return '';
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith('/')) return `https://shimo.im${url}`;
  return `https://shimo.im/${url}`;
}

function getFileDownloadable(file) {
  if (file?.permissions && typeof file.permissions.downloadable === 'boolean') {
    return file.permissions.downloadable;
  }

  const canDownload = file?.permissionsAndReasons?.canDownload;
  if (canDownload && typeof canDownload.value === 'boolean') {
    return canDownload.value;
  }

  return undefined;
}

function formatFileTimestamp(timestamp, format = DEFAULT_TIMESTAMP_FORMAT) {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  if (isNaN(date.getTime())) return '';
  const pad = (v) => String(v).padStart(2, '0');
  const tokens = {
    'YYYY': String(date.getFullYear()),
    'MM': pad(date.getMonth() + 1),
    'DD': pad(date.getDate()),
    'HH': pad(date.getHours()),
    'mm': pad(date.getMinutes()),
    'ss': pad(date.getSeconds())
  };
  return format.replace(/YYYY|MM|DD|HH|mm|ss/g, t => tokens[t] || t);
}

// 导出循环
async function exportFiles() {
  try {
    const filesToProcess = exportState.fileList;
    const totalCount = filesToProcess.length;

    for (let i = exportState.currentFileIndex; i < totalCount; i++) {
      while (exportState.isPaused && exportState.isExporting) await new Promise(resolve => setTimeout(resolve, 200));
      if (!exportState.isExporting) return;

      const file = filesToProcess[i];
      exportState.currentFileIndex = i;

      if (file.status !== 'pending') continue;
      
      file.status = 'in_progress';
      file.startTime = Date.now();
      await saveState();
      sendLog(`(进度 ${i + 1}/${totalCount}) 开始处理: ${file.title}`);

      try {
        if (hasDownloadRestriction(file)) throw new Error('没有原文件下载权限');
        if (isDirectDownloadFile(file)) {
          const originalDownloadUrl = getFileDirectDownloadUrl(file);
          if (!originalDownloadUrl) {
            throw new Error('未获取到原文件下载地址');
          }

          file.downloadUrl = originalDownloadUrl;
          file.actualExportType = getOriginalFileExtension(file) || file.subType || file.type || '';
          file.isOriginalDownload = true;
          const redirectUrls = await getDownloadRedirectUrls(originalDownloadUrl, file);
          await downloadFile(originalDownloadUrl, file, redirectUrls);
          file.status = 'success';
          file.endTime = Date.now();
          file.duration = file.endTime - file.startTime;
          sendLog(`原文件下载完成: ${file.title} (耗时: ${(file.duration/1000).toFixed(2)}s)`);
          sendProgress();
          continue;
        }

        const type = getFileExportType(file);
        if (!type) {
          file.status = 'success';
          const fullPath = file.folderPath ? `${file.folderPath}/${file.title}` : file.title;
          sendLog(`跳过不支持导出的文件类型 (${file.type}): ${fullPath}`);
          sendProgress();
          await saveState();
          continue;
        }

        const MAX_RETRIES = 1;
        let success = false;
        for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
          try {
            file.retryCount = attempt;
            if (attempt > 0) {
              sendLog(`重试中 (${attempt}/${MAX_RETRIES}): ${file.title}`);
              await new Promise(r => setTimeout(r, 2000));
            }
            const taskId = await getExportTaskId(file);
            const downloadUrl = await waitForExportComplete(taskId, file);
            if (!downloadUrl) throw new Error('导出超时');

            await downloadFile(downloadUrl, file);
            file.status = 'success';
            file.endTime = Date.now();
            file.duration = file.endTime - file.startTime;
            sendLog(`下载任务已提交: ${file.title} (耗时: ${(file.duration/1000).toFixed(2)}s)`);
            sendProgress();
            success = true;
            break;
          } catch (error) {
            if (error.name === 'AbortError') return;
            sendLog(`导出失败 (尝试 ${attempt + 1}): ${file.title} - ${error.message}`);
          }
        }
        if (!success) {
          file.status = 'failed';
          sendLog(`所有重试均失败，将 ${file.title} 标记为失败。`);
        }
      } catch (error) {
        file.status = 'failed';
        sendLog(`意外错误，将 ${file.title} 标记为失败: ${error.message}`);
      } finally {
        file.endTime = Date.now();
        file.duration = file.endTime - file.startTime;
        await saveState();
      }
      
      await new Promise(r => setTimeout(r, 3000 + Math.random() * 2000));
    }
    
    if (!exportState.isExporting) return;
    exportState.isExporting = false;
    const failedCount = exportState.fileList.filter(f => f.status === 'failed').length;
    if (failedCount > 0) sendLog(`导出流程完成，但有 ${failedCount} 个文件失败。`);
    else sendLog('所有文件均已成功导出！');

    await saveState();
    sendComplete();
  } catch (error) {
    if (error.name !== 'AbortError') {
      sendLog(`导出流程因意外错误而终止: ${error.message}`);
      exportState.isExporting = false;
      await saveState();
    }
  }
}

async function getExportTaskId(file) {
  const type = getFileExportType(file);
  const url = SHIMO_API.EXPORT.replace('%s', file.id).replace('%s', type);
  file.exportUrl = url;
  file.actualExportType = type; // 保存实际使用的导出类型用于下载
  const response = await makeRequest(url);
  if (!response.ok) throw new Error(`获取导出任务失败: HTTP ${response.status}`);
  const data = await response.json();
  if (!data.taskId) throw new Error('未获取到导出任务ID');
  return data.taskId;
}

// 获取文件最终导出的类型
function getFileExportType(file) {
  let fileType = file.type;
  
  // 统一映射到矩阵键名，确保与设置页面 data-type 一致
  if (fileType === 'ppt' || fileType === 'pptx') fileType = 'presentation';
  if (fileType === 'sheet') fileType = 'mosheet';

  // 如果是不支持的类型，直接返回 null
  if (UNSUPPORTED_TYPES.includes(fileType)) {
    return null;
  }

  let supportedFormats = EXPORT_SUPPORT_MATRIX[fileType];
  
  // 兜底逻辑：如果没有匹配到矩阵，尝试一些常见的映射
  if (!supportedFormats) {
    if (fileType.includes('sheet')) supportedFormats = EXPORT_SUPPORT_MATRIX.mosheet;
    else if (fileType.includes('ppt') || fileType.includes('pptx') || fileType.includes('presentation')) supportedFormats = EXPORT_SUPPORT_MATRIX.presentation;
    else if (fileType.includes('doc')) supportedFormats = EXPORT_SUPPORT_MATRIX.newdoc;
    else if (fileType.includes('mind')) supportedFormats = EXPORT_SUPPORT_MATRIX.mindmap;
  }

  if (!supportedFormats || supportedFormats.length === 0) {
    // 最后的兜底：如果是 auto 模式返回 md，否则返回用户选择的类型
    const fallback = exportState.exportType === 'auto' ? 'md' : exportState.exportType;
    return fallback === 'auto' ? 'md' : fallback;
  }

  // 获取设置中的类型，并确保它在支持列表中
  const getSetting = (type) => {
    const setting = exportState.typeExportSettings[type];
    return (setting && supportedFormats.includes(setting)) ? setting : null;
  };

  // 1. 如果全局选择 Auto
  if (exportState.exportType === 'auto') {
    // 优先使用设置中的 per-type 设置
    const setting = getSetting(fileType);
    if (setting) return setting;
    
    // 否则使用矩阵中的第一个
    return supportedFormats[0];
  }

  // 2. 如果全局选择特定格式 (仅对 newdoc 生效，其他类型依然走 Auto 逻辑)
  if (fileType === 'newdoc') {
    return supportedFormats.includes(exportState.exportType) ? exportState.exportType : supportedFormats[0];
  } else {
    // 非 newdoc 类型，按照设置中的类型导出，如果没有设置则取支持列表第一个
    const setting = getSetting(fileType);
    if (setting) return setting;
    
    return supportedFormats[0];
  }
}

function isDirectDownloadFile(file) {
  if (!file) return false;
  if (hasDownloadRestriction(file)) return false;
  return Boolean(getFileDirectDownloadUrl(file));
}

function getFileDirectDownloadUrl(file) {
  if (!file) return '';
  if (!isOriginalDownloadFile(file)) return '';

  const explicitUrl = normalizeShimoUrl(file.downloadUrl || '');
  if (explicitUrl) return explicitUrl;
  const fileGuid = file.guid || file.id;
  if (!fileGuid) return '';

  return `https://shimo.im/lizard-api/files/${encodeURIComponent(fileGuid)}/download`;
}

function getOriginalFileExtension(file) {
  const name = file?.title || '';
  const match = name.match(/\.([^.\/\\]+)$/);
  if (match) return match[1].toLowerCase();
  return '';
}

function stripKnownExtension(name, extension) {
  if (!name || !extension) return name;
  const escaped = extension.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return name.replace(new RegExp(`\\.${escaped}$`, 'i'), '');
}

async function getDownloadRedirectUrls(downloadUrl, file) {
  if (!downloadUrl || !downloadUrl.startsWith('https://shimo.im/')) {
    return [];
  }

  try {
    const response = await makeRequest(downloadUrl, { redirect: 'manual' });
    cancelResponseBody(response);

    if (response.status === 0 || response.type === 'opaqueredirect') {
      sendLog(`无法读取原文件跳转地址，继续使用石墨下载入口: ${file?.title || downloadUrl}`);
      return [];
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('Location');
      if (!location) {
        sendLog(`原文件下载接口未返回可读跳转地址，继续使用石墨下载入口: ${file?.title || downloadUrl}`);
        return [];
      }
      return [new URL(location, downloadUrl).href];
    }

    if (!response.ok) {
      throw new Error(`获取原文件下载地址失败: HTTP ${response.status}`);
    }
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    sendLog(`读取原文件跳转地址失败，继续使用石墨下载入口: ${error.message}`);
  }

  return [];
}

function cancelResponseBody(response) {
  try {
    response?.body?.cancel?.();
  } catch (error) {
    // 忽略取消响应流失败
  }
}

async function waitForExportComplete(taskId, file) {
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (exportState.isPaused) {
      sendLog('导出已暂停，等待继续...');
      while (exportState.isPaused) {
        await new Promise(r => setTimeout(r, 1000));
        if (!exportState.isExporting) return null;
      }
    }
    if (!exportState.isExporting) return null;

    const response = await makeRequest(SHIMO_API.QUERY.replace('%s', taskId));
    if (!exportState.isExporting) return null;
    if (response.status === 429) return null;
    if (!response.ok) throw new Error(`查询导出进度失败: HTTP ${response.status}`);

    const data = await response.json();
    if (data.status === 0 && data.data && data.data.downloadUrl) {
      file.downloadUrl = data.data.downloadUrl;
      return data.data.downloadUrl;
    }

    if (attempt < maxAttempts - 1) {
      const delay = Math.min(1000 * Math.pow(2, attempt), 16000) + Math.random() * 1000;
      await new Promise(r => setTimeout(r, delay));
    }
  }
  return null;
}

// 下载文件
async function downloadFile(downloadUrl, file, downloadUrlAliases = []) {
  let finalDownloadPath = '';
  let downloadId = null;
  let pendingDownloadUrls = [];
  try {
    let type = file.actualExportType;
    if (!type || type === 'auto') {
      type = exportState.exportType === 'auto' ? 'md' : exportState.exportType;
    }
    // 确保 type 绝对不会是 'auto'
    if (type === 'auto') type = 'md';

    let baseName = sanitizePathComponent(file.title) || '无标题';
    if (file.isOriginalDownload) {
      baseName = stripKnownExtension(baseName, type) || baseName;
    }

    if (exportState.preserveFileTimes && exportState.fileTimeSource !== 'off') {
      const formatted = formatFileTimestamp(file[exportState.fileTimeSource], exportState.fileTimeFormat);
      if (formatted) baseName = `${baseName}__${formatted}`;
    }

    const fileName = type ? `${baseName}.${type}` : baseName;
    const relativeFolderPath = file.folderPath || '';
    const rootSubfolder = sanitizePathComponent(exportState.subfolder);

    finalDownloadPath = fileName;
    if (relativeFolderPath) finalDownloadPath = `${relativeFolderPath}/${finalDownloadPath}`;
    if (rootSubfolder) finalDownloadPath = `${rootSubfolder}/${finalDownloadPath}`;

    finalDownloadPath = finalDownloadPath.replace(/^[/\\]+/, '');

    sendLog(`开始下载: ${finalDownloadPath}`);
    pendingDownloadUrls = Array.from(new Set([downloadUrl, ...downloadUrlAliases].filter(Boolean)));
    pendingDownloadUrls.forEach(url => enqueuePendingDownloadPath(url, finalDownloadPath));

    downloadId = await browser.downloads.download({
      url: downloadUrl,
      filename: finalDownloadPath,
      conflictAction: 'uniquify',
      saveAs: false
    });

    trackActiveDownloadId(downloadId);
    await saveState();
    sendLog(`下载任务已创建 (ID: ${downloadId})`);

    await waitForDownloadCompletion(downloadId);
    untrackActiveDownloadId(downloadId);

    const actualFilename = await getDownloadedFilename(downloadId);
    sendLog(`下载已完成: ${actualFilename || finalDownloadPath}`);
    pendingDownloadUrls.forEach(url => removePendingDownloadPath(url, finalDownloadPath));

  } catch (error) {
    if (finalDownloadPath) {
      pendingDownloadUrls.forEach(url => removePendingDownloadPath(url, finalDownloadPath));
    }
    if (downloadId !== null) {
      untrackActiveDownloadId(downloadId);
    }
    sendLog(`下载失败: ${error.message}`);
    throw error;
  }
}

function enqueuePendingDownloadPath(url, filename) {
  const queue = pendingDownloadPathsByUrl.get(url) || [];
  queue.push(filename);
  pendingDownloadPathsByUrl.set(url, queue);
}

function consumePendingDownloadPath(url) {
  const queue = pendingDownloadPathsByUrl.get(url);
  if (!queue || queue.length === 0) return '';

  const filename = queue.shift() || '';
  if (queue.length === 0) {
    pendingDownloadPathsByUrl.delete(url);
  } else {
    pendingDownloadPathsByUrl.set(url, queue);
  }
  return filename;
}

function removePendingDownloadPath(url, filename) {
  const queue = pendingDownloadPathsByUrl.get(url);
  if (!queue || queue.length === 0) return;

  const index = queue.indexOf(filename);
  if (index >= 0) {
    queue.splice(index, 1);
  }

  if (queue.length === 0) {
    pendingDownloadPathsByUrl.delete(url);
  } else {
    pendingDownloadPathsByUrl.set(url, queue);
  }
}

function waitForDownloadCompletion(downloadId) {
  return new Promise((resolve, reject) => {
    const signal = abortController.signal;
    let pollTimer = null;

    const settle = (fn, value) => {
      const waiter = activeDownloadWaiters.get(downloadId);
      if (!waiter) return;
      activeDownloadWaiters.delete(downloadId);
      waiter.cleanup?.();
      fn(value);
    };

    const checkDownloadState = async () => {
      try {
        const items = await browser.downloads.search({ id: downloadId });
        const item = items && items[0];
        if (!item) return;

        if (item.error || item.state === 'interrupted') {
          settle(reject, new Error(item.error || '下载被中断'));
          return;
        }

        if (item.state === 'complete') {
          settle(resolve);
        }
      } catch (error) {
        // 保持等待 onChanged 或下一轮轮询。
      }
    };

    const handleAbort = () => {
      settle(reject, new Error(`下载已取消 (ID: ${downloadId})`));
    };

    if (signal.aborted) {
      reject(new Error(`下载已取消 (ID: ${downloadId})`));
      return;
    }

    signal.addEventListener('abort', handleAbort, { once: true });
    activeDownloadWaiters.set(downloadId, {
      resolve,
      reject,
      cleanup: () => {
        signal.removeEventListener('abort', handleAbort);
        if (pollTimer) clearInterval(pollTimer);
      }
    });

    checkDownloadState();
    pollTimer = setInterval(checkDownloadState, 3000);
  });
}

function trackActiveDownloadId(downloadId) {
  if (!Array.isArray(exportState.activeDownloadIds)) {
    exportState.activeDownloadIds = [];
  }
  if (!exportState.activeDownloadIds.includes(downloadId)) {
    exportState.activeDownloadIds.push(downloadId);
  }
}

function untrackActiveDownloadId(downloadId) {
  if (!Array.isArray(exportState.activeDownloadIds)) {
    exportState.activeDownloadIds = [];
    return;
  }
  exportState.activeDownloadIds = exportState.activeDownloadIds.filter(id => id !== downloadId);
}

async function cancelTrackedDownloads() {
  const downloadIds = new Set([
    ...(Array.isArray(exportState.activeDownloadIds) ? exportState.activeDownloadIds : []),
    ...activeDownloadWaiters.keys()
  ]);

  for (const downloadId of downloadIds) {
    try {
      const items = await browser.downloads.search({ id: downloadId });
      const item = items && items[0];
      if (item && item.state === 'in_progress') {
        await browser.downloads.cancel(downloadId);
      }
    } catch (error) {
      // Ignore missing/finished downloads during reset recovery.
    }
  }

  exportState.activeDownloadIds = [];
}

async function recoverInterruptedDownloadState() {
  let shouldSave = false;
  let completedDownloadIds = [];

  if (Array.isArray(exportState.activeDownloadIds) && exportState.activeDownloadIds.length > 0) {
    completedDownloadIds = await settleTrackedDownloads();
    shouldSave = true;
  }

  if (Array.isArray(exportState.fileList)) {
    exportState.fileList.forEach((file, index) => {
      if (file.status === 'in_progress') {
        if (completedDownloadIds.length > 0 && index === exportState.currentFileIndex) {
          file.status = 'success';
          file.endTime = Date.now();
          file.duration = file.startTime ? file.endTime - file.startTime : file.duration;
          shouldSave = true;
          return;
        }

        file.status = 'pending';
        delete file.startTime;
        delete file.endTime;
        delete file.duration;
        shouldSave = true;
      }
    });
  }

  if (shouldSave) {
    await saveState();
  }
}

async function settleTrackedDownloads() {
  const downloadIds = new Set([
    ...(Array.isArray(exportState.activeDownloadIds) ? exportState.activeDownloadIds : []),
    ...activeDownloadWaiters.keys()
  ]);
  const completedIds = [];

  for (const downloadId of downloadIds) {
    try {
      const items = await browser.downloads.search({ id: downloadId });
      const item = items && items[0];
      if (!item) continue;

      if (item.state === 'complete') {
        completedIds.push(downloadId);
        continue;
      }

      if (item.state === 'in_progress') {
        await browser.downloads.cancel(downloadId);
      }
    } catch (error) {
      // 忽略缺失或已结束的下载。
    }
  }

  exportState.activeDownloadIds = [];
  return completedIds;
}

async function getDownloadedFilename(downloadId) {
  try {
    const items = await browser.downloads.search({ id: downloadId });
    const item = items && items[0];
    return item?.filename || '';
  } catch (error) {
    return '';
  }
}

// --- 通信辅助函数 ---
async function sendMessageToPopup(message) {
  try {
    await browser.runtime.sendMessage(message);
  } catch (error) {
    // 忽略 popup 关闭导致的错误
  }
}

function sendProgress() {
  const exportedCount = exportState.fileList.filter(f => f.status === 'success').length;
  sendMessageToPopup({
    action: 'exportProgress',
    data: { exportedFiles: exportedCount, totalFiles: exportState.totalFiles }
  });
}

function sendLog(message) {
  const timestampedMessage = `[${new Date().toLocaleTimeString()}] ${message}`;
  exportState.logs.push(timestampedMessage);
  if (exportState.logs.length > 200) exportState.logs.shift();
  sendMessageToPopup({ action: 'exportLog', data: { message: timestampedMessage } });
}

function sendComplete() {
  sendMessageToPopup({ action: 'exportComplete' });
}

// 处理重试失败文件的请求
async function handleRetryFailedFiles() {
    if (exportState.isExporting || runningExport) {
        return { success: false, error: '当前有任务在进行中，请稍后再试。' };
    }

    const failedFiles = exportState.fileList.filter(file => file.status === 'failed');
    if (failedFiles.length === 0) {
        return { success: false, error: '没有失败的文件可以重试。' };
    }

    const next = {
      ...exportState,
      fileList: exportState.fileList.map(file => file.status === 'failed' ? { ...file, status: 'pending' } : { ...file }),
      isExporting: true, isPaused: false, currentFileIndex: 0, activeDownloadIds: [], logs: []
    };
    await browser.storage.local.set({ exportState: next });
    exportState = next;
    sendLog(`准备重试 ${failedFiles.length} 个失败的文件...`);
    abortController = new AbortController();
    sendMessageToPopup({ action: 'taskStateChanged', data: getUiState() });
    runExport();

    return { success: true };
}
