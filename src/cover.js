/**
 * 封面图统一加载：缓存优先 + 远端兜底
 * - 缩略图存 IndexedDB（key = 封面 URL），160px 长边 JPEG q0.75，实测约 10KB/张（dataURL 约 14KB）
 * - 首次成功加载后顺手缩图存起来；之后图床不可达也能显示
 * - 拉不到时退回纯色占位（.is-empty），不出现破图图标与 alt 文字外溢
 */
import { getThumb, saveThumb, readSeasonCache } from './cache.js';
import { getMyAnime, updateMyAnime, isBangumiCoverUrl } from './anime.js';

const THUMB_MAX = 160;
const THUMB_QUALITY = 0.75;

/** 同一张封面并发请求时共用一次下载 */
const inflight = new Map();

/** Blob → dataURL（用 FileReader 而不是 createObjectURL：CSP 的 img-src 不含 blob: 会拦截 blob 图） */
function blobToDataUrl(blob) {
  return new Promise((resolve) => {
    const fr = new FileReader();
    fr.onload = () => resolve(typeof fr.result === 'string' ? fr.result : null);
    fr.onerror = () => resolve(null);
    fr.readAsDataURL(blob);
  });
}

/** Blob → 缩小后的 dataURL；解码失败返回 null */
async function blobToThumb(blob) {
  const dataUrl = await blobToDataUrl(blob);
  if (!dataUrl) return null;
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const w0 = img.naturalWidth || THUMB_MAX;
        const h0 = img.naturalHeight || THUMB_MAX;
        const scale = Math.min(1, THUMB_MAX / Math.max(w0, h0));
        const w = Math.max(1, Math.round(w0 * scale));
        const h = Math.max(1, Math.round(h0 * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', THUMB_QUALITY));
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

/**
 * 取封面缩略图：IndexedDB 命中直接返回，缺失则下载 + 缩小 + 回写。
 * 拉取失败返回 null（调用方自行决定是否退回远端 URL 或占位）。
 */
export async function ensureThumb(url) {
  if (!url) return null;
  if (url.startsWith('data:')) return url;
  const cached = await getThumb(url);
  if (cached) return cached;
  if (inflight.has(url)) return inflight.get(url);

  const task = (async () => {
    try {
      // hdslb 图床对 Referer 敏感，统一带 no-referrer；另两家 CDN 也不受影响
      const res = await fetch(url, { cache: 'no-store', referrerPolicy: 'no-referrer' });
      if (!res.ok) return null;
      const blob = await res.blob();
      if (blob.type && !blob.type.startsWith('image/')) return null;
      const thumb = await blobToThumb(blob);
      if (thumb) await saveThumb(url, thumb);
      return thumb;
    } catch {
      return null;
    } finally {
      inflight.delete(url);
    }
  })();
  inflight.set(url, task);
  return task;
}

/**
 * 给封面 <img> 绑定一次失败处理：
 * - CSP 默认只放行 'self' 脚本，模板里的内联 onerror 根本不会执行（也会被 _ 前缀剔除），
 *   所以占位状态必须由 JS addEventListener 来加。
 * - hdslb 图床只放行「空 Referer / B 站自家来源」，tauri.localhost 直连会 403，
 *   统一 no-referrer 后远端原图也能加载。
 */
function bindCoverImg(img) {
  if (img.__coverBound) return;
  img.__coverBound = true;
  img.referrerPolicy = 'no-referrer';
  img.addEventListener('error', () => {
    if (!img.getAttribute('src')) return;
    img.removeAttribute('src');
    img.classList.add('is-empty');
  });
  img.addEventListener('load', () => {
    if (img.getAttribute('src')) img.classList.remove('is-empty');
  });
}

/**
 * 把封面填进一个 <img>：
 * 1. IndexedDB 有缩略图 → 直接 dataURL（不联网）
 * 2. 没有 → 下载缩小后回写缓存，再用 dataURL 上屏
 * 3. 缩图拿不到 → 退回远端原图（已设 no-referrer，hdslb 可直连）
 * 4. 还是失败 → error 监听清掉 src 并加 .is-empty（CSS 画占位）
 */
export async function fillCover(img, url) {
  if (!img) return;
  bindCoverImg(img);
  img.classList.remove('is-empty');
  if (!url) {
    img.removeAttribute('src');
    img.classList.add('is-empty');
    return;
  }
  if (url.startsWith('data:')) {
    img.src = url;
    return;
  }
  const thumb = await ensureThumb(url);
  if (thumb) {
    img.src = thumb;
    return;
  }
  img.src = url;
}

/* ===== 把封面换到可达的图床 ===== */

const CN_DIGITS = { 一: '1', 二: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9', 十: '10' };

/** 名称比对用：去空白与标点、全角转半角、汉字数字转阿拉伯数字，「季 / 期 / 部」视为同一写法 */
function coverNameKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\uFF01-\uFF5E]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/[\s:：·・.．,，/／\\\-—–_（）()【】[\]《》「」『』!！?？~～+＋&＆'"]/g, '')
    .replace(/[一二三四五六七八九]/g, c => CN_DIGITS[c])
    .replace(/[季部]/g, '期');
}

/**
 * 把 Bangumi 图床（lain.bgm.tv，国内网络经常整段不可达）的封面换成 yuc 的 hdslb 链接。
 * 先用 bangumiId 精确匹配季度条目，匹配不到再按名称模糊对一次；
 * 都对不上的保持原样，渲染时退回占位，不会把已有封面改坏。
 * @returns {number} 实际替换的数量
 */
export function migrateCoversToReachableHost() {
  const list = getMyAnime().filter(a => isBangumiCoverUrl(a.cover));
  if (!list.length) return 0;
  const cache = readSeasonCache();
  if (!cache || !cache.byWeekday) return 0;

  const items = [];
  const byBangumiId = new Map();
  for (const w in cache.byWeekday) {
    for (const it of cache.byWeekday[w]) {
      if (!it || !it.cover) continue;
      items.push(it);
      if (it.bangumiId != null) byBangumiId.set(String(it.bangumiId), it.cover);
    }
  }

  let changed = 0;
  for (const anime of list) {
    let cover = anime.bangumiId != null ? byBangumiId.get(String(anime.bangumiId)) : '';
    if (!cover) {
      const key = coverNameKey(anime.name);
      let bestScore = 0;
      for (const it of items) {
        const k = coverNameKey(it.name);
        if (!k || !key) continue;
        let score = 0;
        if (k === key) score = 1000 + k.length;
        else if (k.length >= 6 && key.startsWith(k)) score = k.length;
        else if (key.length >= 6 && k.startsWith(key)) score = key.length;
        if (score > bestScore) {
          bestScore = score;
          cover = it.cover;
        }
      }
    }
    if (!cover || cover === anime.cover) continue;
    updateMyAnime(anime.id, { cover });
    changed++;
  }
  return changed;
}
