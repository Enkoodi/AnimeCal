/**
 * 季度数据本地缓存模块
 * - 元数据（列表、星期、日期、集数、评分、bangumiId 等）：体积小，存 localStorage
 * - 封面缩略图（dataURL 二进制）：体积大，存 IndexedDB，按封面 URL 建索引
 *
 * 生命周期（2026-11 调整）：缓存跟着「季度」走，不再按时间作废。
 * - 打开窗口先用缓存渲染，够间隔才去 yuc.wiki 比对一次；数据没变化就只更新检查时间戳，
 *   不重写缓存体（要求：发现数据有变化才替换）。
 * - 换季（当前季度键变化）时旧缓存被新数据取代，旧季的封面缩略图一并清掉。
 * - 拉不到新信息（yuc.wiki / Bangumi 不可用、解析结果不完整）时缓存原样保留：
 *   不写入、不清空；源站少给某个字段或某部番时保留已有值，直到换季。
 */

import { getMyAnime } from './anime.js';

const SEASON_CACHE_KEY = 'anime_cal_season_cache';
/** 上次「比对成功」的时间戳单独存，避免数据没变化时重写整块缓存体 */
const SEASON_CHECK_KEY = 'anime_cal_season_checked';
/** 缓存结构版本：解析逻辑变更时递增，旧版本缓存会被直接丢弃
 *  v6：网络放送段 + 「全N话」= 一次性放完（batchRelease），加入时所有集数压在同一天
 *  v5：补入 yuc「网络放送 & 其他」段（div_date_ / pmfs2 / pmex）、按开播日期推星期、
 *      介绍列表 staff_r1|r2 类名后缀、深夜档时刻 24h 取模 */
const SEASON_CACHE_VERSION = 6;
/** 距上次成功比对超过该时长才去 yuc.wiki 复查一次（不影响缓存可用性） */
export const SEASON_CHECK_INTERVAL = 12 * 60 * 60 * 1000;
const THUMB_DB_NAME = 'anime_cal_thumbs';
const THUMB_STORE = 'thumbs';
const THUMB_DB_VERSION = 1;

/** 空值判定：null / undefined / 空串 / 空数组都算「源站这次没给」 */
function isEmptyValue(v) {
  if (v == null) return true;
  if (typeof v === 'string') return v.trim() === '';
  if (Array.isArray(v)) return v.length === 0;
  return false;
}

// ---------- 季度元数据缓存（localStorage） ----------

export function readSeasonCache() {
  try {
    const raw = localStorage.getItem(SEASON_CACHE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || !data.byWeekday) return null;
    if (data.version !== SEASON_CACHE_VERSION) return null;
    return data;
  } catch {
    return null;
  }
}

/** 缓存是否属于当前季度（如 '202607,202610'）。跨季后旧缓存不再可用 */
export function isSameSeason(cache, seasons) {
  return !!cache && cache.seasons === seasons;
}

/** 是否到了该去 yuc.wiki 复查的时间（换季也会立即返回 true） */
export function needsCheck(seasons, interval = SEASON_CHECK_INTERVAL) {
  try {
    const raw = localStorage.getItem(SEASON_CHECK_KEY);
    if (!raw) return true;
    const rec = JSON.parse(raw);
    if (!rec || rec.seasons !== seasons) return true;
    return (Date.now() - (rec.checkedAt || 0)) >= interval;
  } catch {
    return true;
  }
}

/** 记录一次「比对成功」：数据有变化时随写入一起记，没变化时单独记 */
export function markChecked(seasons) {
  try {
    localStorage.setItem(SEASON_CHECK_KEY, JSON.stringify({ seasons, checkedAt: Date.now() }));
  } catch {
    /* ignore */
  }
}

/**
 * 把新旧季度数据合并：新数据缺字段就用旧值，源站这次没给出的旧条目也留着。
 * 供「同季复查」使用——只有在真的拿到变化时才值得替换缓存。
 * @returns {{byWeekday: object, total: number, changed: boolean}}
 */
export function mergeSeasonData(prevByWeekday = {}, nextByWeekday = {}) {
  const out = {};
  const nextKeys = new Set();
  let changed = false;
  let total = 0;

  for (const w of Object.keys(nextByWeekday)) {
    const prevByKey = new Map((prevByWeekday[w] || []).map(it => [it.key, it]));
    out[w] = (nextByWeekday[w] || []).map(it => {
      nextKeys.add(it.key);
      const old = prevByKey.get(it.key);
      if (!old) {
        changed = true;
        return it;
      }
      const merged = { ...old };
      for (const k of Object.keys(it)) {
        const v = it[k];
        if (isEmptyValue(v)) continue; // 这次没给 → 保留旧值，不会把已有信息抹掉
        if (old[k] !== v) changed = true;
        merged[k] = v;
      }
      return merged;
    });
    total += out[w].length;
  }

  // 源站这次没列出的旧条目：留着（换季时才会随缓存一起清掉）
  for (const w of Object.keys(prevByWeekday)) {
    const kept = (prevByWeekday[w] || []).filter(it => !nextKeys.has(it.key));
    if (!kept.length) continue;
    out[w] = [...(out[w] || []), ...kept];
    total += kept.length;
  }

  return { byWeekday: out, total, changed };
}

/**
 * 写入季度缓存，返回本次「应保留」的封面 URL 集合，供缩略图清理使用。
 * 写入时剔除 thumb / __ 前缀等瞬态字段，避免本地存储膨胀。
 * @param {string} seasons 本次抓取时的季度键（如 '202607,202610'）
 * @param {{keepPrev?: boolean}} opts keepPrev=false 时不保留上一代封面（换季用）
 */
export function writeSeasonCache(byWeekday, total, seasons = '', { keepPrev = true } = {}) {
  const covers = [];
  const seenCover = new Set();
  const clean = {};
  let count = 0;

  for (const w in byWeekday) {
    clean[w] = (byWeekday[w] || []).map(it => {
      if (it.cover && !seenCover.has(it.cover)) {
        seenCover.add(it.cover);
        covers.push(it.cover);
      }
      const out = {};
      for (const k in it) {
        if (k === 'thumb' || k.startsWith('_')) continue;
        out[k] = it[k];
      }
      return out;
    });
    count += clean[w].length;
  }

  let prevCovers = [];
  try {
    const prev = JSON.parse(localStorage.getItem(SEASON_CACHE_KEY) || 'null');
    // 换季时不留上一季封面：旧季缩略图要跟着缓存一起清掉
    if (keepPrev && prev && prev.seasons === seasons && Array.isArray(prev.covers)) {
      prevCovers = prev.covers;
    }
  } catch {
    /* ignore */
  }

  try {
    localStorage.setItem(SEASON_CACHE_KEY, JSON.stringify({
      version: SEASON_CACHE_VERSION,
      byWeekday: clean,
      total: total != null ? total : count,
      fetchedAt: Date.now(),
      covers,
      seasons,
    }));
  } catch (err) {
    console.warn('写入季度缓存失败', err);
    return { keepKeys: new Set(covers) };
  }
  markChecked(seasons);
  return { keepKeys: new Set([...covers, ...prevCovers]) };
}

export function clearSeasonCache() {
  try {
    localStorage.removeItem(SEASON_CACHE_KEY);
    localStorage.removeItem(SEASON_CHECK_KEY);
  } catch {
    /* ignore */
  }
}

// ---------- 封面缩略图缓存（IndexedDB） ----------

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    let req;
    try {
      req = indexedDB.open(THUMB_DB_NAME, THUMB_DB_VERSION);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(THUMB_STORE)) {
        db.createObjectStore(THUMB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

export async function getThumb(key) {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(THUMB_STORE, 'readonly');
      const req = tx.objectStore(THUMB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function saveThumb(key, dataUrl) {
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(THUMB_STORE, 'readwrite');
      tx.objectStore(THUMB_STORE).put(dataUrl, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 删除不在 keepKeys 中的缩略图，返回删除数量。
 * 已追番剧的封面始终保留：它们的缩略图与季度列表共用同一个库，
 * 只按季度列表的 URL 清理会把主窗口/管理窗口要用的图一起删掉。
 */
export async function pruneThumbs(keepKeys) {
  try {
    const keep = keepKeys instanceof Set ? new Set(keepKeys) : new Set(keepKeys || []);
    try {
      for (const anime of getMyAnime()) {
        if (anime.cover) keep.add(anime.cover);
      }
    } catch {
      /* 读不到追番列表时按传入集合清理 */
    }
    const db = await openDb();
    const keys = await new Promise((resolve) => {
      const tx = db.transaction(THUMB_STORE, 'readonly');
      const req = tx.objectStore(THUMB_STORE).getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
    const toDelete = keys.filter(k => !keep.has(k));
    if (!toDelete.length) return 0;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(THUMB_STORE, 'readwrite');
      const store = tx.objectStore(THUMB_STORE);
      toDelete.forEach(k => store.delete(k));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return toDelete.length;
  } catch {
    return 0;
  }
}
