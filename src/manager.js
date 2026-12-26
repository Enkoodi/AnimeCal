/**
 * 管理番剧独立窗口
 */
import * as AnimeStore from './anime.js';
import * as BangumiAPI from './bangumi.js';
import * as YucAPI from './yuc.js';
import * as Cache from './cache.js';
import { initBackground } from './background.js';
import { ensureThumb } from './cover.js';
import { invoke } from '@tauri-apps/api/core';

let bangumiSeasonResults = {};
let seasonTotal = 0;
let seasonFilter = { weekday: 'all', name: '' };
let ratingSel = [];
let enrichInProgress = false;
let thumbImgEls = new Map();

/** 当前应展示的季度键（本季+下季）。写进缓存，跨季后旧缓存立即失效 */
function currentSeasons() {
  return YucAPI.currentSeasonKeys().join(',');
}

function showToast(message, duration = 2200) {
  let toast = document.querySelector('.toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.className = 'toast';
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => toast.classList.remove('show'), duration);
}

async function notifyMainWindow() {
  try {
    await invoke('notify_all_windows');
  } catch (err) {
    console.warn('notify_all_windows failed', err);
  }
  // 保留 storage 事件作为兜底（不同窗口 localStorage 路径一致时也能触发刷新）
  try {
    localStorage.setItem('anime_cal_ping', String(Date.now()));
  } catch {
    /* ignore */
  }
}

function markBangumiItemSelected(el, selected) {
  el.classList.toggle('selected', selected);
  const mark = el.querySelector('.added-mark');
  if (selected) {
    if (!mark) el.insertAdjacentHTML('beforeend', '<span class="added-mark">✓</span>');
  } else if (mark) {
    mark.remove();
  }
}

/**
 * 剥掉名称尾部的「分段标识」（如 P2 / Part.2 / Part 2）。
 * Bangumi 搜索接口遇到这类后缀会直接 404（例如「Re:从零开始的异世界生活 第4期 P2」），
 * 因此先去掉再搜，再用首播日期 / 集数在候选中区分具体是哪一部。
 */
function stripSegmentMarker(name) {
  return String(name || '')
    .replace(/\s*\b(?:Part\.?|P)\s*\d+\s*$/i, '')
    .trim();
}

/** 由完整名到逐步精简，生成去重保序的搜索关键词 */
function buildSearchKeywords(name) {
  const out = [];
  const seen = new Set();
  let cur = String(name || '').trim();
  const push = (s) => { if (s && !seen.has(s)) { seen.add(s); out.push(s); } };
  push(cur);
  for (let i = 0; i < 4; i++) {
    const next = stripSegmentMarker(cur);
    if (!next || next === cur) break;
    push(next);
    cur = next;
  }
  return out;
}

/** 名称规范化：忽略大小写/空白/全半角冒号与常见标点，用于「是否已追」的容错匹配 */
function normalizeName(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s:：·・.．,，/／\-—–_（）()【】[\]《》「」『』]/g, '')
    .trim();
}

/** 统一取番剧身份 id：季度列表项用 bangumiId，搜索结果项用 id */
function bangumiIdOf(item) {
  const v = item.bangumiId != null ? item.bangumiId : item.id;
  return v != null ? String(v) : null;
}

/** 收集一个条目所有可比较的名称变体（中/日/原名 + 去掉 P2、Part.2 等分段标识） */
function itemNameVariants(item) {
  const set = new Set();
  for (const raw of [item.name, item.name_cn, item.originalName]) {
    if (!raw) continue;
    for (const kw of buildSearchKeywords(raw)) set.add(normalizeName(kw));
  }
  return set;
}

/**
 * 判断某个季度/搜索条目是否已在关注列表，返回命中的关注记录或 null。
 * 「已添加」显示与「点击取消/添加」共用此判定，避免两处逻辑不一致。
 */
function matchMyAnime(item, myAnimeList) {
  const idKey = bangumiIdOf(item);
  const variants = itemNameVariants(item);
  return myAnimeList.find(a => {
    if (idKey && a.bangumiId != null && String(a.bangumiId) === idKey) return true;
    for (const an of buildSearchKeywords(a.name)) {
      if (variants.has(normalizeName(an))) return true;
    }
    return false;
  }) || null;
}

/**
 * 从 Bangumi 搜索结果中挑出与 yuc 条目最匹配的一个。
 * 仅凭名称取第一条容易错配同系列不同分段（如「丧失篇/P1」vs「夺还篇/P2」），
 * 故用 yuc 的「总集数 + 首播日期」作为对齐信号，从候选中选综合最接近者。
 */
async function findBestBangumiMatch(item) {
  const targetEps = item.totalEpisodes != null ? Number(item.totalEpisodes) : null;
  const targetDateMs = item.hasRealDate && item.yucStartDate
    ? (() => { const d = new Date(item.yucStartDate + 'T00:00:00'); return Number.isNaN(d.getTime()) ? null : d.getTime(); })()
    : null;

  // 名称匹配分两步：先按「原名」（日语原名，Bangumi 命中更准）搜，
  // 原名搜不到再退回到「译名」（yuc 的中文名）。完整名可能 404，均退化去掉 P2/Part.2 再试。
  const nameQueries = [];
  for (const kw of buildSearchKeywords(item.originalName || '')) {
    if (!nameQueries.includes(kw)) nameQueries.push(kw);
  }
  for (const kw of buildSearchKeywords(item.name)) {
    if (!nameQueries.includes(kw)) nameQueries.push(kw);
  }

  let hits = [];
  for (const kw of nameQueries) {
    try {
      const found = await BangumiAPI.searchBangumi(kw, { large: true, maxResults: 8 });
      if (found && found.length) { hits = found; break; }
    } catch {
      /* 404 / 网络失败 → 换下一个关键词 */
    }
  }
  if (!hits.length) return null;

  const withMeta = (h, eps = null, start = null) =>
    ({ ...h, eps: eps ?? h.eps ?? null, start_date: start || h.air_date || null });

  // 无任何对齐信号，或只有一个候选：取第一条（旧行为）
  if ((!targetEps && !targetDateMs) || hits.length === 1) return withMeta(hits[0]);

  let best = hits[0];
  let bestScore = Infinity;
  for (const hit of hits) {
    let eps = hit.eps ?? null;
    let startDate = hit.air_date || null;
    // 「large」搜索通常已带 eps / air_date；缺失时才补一次摘要
    if ((eps == null && targetEps != null) || (!startDate && targetDateMs)) {
      try {
        const brief = await BangumiAPI.getSubjectBrief(hit.id);
        eps = eps ?? brief.eps ?? null;
        startDate = startDate || brief.start_date || null;
      } catch {
        /* 摘要失败忽略 */
      }
    }
    // 集数差（权重高）+ 日期差（天数），选综合最小者
    let score = 0;
    if (targetEps != null && eps != null) {
      score += Math.abs(Number(eps) - targetEps) * 1000;
    }
    if (targetDateMs && startDate) {
      const bd = new Date(startDate + 'T00:00:00');
      if (!Number.isNaN(bd.getTime())) {
        score += Math.abs(bd.getTime() - targetDateMs) / 86400000;
      }
    }
    if (score < bestScore) {
      bestScore = score;
      best = withMeta(hit, eps, startDate);
    }
  }
  return best;
}

/** 一次性放完的番剧（网络放送 + 全N话）：返回「每集都落在同一天」的 episodeDates，
 *  交由 buildEpisodeSchedule 合并成当天连播；不满足条件返回 null（仍按周推算）。 */
function batchEpisodeDates(item) {
  if (!item || !item.batchRelease) return null;
  const n = Number(item.totalEpisodes);
  if (!Number.isInteger(n) || n < 1 || !item.yucStartDate) return null;
  return new Array(n).fill(item.yucStartDate);
}

async function toggleOrAddSeasonItem(el, item) {
  const existing = matchMyAnime(item, AnimeStore.getMyAnime());
  if (existing) {
    const removed = existing.bangumiId
      ? AnimeStore.removeMyAnimeByBangumiId(existing.bangumiId)
      : AnimeStore.removeMyAnimeByName(existing.name);
    if (removed && removed.success) {
      showToast('已取消关注');
      markBangumiItemSelected(el, false);
      await notifyMainWindow();
    }
    return;
  }

  el.style.opacity = '0.5';
  try {
    // 一次性放完的（网络放送 + 全N话）：所有集数都压在同一天，不按周往后再推
    const batchDates = batchEpisodeDates(item);
    let payload;
    try {
      showToast('正在匹配播出日期...');
      let idForMatch = item.id || item.bangumiId || null;
      let detail;
      if (idForMatch) {
        detail = await BangumiAPI.getSubjectDetail(idForMatch);
      } else {
        const best = await findBestBangumiMatch(item);
        if (!best) throw new Error('bangumi-no-match');
        idForMatch = best.id;
        detail = await BangumiAPI.getSubjectDetail(best.id);
      }
      const eps = batchDates
        ? batchDates.length
        : (detail.eps || detail.total_episodes || item.totalEpisodes);
      // 封面优先用 yuc.wiki 的（hdslb 图床，国内可达）；Bangumi 的 lain.bgm.tv 只作兜底
      const yucCover = item.cover || '';
      payload = {
        ...item,
        id: idForMatch,
        name: detail.name || item.name,
        name_cn: detail.name_cn || item.name,
        weekday: detail.weekday ?? item.weekday,
        air_time: detail.air_time || item.airTime || '',
        start_date: batchDates
          ? batchDates[0]
          : (detail.start_date || detail.air_date || item.yucStartDate),
        end_date: batchDates ? batchDates[0] : (detail.end_date || null),
        eps,
        total_episodes: eps,
        episode_dates: batchDates || detail.episode_dates,
        image: yucCover || detail.image || '',
        images: { ...(detail.images || {}), common: yucCover || detail.images?.common || detail.image || '' },
        rating: detail.rating,
      };
    } catch {
      // 连不上 Bangumi：用页面（星期 + 时间 + 集数 + 备选首播日）直接推算
      showToast('未能连接 Bangumi，改用页面日期推算');
      payload = {
        ...item,
        id: null,
        name: item.name_cn || item.name,
        name_cn: item.name_cn || item.name,
        air_time: item.airTime || '',
        start_date: batchDates
          ? batchDates[0]
          : (item.yucStartDate || item.air_date || null),
        end_date: batchDates ? batchDates[0] : null,
        episode_dates: batchDates || null,
        image: item.cover || item.image || '',
        images: { common: item.cover || item.image || '' },
      };
    }
    const result = AnimeStore.importFromBangumi(payload);
    showToast(result.message || '已添加');
    if (result.success) {
      // 写回匹配到的 bangumiId / 中文名，让下一次点击能立刻识别为「已添加」直接走取消
      if (payload.id != null) item.bangumiId = payload.id;
      if (payload.name_cn) item.name_cn = payload.name_cn;
      markBangumiItemSelected(el, true);
      const { keepKeys } = Cache.writeSeasonCache(bangumiSeasonResults, seasonTotal, currentSeasons());
      Cache.pruneThumbs(keepKeys);
      await notifyMainWindow();
    }
  } catch (err) {
    console.error('添加失败', err);
    showToast('添加失败，请稍后重试');
  }
  el.style.opacity = '1';
}

function initTabs() {
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
    });
  });
}

function initSeasonFilters() {
  document.querySelectorAll('#weekday-filters .chip').forEach(chip => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#weekday-filters .chip').forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
      seasonFilter.weekday = chip.dataset.weekday;
      renderBangumiSeason();
    });
  });
  document.querySelectorAll('#rating-scale .rating-num').forEach(btn => {
    btn.addEventListener('click', () => {
      const v = parseInt(btn.dataset.rating, 10);
      const idx = ratingSel.indexOf(v);
      if (idx !== -1) {
        ratingSel.splice(idx, 1);
      } else {
        if (ratingSel.length >= 2) ratingSel.shift();
        ratingSel.push(v);
      }
      updateRatingScaleUI();
      renderBangumiSeason();
    });
  });
  updateRatingScaleUI();
  document.getElementById('name-filter').addEventListener('input', (e) => {
    seasonFilter.name = e.target.value.trim().toLowerCase();
    renderBangumiSeason();
  });
}

/** 把一组季度数据套用到界面：更新全局、渲染、后台续拉缩略图 */
function applySeasonData(byWeekday, total) {
  // 换数据时把已取到的缩略图按 key 带过去，避免同一张封面再走一遍 IndexedDB / 网络
  const carried = new Map();
  for (const w in bangumiSeasonResults) {
    for (const it of bangumiSeasonResults[w]) {
      if (it.thumb) carried.set(it.key, it.thumb);
    }
  }
  const next = byWeekday || {};
  for (const w in next) {
    for (const it of next[w]) {
      const thumb = carried.get(it.key);
      if (thumb && !it.thumb) {
        it.thumb = thumb;
        it.__thumbDone = true;
      }
    }
  }
  bangumiSeasonResults = next;
  seasonTotal = total || 0;
  renderBangumiSeason();
  if (seasonTotal > 0) loadThumbnails();
}

/**
 * 抓一次 yuc.wiki 并与缓存比对，只有数据真的变了才替换缓存。
 * 拉不到（yuc / Bangumi 不可用）或源站条目明显缺失时，缓存原样保留：不写入、不清空。
 * @returns {Promise<{status:'changed'|'same'|'empty'|'fail', message?:string, byWeekday?:object, total?:number}>}
 */
async function syncSeasonCache() {
  const seasons = currentSeasons();
  const cached = Cache.readSeasonCache();
  const sameSeason = Cache.isSameSeason(cached, seasons);

  let next;
  try {
    next = await YucAPI.loadSeasonAnime();
  } catch (err) {
    return { status: 'fail', message: err.message };
  }
  if (next.errors.length) return { status: 'fail', message: next.errors.join('；') };
  if (!next.total) return { status: 'empty' };
  // 同一季却少了过半条目：多半是页面改版/解析失败，按「数据缺失」处理，不覆盖缓存
  if (sameSeason && cached.total >= 10 && next.total < cached.total * 0.5) {
    return { status: 'fail', message: '季度列表数据不完整' };
  }

  const merged = sameSeason
    ? Cache.mergeSeasonData(cached.byWeekday, next.byWeekday)
    : { byWeekday: next.byWeekday, total: next.total, changed: true };

  if (!merged.changed) {
    Cache.markChecked(seasons);
    return { status: 'same' };
  }
  const { keepKeys } = Cache.writeSeasonCache(
    merged.byWeekday, merged.total, seasons, { keepPrev: sameSeason }
  );
  Cache.pruneThumbs(keepKeys);
  return { status: 'changed', byWeekday: merged.byWeekday, total: merged.total };
}

async function loadSeason(forceRefresh = false) {
  const container = document.getElementById('bangumi-season');
  const seasons = currentSeasons();
  const cached = Cache.readSeasonCache();
  const usable = Cache.isSameSeason(cached, seasons) && (cached.total || 0) > 0;

  // 缓存按季度保留：先把它渲染出来，不让用户对着空白等网络
  if (usable) applySeasonData(cached.byWeekday, cached.total);

  const due = forceRefresh || !usable || Cache.needsCheck(seasons);
  if (!due) return;

  if (!usable) {
    container.innerHTML = '<div class="loading"><div class="spinner"></div>正在获取番剧信息...</div>';
  }
  if (forceRefresh) showToast(usable ? '正在检查季度列表...' : '正在获取番剧列表...');

  const res = await syncSeasonCache();
  if (res.status === 'changed') {
    applySeasonData(res.byWeekday, res.total);
    enrichSeasonInfo();
    if (forceRefresh) showToast('季度列表已更新');
    return;
  }

  if (forceRefresh) {
    if (res.status === 'same') showToast('季度列表已是最新');
    else if (res.status === 'empty') showToast('暂无新番剧数据');
    else showToast(`检查失败（${res.message}），已保留本地数据`);
  }

  if (!usable) {
    container.innerHTML = res.status === 'empty'
      ? '<div class="loading">暂无本季/下季番剧数据（下季临近新季度才发布）</div>'
      : `<div class="loading">加载失败: ${res.message}，可点右上角「刷新列表」重试</div>`;
    return;
  }
  // 缓存可用但这次没连上：界面保持缓存渲染，顺手补齐缺失的 Bangumi 信息
  enrichSeasonInfo();
}

/** 简易并发池：按固定并发度依次消费 items */
async function runPool(items, worker, concurrency) {
  let idx = 0;
  async function runner() {
    while (idx < items.length) {
      const i = idx++;
      await worker(items[i]);
    }
  }
  const runners = [];
  const count = Math.min(concurrency, items.length);
  for (let k = 0; k < count; k++) runners.push(runner());
  await Promise.all(runners);
}

/** 把 'YYYY-MM-DD' 精简为 'M月D日' */
function formatShortDate(ymd) {
  const m = String(ymd || '').match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) return String(ymd || '');
  return `${Number(m[2])}月${Number(m[3])}日`;
}

/** 加载单条封面的缩略图：索引缓存优先，缺失才下载缩小存回（见 cover.js） */
async function loadThumbToItem(item) {
  if (!item.cover || item.__thumbDone) return;
  item.__thumbDone = true;
  const thumb = await ensureThumb(item.cover);
  if (!thumb) return;
  item.thumb = thumb;
  const imgEl = thumbImgEls.get(item.key);
  if (imgEl) imgEl.src = thumb;
}

/** 后台并发加载所有条目的缩略图（不阻塞列表渲染） */
async function loadThumbnails() {
  const items = [];
  for (const w in bangumiSeasonResults) {
    for (const it of bangumiSeasonResults[w]) items.push(it);
  }
  runPool(items, loadThumbToItem, 6);
}

/**
 * 是否还需要去 Bangumi 补：本次会话没补过，且缓存里缺 id 或评分。
 * 缓存里已带 bangumiId + 评分的条目直接跳过，避免每次复查把整季重搜一遍。
 */
function needsEnrich(item) {
  return !item.__enriched && (item.bangumiId == null || item.rating == null);
}

/**
 * 后台为季度列表从 Bangumi 补全真实信息（首播日期、总集数、评分、bangumiId）。
 * 条目总数仍以 yuc.wiki 为准；此处只做逐条信息补全，Bangumi 连不上时保留 yuc 备用值，
 * 且只有真的补到了新内容才回写缓存。
 */
async function enrichSeasonInfo() {
  if (enrichInProgress) return;
  const items = [];
  for (const w in bangumiSeasonResults) {
    for (const it of bangumiSeasonResults[w]) items.push(it);
  }
  const need = items.filter(needsEnrich);
  if (!need.length) return;

  enrichInProgress = true;
  let updated = 0;
  try {
    await runPool(need, async (item) => {
      let info = null;
      try {
        if (item.bangumiId != null) {
          // 已知 id：只补缺的字段，取不到就等下次复查，不做二次搜索
          info = await BangumiAPI.getSubjectBrief(item.bangumiId);
        } else {
          const best = await findBestBangumiMatch(item);
          if (!best || !best.id) return;
          item.bangumiId = best.id;
          if (best.name_cn && !item.name_cn) item.name_cn = best.name_cn;
          info = { eps: best.eps ?? null, start_date: best.start_date ?? null, rating: best.rating ?? null };
        }
      } catch {
        return; // 单条失败忽略：缓存不动，下次再补
      }
      item.__enriched = true;
      let touched = false;
      // bangumi 数据优先：真实集数、首播日、评分覆盖 yuc 的未知/占位值
      if (info.eps != null && info.eps !== item.totalEpisodes) {
        item.totalEpisodes = info.eps;
        touched = true;
      }
      if (info.start_date && info.start_date !== item.startDate) {
        item.startDate = info.start_date;
        touched = true;
      }
      if (info.rating != null && info.rating !== item.rating) {
        item.rating = info.rating;
        touched = true;
      }
      if (touched) updated++;
    }, 4);
  } finally {
    enrichInProgress = false;
  }
  if (updated > 0) {
    renderBangumiSeason();
    const { keepKeys } = Cache.writeSeasonCache(bangumiSeasonResults, seasonTotal, currentSeasons());
    Cache.pruneThumbs(keepKeys);
  }
}

function updateRatingScaleUI() {
  const sorted = [...ratingSel].sort((a, b) => a - b);
  const lo = sorted[0];
  const hi = sorted[sorted.length - 1];
  document.querySelectorAll('#rating-scale .rating-num').forEach(btn => {
    const v = parseInt(btn.dataset.rating, 10);
    btn.classList.remove('selected', 'in-range');
    if (ratingSel.includes(v)) {
      btn.classList.add('selected');
    } else if (ratingSel.length === 2 && v > lo && v < hi) {
      btn.classList.add('in-range');
    }
  });
}

function getFilteredSeasonItems() {
  const allItems = [];
  for (const weekday in bangumiSeasonResults) {
    for (const item of bangumiSeasonResults[weekday]) allItems.push(item);
  }
  return allItems.filter(item => {
    if (seasonFilter.weekday !== 'all' && String(item.weekday) !== String(seasonFilter.weekday)) {
      return false;
    }
    if (ratingSel.length) {
      const sorted = [...ratingSel].sort((a, b) => a - b);
      const lo = sorted[0];
      const hi = sorted[sorted.length - 1] + 1;
      if (item.rating == null || item.rating < lo || item.rating >= hi) {
        return false;
      }
    }
    if (seasonFilter.name) {
      const hay = `${item.name_cn || ''} ${item.name || ''}`.toLowerCase();
      if (!hay.includes(seasonFilter.name)) return false;
    }
    return true;
  });
}

function findSeasonItem(key) {
  for (const weekday in bangumiSeasonResults) {
    const found = bangumiSeasonResults[weekday].find(i => i.key === key);
    if (found) return found;
  }
  return null;
}

function renderBangumiSeason() {
  const container = document.getElementById('bangumi-season');
  const items = getFilteredSeasonItems();

  if (seasonTotal === 0) {
    container.innerHTML = '<div class="loading">暂无所属季度番剧数据（可能已换季），可点右上角刷新</div>';
    return;
  }
  if (items.length === 0) {
    container.innerHTML = '<div class="loading">没有符合筛选条件的番剧</div>';
    return;
  }

  const myAnime = AnimeStore.getMyAnime();
  const weekdayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  container.innerHTML = `<div class="selection-bar"><span>显示 ${items.length} / ${seasonTotal} 部</span></div>` +
    items.map(item => {
      const alreadyAdded = !!matchMyAnime(item, myAnime);
      const startLabel = item.startDate
        ? formatShortDate(item.startDate)
        : (item.yucStartDate ? formatShortDate(item.yucStartDate) : (item.seasonLabel || ''));
      // 标出该条目取自哪一季的季度页（如「10月番」），换季前本季/下季同列时也能区分
      const seasonTag = item.seasonKey
        ? `<span class="season-tag">${Number(item.seasonKey.slice(4))}月番</span>`
        : '';
      // weekday 可能为 null（网络放送等无固定档期），此时不显示星期
      const weekdayLabel = item.weekday == null ? '未定档' : weekdayNames[item.weekday % 7];
      const meta = [
        weekdayLabel,
        startLabel,
        item.airTime || '',
        item.totalEpisodes ? `全${item.totalEpisodes}话` : '',
      ].filter(Boolean).join(' · ');
      const coverSrc = item.thumb || item.cover || '';
      return `<div class="bangumi-item ${alreadyAdded ? 'selected' : ''}" data-key="${item.key}">
        <img src="${coverSrc}" alt="${item.name}" loading="lazy" referrerpolicy="no-referrer"/>
        <div class="bangumi-item-info">
          <div class="bangumi-item-title">${item.name}</div>
          <div class="bangumi-item-meta">${seasonTag}${meta}</div>
        </div>
        ${alreadyAdded ? '<span class="added-mark">✓</span>' : ''}
        ${item.rating != null ? `<span class="rating-badge">★${item.rating}</span>` : '<span class="rating-badge rating-pending">--</span>'}
      </div>`;
    }).join('');

  thumbImgEls.clear();
  container.querySelectorAll('.bangumi-item').forEach(el => {
    const img = el.querySelector('img');
    if (img) {
      // CSP 不放行内联事件：失败隐藏、恢复显示都改用监听器
      img.addEventListener('error', () => { img.style.display = 'none'; });
      img.addEventListener('load', () => { img.style.display = ''; });
      thumbImgEls.set(el.dataset.key, img);
    }
    el.addEventListener('click', async () => {
      const item = findSeasonItem(el.dataset.key);
      if (!item) return;
      await toggleOrAddSeasonItem(el, item);
    });
  });
}

function initManualAdd() {
  document.getElementById('btn-save-manual').addEventListener('click', async () => {
    const name = document.getElementById('manual-name').value.trim();
    const weekday = parseInt(document.getElementById('manual-weekday').value, 10);
    const airTime = document.getElementById('manual-time').value;
    const startDate = document.getElementById('manual-start').value || null;
    const endDate = document.getElementById('manual-end').value || null;
    const epsRaw = document.getElementById('manual-eps').value;
    const totalEpisodes = epsRaw ? parseInt(epsRaw, 10) : null;
    const cover = document.getElementById('manual-cover').value.trim();
    if (!name) {
      showToast('请输入番剧名称');
      return;
    }
    if (!startDate) {
      showToast('请填写首播日期');
      return;
    }
    const result = AnimeStore.addMyAnime({
      name, weekday, airTime, cover, startDate, endDate, totalEpisodes,
    });
    showToast(result.message);
    if (result.success) {
      document.getElementById('manual-name').value = '';
      document.getElementById('manual-cover').value = '';
      document.getElementById('manual-start').value = '';
      document.getElementById('manual-end').value = '';
      document.getElementById('manual-eps').value = '';
      await notifyMainWindow();
      renderBangumiSeason();
    }
  });
}

async function listenExternalUpdates() {
  try {
    await window.__TAURI__?.event?.listen?.('anime-data-changed', () => {
      renderBangumiSeason();
    });
  } catch (err) {
    console.warn('manager listen anime-data-changed failed', err);
  }
  window.addEventListener('storage', (e) => {
    if (e.key === 'anime_cal_ping' || e.key === 'anime_cal_data') {
      renderBangumiSeason();
    }
  });
}

function init() {
  initBackground('manager');
  initTabs();
  initSeasonFilters();
  initManualAdd();
  document.getElementById('btn-refresh-season').addEventListener('click', () => {
    loadSeason(true);
  });
  loadSeason();
  listenExternalUpdates();
}

document.addEventListener('DOMContentLoaded', init);
