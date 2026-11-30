/**
 * CIER 智慧戰情中心 — 專案檔案庫中繼服務（Google Apps Script）
 *
 * 作用：讓戰情中心網站不必每個人登入 Google，就能瀏覽、上傳、管理雲端硬碟中的「專案檔案庫」。
 *       本程式以部署者（你）的身分存取雲端硬碟，且只能操作檔案庫資料夾裡面的東西。
 *
 * 部署方式（只需做一次）：
 *   1. 到 https://script.google.com 建立新專案，把本檔內容整個貼到 Code.gs。
 *   2. 按「部署」→「新增部署作業」→ 類型選「網頁應用程式」
 *        執行身分：我（你的帳號）
 *        誰可以存取：所有人
 *   3. 第一次部署會要求授權存取雲端硬碟，按允許。
 *   4. 複製「網頁應用程式網址」（https://script.google.com/macros/s/…/exec）提供給網站設定。
 *
 * 檔案庫位置：
 *   - 第一次被呼叫時，會在你的雲端硬碟根目錄建立「CIER_專案檔案庫」與預設工程資料夾。
 *   - 若想改用既有資料夾，請在下方 ROOT_FOLDER_ID 填入該資料夾 ID（網址 folders/ 後面那串）。
 *
 * 修改本檔後，請用「部署」→「管理部署作業」→ 編輯 → 版本選「新版本」重新部署，網址不變。
 */

const ROOT_FOLDER_ID = '';           // 留空＝自動建立／沿用「CIER_專案檔案庫」
const LIBRARY_NAME = 'CIER_專案檔案庫';
const DEFAULT_FOLDERS = ['01_契約文件', '02_施工計畫與品質計畫', '03_設計圖說', '04_會議紀錄', '05_估驗計價',
                         '06_品管與材料檢驗', '07_職業安全衛生', '08_公文往來', '09_其他'];
const MAX_UPLOAD_MB = 25;            // Apps Script 單次請求上限約 50MB，base64 會膨脹約 1/3
const MAX_DOWNLOAD_MB = 25;
const FOLDER_MIME = 'application/vnd.google-apps.folder';

function doGet(e) {
  const payload = e && e.parameter && e.parameter.payload;
  return handle_(payload ? JSON.parse(payload) : { action: 'ping' });
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return out_({ ok: false, error: '請求格式錯誤' });
  }
  return handle_(req);
}

function handle_(req) {
  try {
    const root = getRoot_();
    const rootId = root.getId();
    let data;
    switch (req.action) {
      case 'ping':
      case 'info':
        data = folderInfo_(root, null);
        data.url = root.getUrl();
        break;

      case 'list': {
        const folder = folderIn_(req.folderId || rootId, rootId);
        data = listFolder_(folder);
        break;
      }

      case 'index': // 整個檔案庫（搜尋與資料夾樹用）
        data = [];
        walk_(root, data, 0);
        break;

      case 'createFolder':
      case 'ensureFolder': {
        const parent = folderIn_(req.parentId || rootId, rootId);
        const name = cleanName_(req.name);
        if (req.action === 'ensureFolder') {
          const it = parent.getFoldersByName(name);
          while (it.hasNext()) {
            const f = it.next();
            if (!f.isTrashed()) { data = folderInfo_(f, parent.getId()); break; }
          }
          if (data) break;
        }
        data = folderInfo_(parent.createFolder(name), parent.getId());
        break;
      }

      case 'rename': {
        const it = itemIn_(req.id, rootId, true);
        it.item.setName(cleanName_(req.name));
        data = info_(it.item, it.isFolder, parentIdOf_(it.item));
        break;
      }

      case 'move': {
        const it = itemIn_(req.id, rootId, true);
        const dest = folderIn_(req.to, rootId);
        if (it.isFolder && isInside_(dest, it.item.getId())) throw new Error('不能移到資料夾本身或其子資料夾');
        it.item.moveTo(dest);
        data = info_(it.item, it.isFolder, dest.getId());
        break;
      }

      case 'trash': {
        const it = itemIn_(req.id, rootId, true);
        it.item.setTrashed(true); // 移到雲端硬碟垃圾桶，30 天內可還原
        data = { id: req.id };
        break;
      }

      case 'download': {
        const it = itemIn_(req.id, rootId, false);
        if (it.isFolder) throw new Error('不能下載資料夾');
        const file = it.item;
        if (file.getSize() > MAX_DOWNLOAD_MB * 1024 * 1024) throw new Error(`檔案超過 ${MAX_DOWNLOAD_MB}MB，請在雲端硬碟中下載`);
        const blob = file.getBlob();
        data = { name: file.getName(), mimeType: blob.getContentType(), base64: Utilities.base64Encode(blob.getBytes()) };
        break;
      }

      case 'thumb': {
        const it = itemIn_(req.id, rootId, false);
        const t = it.isFolder ? null : it.item.getThumbnail();
        data = t ? `data:${t.getContentType() || 'image/png'};base64,${Utilities.base64Encode(t.getBytes())}` : null;
        break;
      }

      case 'upload': {
        const parent = folderIn_(req.parentId || rootId, rootId);
        const bytes = Utilities.base64Decode(req.base64 || '');
        if (bytes.length > MAX_UPLOAD_MB * 1024 * 1024) throw new Error(`檔案超過 ${MAX_UPLOAD_MB}MB，請直接在雲端硬碟上傳`);
        const blob = Utilities.newBlob(bytes, req.mimeType || 'application/octet-stream', cleanName_(req.name));
        data = fileInfo_(parent.createFile(blob), parent.getId());
        break;
      }

      default:
        throw new Error('不支援的操作：' + req.action);
    }
    return out_({ ok: true, data: data });
  } catch (err) {
    return out_({ ok: false, error: String((err && err.message) || err) });
  }
}

// ---------- 檔案庫根目錄 ----------
function getRoot_() {
  if (ROOT_FOLDER_ID) return DriveApp.getFolderById(ROOT_FOLDER_ID);
  const props = PropertiesService.getScriptProperties();
  const saved = props.getProperty('ROOT_ID');
  if (saved) {
    try {
      const f = DriveApp.getFolderById(saved);
      if (!f.isTrashed()) return f;
    } catch (e) { /* 被刪除則重建 */ }
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const again = props.getProperty('ROOT_ID');
    if (again && again !== saved) return DriveApp.getFolderById(again);
    const root = DriveApp.getRootFolder().createFolder(LIBRARY_NAME);
    DEFAULT_FOLDERS.forEach(n => root.createFolder(n));
    props.setProperty('ROOT_ID', root.getId());
    return root;
  } finally {
    lock.releaseLock();
  }
}

// ---------- 權限檢查：只能操作檔案庫內的項目 ----------
function isInside_(item, ancestorId) {
  if (item.getId() === ancestorId) return true;
  let frontier = [item];
  for (let depth = 0; depth < 30 && frontier.length; depth++) {
    const next = [];
    for (const it of frontier) {
      const ps = it.getParents();
      while (ps.hasNext()) {
        const p = ps.next();
        if (p.getId() === ancestorId) return true;
        next.push(p);
      }
    }
    frontier = next;
  }
  return false;
}

function folderIn_(id, rootId) {
  const f = DriveApp.getFolderById(id);
  if (f.isTrashed() || !isInside_(f, rootId)) throw new Error('找不到資料夾');
  return f;
}

function itemIn_(id, rootId, forbidRoot) {
  if (forbidRoot && id === rootId) throw new Error('不能修改檔案庫根目錄');
  let item, isFolder = false;
  try { item = DriveApp.getFileById(id); }
  catch (e) { item = DriveApp.getFolderById(id); isFolder = true; }
  if (item.isTrashed() || !isInside_(item, rootId)) throw new Error('找不到項目');
  return { item: item, isFolder: isFolder };
}

function parentIdOf_(item) {
  const ps = item.getParents();
  return ps.hasNext() ? ps.next().getId() : null;
}

function cleanName_(name) {
  const n = String(name || '').trim().replace(/[\\/]/g, '_');
  if (!n) throw new Error('名稱不可空白');
  return n.slice(0, 200);
}

// ---------- 輸出格式（與網站端欄位一致） ----------
function folderInfo_(f, parentId) {
  return { id: f.getId(), name: f.getName(), mimeType: FOLDER_MIME, modifiedTime: f.getLastUpdated().toISOString(),
           webViewLink: f.getUrl(), parents: parentId ? [parentId] : [] };
}

function fileInfo_(f, parentId) {
  return { id: f.getId(), name: f.getName(), mimeType: f.getMimeType(), size: String(f.getSize()),
           modifiedTime: f.getLastUpdated().toISOString(), webViewLink: f.getUrl(), parents: parentId ? [parentId] : [] };
}

function info_(item, isFolder, parentId) {
  return isFolder ? folderInfo_(item, parentId) : fileInfo_(item, parentId);
}

function listFolder_(folder) {
  const out = [];
  const pid = folder.getId();
  const fs = folder.searchFolders('trashed = false');
  while (fs.hasNext()) out.push(folderInfo_(fs.next(), pid));
  const files = folder.searchFiles('trashed = false');
  while (files.hasNext()) out.push(fileInfo_(files.next(), pid));
  return out;
}

function walk_(folder, out, depth) {
  if (depth > 20 || out.length > 5000) return;
  const pid = folder.getId();
  const fs = folder.searchFolders('trashed = false');
  while (fs.hasNext()) {
    const f = fs.next();
    out.push(folderInfo_(f, pid));
    walk_(f, out, depth + 1);
  }
  const files = folder.searchFiles('trashed = false');
  while (files.hasNext()) out.push(fileInfo_(files.next(), pid));
}

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
