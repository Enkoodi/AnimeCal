/**
 * yuc.wiki（長門番堂）新番表抓取模块
 * - 番剧总数以该页面为准（本季 + 下季，临近新季度时才发布下季）
 * - 提供星期、放送时间、总集数与「备选首播日」（Bangumi 不可用时按它往后推整季）
 * 真实播出日期仍以 Bangumi 为准。
 *
 * 页面两套数据都要吃：
 * 1) 上方「按星期分栏」的周更表（div_date / date2 / date_title）：星期、时刻、集数/首播日；
 *    末尾「网络放送 & 其他」段的块是 div_date_，没有星期，只有 .pmfs2（如「9/25网络放送」）。
 * 2) 下方「新番介绍」扁平列表（title_main_r）：原名、译名、staff、cast、具体开播日期。
 *    两个区域靠封面图 URL 关联；介绍列表里有而周更表没有的条目也会补进列表。
 * 星期缺失时（网络放送等）一律用标注的开播日期反推。
 */

const YUC_BASE = 'https://yuc.wiki';
/**
 * 备用协议。yuc.wiki 的 TLS 证书已于 2026-07-29 过期（TrustAsia DV，签发 2026-05-01，
 * 站点未自动续期），WebView2 / 系统证书校验会直接拒绝 https 请求
 * （ERR_CERT_DATE_INVALID / certificate has expired）。站点未强制跳转 https，
 * 故 https 失败时退回 http，保证新番列表仍能加载。
 * 需同步在 tauri.conf.json 的 CSP connect-src 中放行 http://yuc.wiki。
 */
const YUC_BASE_HTTP = 'http://yuc.wiki';
const WEEKDAY_CN = {
  周一: 1, 周二: 2, 周三: 3, 周四: 4, 周五: 5, 周六: 6, 周日: 0,
  星期一: 1, 星期二: 2, 星期三: 3, 星期四: 4, 星期五: 5, 星期六: 6, 星期天: 0,
};

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 给出月份（1-12）所在季度的起始月（1/4/7/10） */
export function quarterStartMonth(month) {
  return Math.floor((month - 1) / 3) * 3 + 1;
}

export function seasonKey(year, month) {
  return `${year}${pad2(month)}`;
}

/** 用指定协议抓一次季度页；页面不存在返回 null，网络/证书错误抛异常 */
async function fetchSeasonHtmlOnce(base, year, month) {
  const url = `${base}/${seasonKey(year, month)}/`;
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) {
    if (res.status === 404) return null;
    throw new Error(`HTTP ${res.status}`);
  }
  const text = await res.text();
  if (!text) return null;
  // 以「是否含番剧结构」判定页面是否有效：
  // 不存在的季度会返回 404 页（新版 Hexo 站可能仍返回 200）；
  // 旧版结构标记 .div_date，新版（2026-10 起）只剩 .title_main_r 介绍列表。
  if (!/div_date|title_main_r/.test(text)) return null;
  return text;
}

/** 抓取某季度页面 HTML；下季尚未发布（404/空）返回 null。
 *  先走 https，因 yuc.wiki 证书已过期会失败，此时自动退回 http。 */
export async function fetchSeasonHtml(year, month) {
  let firstErr = null;
  for (const base of [YUC_BASE, YUC_BASE_HTTP]) {
    try {
      return await fetchSeasonHtmlOnce(base, year, month);
    } catch (err) {
      if (!firstErr) firstErr = err;
    }
  }
  throw new Error(`${firstErr ? firstErr.message : '网络错误'}（https 与 http 均失败）`);
}

function matchWeekday(text) {
  const m = String(text).match(/(周[一二三四五六日天]|星期[一二三四五六日天])/);
  return m ? WEEKDAY_CN[m[1]] : null;
}

/**
 * 类名匹配：页面类名带 r1 / r2 / _ / __ 等后缀（如 staff_r1、date_title__），
 * 精确选择器 `.staff_r` 会漏掉带后缀的那批，一律按「词元前缀」找。
 * 注意不能直接用 `[class*="cast_r"]`：它会把 broadcast_r 也匹配进来。
 */
function classHasPrefix(el, prefix) {
  const cls = typeof el.className === 'string' ? el.className : '';
  return cls.split(/\s+/).some(c => c.startsWith(prefix));
}

function findByClassPrefix(root, prefix) {
  if (!root) return null;
  const all = root.querySelectorAll('[class]');
  for (let i = 0; i < all.length; i++) {
    if (classHasPrefix(all[i], prefix)) return all[i];
  }
  return null;
}

/** 页面日期跨年修正：10 月页会标注次年 1 月的日期，1 月页会标注上一年 12 月的日期 */
function resolveDateYear(year, seasonMonth, date) {
  if (seasonMonth >= 10 && date.month <= 3) return year + 1;
  if (seasonMonth <= 3 && date.month >= 10) return year - 1;
  return year;
}

/** 由「页面标注的开播日期」反推星期（0=周日）；网络放送等没写星期几的条目靠它定位 */
export function weekdayFromDate(year, seasonMonth, date) {
  if (!date || !date.month || !date.day) return null;
  const d = new Date(resolveDateYear(year, seasonMonth, date), date.month - 1, date.day);
  const wd = d.getDay();
  return Number.isNaN(wd) ? null : wd;
}

/** 由季度月 + 星期推导一个「备选首播日」（Bangumi 不可用时按此往后推整季）
 *  weekday 为 null（网络放送等无固定星期）且无具体日期时返回 null */
function deriveStartDate(year, seasonMonth, weekday, dateHint) {
  if (dateHint) {
    // 页面里标注的具体日期，如 "8/12~"。
    const y = resolveDateYear(year, seasonMonth, dateHint);
    return `${y}-${pad2(dateHint.month)}-${pad2(dateHint.day)}`;
  }
  if (weekday == null) return null;
  const monthStart = new Date(year, seasonMonth - 1, 1);
  const firstWeekday = monthStart.getDay();
  const d = 1 + ((weekday - firstWeekday + 7) % 7);
  return `${year}-${pad2(seasonMonth)}-${pad2(d)}`;
}

/**
 * 解析页面下方「新番介绍部分」的详细列表，得到每部的原名（title_jp_r）、
 * 译名（title_cn_r）与参与员工（staff_r / cast_r），按封面图 URL 建索引。
 * 周更表格里只有中文译名，原名只在详细列表里标注，借此给周更条目补上原名；
 * 介绍列表还带具体开播日期与制作人员，是「网络放送 & 其他」段唯一的信息来源。
 * 标题类名带序号后缀（title_cn_r / title_cn_r1 / title_jp_r2 …），用前缀匹配。
 */
function parseDetailList(doc) {
  const map = new Map();
  const titleEls = doc.querySelectorAll('[class*="title_main_r"]');
  for (const titleEl of titleEls) {
    const table = titleEl.closest('table');
    if (!table) continue;
    const originalName = textOf(findByClassPrefix(table, 'title_jp_r'));
    const nameCn = textOf(findByClassPrefix(table, 'title_cn_r'));
    const staffEl = findByClassPrefix(table, 'staff_r');
    const castEl = findByClassPrefix(table, 'cast_r');
    // 下方详细列表里标注的具体首播日期，如 "8/12周三晚间"、"9/25网络放送"
    const broadcastEl = findByClassPrefix(table, 'broadcast_r');
    const broadcastRaw = broadcastEl ? textOf(broadcastEl) : '';
    let airDate = null;
    if (broadcastRaw) {
      const dm = broadcastRaw.match(/(\d{1,2})\s*\/\s*(\d{1,2})/);
      if (dm) airDate = { month: Number(dm[1]), day: Number(dm[2]) };
    }
    let cover = '';
    // 结构：<div style="float:left"><img …></div><div><table>…</table></div>
    const holder = table.parentElement;
    const imgHolder = holder ? holder.previousElementSibling : null;
    if (imgHolder) {
      const img = imgHolder.querySelector('img');
      if (img) cover = img.getAttribute('data-src') || img.getAttribute('src') || '';
    }
    map.set(cover, {
      originalName,
      name_cn: nameCn,
      staff: staffEl ? textOf(staffEl) : '',
      cast: castEl ? textOf(castEl) : '',
      airDate,
      weekday: matchWeekday(broadcastRaw),
      broadcastRaw,
    });
  }
  return map;
}

/**
 * 解析季度页 HTML 为番剧列表
 * @returns {Array<{name, weekday, airTime, totalEpisodes, cover, yucStartDate, seasonLabel, originalName}>}
 */
export function parseSeasonHtml(html, year, seasonMonth) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  // 主结构：按星期分栏的周更表格（div_date / date2 / date_title），信息更全（含集数与具体时刻）
  if (doc.querySelector('[class*="div_date"]')) {
    const items = parseWeekdayTable(doc, year, seasonMonth);
    if (items.length) return items;
  }
  // 兜底：某些页面只有「新番介绍」扁平列表（无周更表格）
  return parseFlatList(doc, year, seasonMonth);
}

/** 周更表格：解析「按星期分栏」的周更表（div_date / date2 / date_title）
 *  末尾还有一段「网络放送 & 其他」，块用 div_date_（带下划线），
 *  该段没有星期几，只有开播日期（.pmfs2，如 "9/25网络放送"），由日期反推星期。 */
function parseWeekdayTable(doc, year, seasonMonth) {
  const detailMap = parseDetailList(doc);
  const items = [];
  let weekday = null;

  const all = doc.getElementsByTagName('*');
  for (let i = 0; i < all.length; i++) {
    const el = all[i];
    const cls = typeof el.className === 'string' ? el.className : '';
    if (cls.split(/\s+/).includes('date2')) {
      // 栏目标题：周一…周日 → 该值；「网络放送 & 其他」等无星期的段 → null（由日期反推）
      weekday = matchWeekday(el.textContent || '');
      continue;
    }
    // 番剧块：div_date（正常档）或 div_date_（网络放送段），其直接父节点即整块
    if (classHasPrefix(el, 'div_date')) {
      const block = el.parentElement;
      if (!block) continue;
      const item = parseAnimeBlock(block, weekday, year, seasonMonth);
      if (item) items.push(item);
    }
  }

  // 周更表格条目按封面图关联到详细列表，补上原名、制作人员、具体播出日期
  for (const item of items) {
    const detail = detailMap.get(item.cover);
    if (!detail) continue;
    if (detail.originalName) item.originalName = detail.originalName;
    if (!item.name && detail.name_cn) item.name = detail.name_cn;
    if (detail.staff) item.staff = detail.staff;
    if (detail.cast) item.cast = detail.cast;
    // 详细列表标注的具体首播日期（broadcast_r）优先于「第一个星期几」推算
    if (detail.airDate) {
      item.yucStartDate = deriveStartDate(year, seasonMonth, item.weekday, detail.airDate);
      item.hasRealDate = true;
      if (item.weekday == null) {
        item.weekday = weekdayFromDate(year, seasonMonth, detail.airDate);
      }
    }
  }
  // 介绍列表里有、周更表里却没有的条目（源站偶尔把某个块注释掉，或只登记了介绍）
  // → 单独补一条：星期按介绍里的「周X / 开播日期」反推，集数、时刻等交给 Bangumi 补
  const seenCover = new Set(items.map(i => i.cover).filter(Boolean));
  const seenName = new Set(items.map(i => nameKey(i.name)));
  for (const [cover, detail] of detailMap) {
    if (cover && seenCover.has(cover)) continue;
    const detailName = detail.name_cn || detail.originalName;
    if (!detailName || seenName.has(nameKey(detailName))) continue;
    const wd = detail.weekday != null
      ? detail.weekday
      : weekdayFromDate(year, seasonMonth, detail.airDate);
    items.push({
      key: detailName,
      name: detailName,
      originalName: detail.originalName || '',
      weekday: wd,
      airTime: '',
      totalEpisodes: null,
      cover,
      broadcastRaw: detail.broadcastRaw || '',
      yucStartDate: deriveStartDate(year, seasonMonth, wd, detail.airDate),
      hasRealDate: detail.airDate != null,
      staff: detail.staff || '',
      cast: detail.cast || '',
      seasonKey: seasonKey(year, seasonMonth),
      seasonLabel: `${year}年${pad2(seasonMonth)}月`,
    });
    seenName.add(nameKey(detailName));
    if (cover) seenCover.add(cover);
  }
  return items;
}

/** 名称比对用：去空白与标点、转小写（同一条目在周更表与介绍列表里的写法可能有细微差异） */
function nameKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s:：·・.．,，/／\\\-—–_（）()【】[\]《》「」『』!！?？~～+＋&＆'"]/g, '');
}

function parseAnimeBlock(block, sectionWeekday, year, seasonMonth) {
  const divDate = findByClassPrefix(block, 'div_date');
  let airTime = '';
  let totalEpisodes = null;
  let cover = '';
  let dateHint = null;

  if (divDate) {
    // 时刻：imgtext4 / imgtext5（无日期只有时刻的条目）；完结的季度页会把时刻换成
    // imgtext2「完结」，所以取第一个能解析出时刻的那个。深夜档写作 24:35 / 25:30
    //（跨零点），按 24h 取模还原成真实时刻。
    for (const tEl of divDate.querySelectorAll('[class*="imgtext"]')) {
      const m = tEl.textContent.trim().match(/(\d{1,2}):(\d{2})/);
      if (!m) continue;
      airTime = `${pad2(Number(m[1]) % 24)}:${m[2]}`;
      break;
    }
    // 集数与日期都可能落在 .imgep / .imgep2，且两者互斥出现，直接扫整块文字
    const divText = textOf(divDate);
    const totalMatch = divText.match(/全\s*(\d{1,3})\s*话/);
    if (totalMatch) totalEpisodes = Number(totalMatch[1]);
    const dm = divText.match(/(\d{1,2})\s*\/\s*(\d{1,2})/);
    if (dm) dateHint = { month: Number(dm[1]), day: Number(dm[2]) };
    const img = divDate.querySelector('img');
    if (img) cover = img.getAttribute('data-src') || img.getAttribute('src') || '';
  }

  // 「网络放送 & 其他」段：信息在右侧表格里 —— .pmfs2 播送方式+日期、.pmex 集数
  const table = block.querySelector('table');
  if (table) {
    if (!dateHint) {
      const dm = textOf(findByClassPrefix(table, 'pmfs2')).match(/(\d{1,2})\s*\/\s*(\d{1,2})/);
      if (dm) dateHint = { month: Number(dm[1]), day: Number(dm[2]) };
    }
    if (totalEpisodes == null) {
      const m = textOf(findByClassPrefix(table, 'pmex')).match(/全\s*(\d{1,3})\s*话/);
      if (m) totalEpisodes = Number(m[1]);
    }
  }

  const titleTd = block.querySelector('td[class*="date_title"]');
  const name = titleTd ? textOf(titleTd) : '';
  if (!name) return null;

  // 星期：栏目表头优先；「网络放送 & 其他」段没写星期几，用开播日期反推
  const weekday = sectionWeekday != null ? sectionWeekday : weekdayFromDate(year, seasonMonth, dateHint);
  // 网络放送 + 标注「全N话」= 一次性全部放完（Netflix 等批量上架）→ 播出日只作定位，
  // 加入追番时会把所有集数压在同一天，不按周往后推
  const batchRelease = classHasPrefix(divDate, 'div_date_') && totalEpisodes != null;

  return {
    key: name,
    name,
    weekday,
    airTime,
    totalEpisodes,
    cover,
    yucStartDate: deriveStartDate(year, seasonMonth, weekday, dateHint),
    hasRealDate: dateHint != null,
    batchRelease,
    seasonKey: seasonKey(year, seasonMonth),
    seasonLabel: `${year}年${pad2(seasonMonth)}月`,
  };
}

/** 取元素文本并压平空白；<br> 视为折行（转空格）避免标题粘连，元素不存在返回空串 */
function textOf(el) {
  if (!el) return '';
  const clone = el.cloneNode(true);
  clone.querySelectorAll('br').forEach(br => br.replaceWith(' '));
  return (clone.textContent || '').replace(/\s+/g, ' ').trim();
}

/** 条目封面：<div style="float:left"><img data-src></div> 是表格容器的前一个兄弟节点 */
function coverOfTable(table) {
  const holder = table.parentElement;
  const imgHolder = holder ? holder.previousElementSibling : null;
  const img = imgHolder ? imgHolder.querySelector('img') : null;
  return img ? (img.getAttribute('data-src') || img.getAttribute('src') || '') : '';
}

/**
 * 解析介绍条目的播出标注，如 "10/3周六深夜"、"9/25网络放送"、"周二深夜"。
 * 介绍列表不给出具体时刻与总集数，故只取日期与星期。
 */
function parseBroadcast(text) {
  const t = String(text || '');
  const dm = t.match(/(\d{1,2})\s*\/\s*(\d{1,2})/);
  return {
    raw: t,
    weekday: matchWeekday(t),
    date: dm ? { month: Number(dm[1]), day: Number(dm[2]) } : null,
  };
}

/**
 * 兜底结构：页面没有周更表格、只有「新番介绍」扁平列表时，
 * 按 td.title_main_r 逐条解析，星期与首播日从条目的 .broadcast_r 文本中取；
 * 没写星期几（网络放送等）则由标注的开播日期反推。
 */
function parseFlatList(doc, year, seasonMonth) {
  const items = [];
  const keyCount = new Map();

  for (const cell of doc.querySelectorAll('td[class*="title_main_r"]')) {
    const table = cell.closest('table');
    if (!table) continue;
    // 标题类名带序号后缀（title_cn_r / title_cn_r1 / title_jp_r2 …），用前缀匹配
    const name = textOf(findByClassPrefix(table, 'title_cn_r'));
    const originalName = textOf(findByClassPrefix(table, 'title_jp_r'));
    const title = name || originalName;
    if (!title) continue;

    // 同名条目（跨季重播等）加序号，避免 data-key 冲突
    const dup = keyCount.get(title) || 0;
    keyCount.set(title, dup + 1);
    const key = dup ? `${title} (${dup + 1})` : title;

    const bc = parseBroadcast(textOf(findByClassPrefix(table, 'broadcast_r')));
    const weekday = bc.weekday != null ? bc.weekday : weekdayFromDate(year, seasonMonth, bc.date);
    const epMatch = textOf(findByClassPrefix(table, 'broadcast_ex_r')).match(/全\s*(\d{1,3})\s*话/);
    const totalEpisodes = epMatch ? Number(epMatch[1]) : null;
    items.push({
      key,
      name: title,
      originalName,
      weekday,
      airTime: '', // 扁平列表不给出具体时刻，交由 Bangumi 补全
      totalEpisodes,
      cover: coverOfTable(table),
      broadcastRaw: bc.raw,
      yucStartDate: deriveStartDate(year, seasonMonth, weekday, bc.date),
      hasRealDate: bc.date != null,
      // 网络放送 + 全N话 = 一次性全部放完
      batchRelease: /网络放送/.test(bc.raw) && totalEpisodes != null,
      staff: textOf(findByClassPrefix(table, 'staff_r')),
      cast: textOf(findByClassPrefix(table, 'cast_r')),
      seasonKey: seasonKey(year, seasonMonth),
      seasonLabel: `${year}年${pad2(seasonMonth)}月`,
    });
  }
  return items;
}

/**
 * 当前应展示的季度：本季 + 下季。
 * yuc.wiki 会在下季开播前提前发布页面，那段时间两季都展示；
 * 下季开始后「本季」自动前移，于是只剩新一季（下下季通常尚未发布 → 返回 null 被跳过）。
 */
function seasonPairs(now = new Date()) {
  const year = now.getFullYear();
  const currentMonth = now.getMonth() + 1;
  const qStart = quarterStartMonth(currentMonth);
  const nextMonth = qStart + 3;
  return [
    { year, month: qStart },
    { year: nextMonth > 12 ? year + 1 : year, month: nextMonth > 12 ? 1 : nextMonth },
  ];
}

/** 当前应展示的季度键，如 ['202607','202610']；供缓存判断是否跨季失效 */
export function currentSeasonKeys(now = new Date()) {
  return seasonPairs(now).map(s => seasonKey(s.year, s.month));
}

/**
 * 加载本季度（+ 下季度若已发布）番剧，按 weekday(0-6) 分组
 * @returns {Promise<{byWeekday: Record<number,Array>, total:number}>}
 */
export async function loadSeasonAnime(now = new Date()) {
  const seasons = seasonPairs(now);

  const byWeekday = { 0: [], 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] };
  let total = 0;
  const errors = [];

  for (const { year: y, month: m } of seasons) {
    let html;
    try {
      html = await fetchSeasonHtml(y, m);
    } catch (e) {
      errors.push(`${seasonKey(y, m)} 抓取失败(${e.message})`);
      continue;
    }
    if (!html) continue;
    const list = parseSeasonHtml(html, y, m);
    for (const it of list) {
      // weekday 为 null（网络放送等无固定档期）时归入 unknown 桶，仍参与渲染与统计
      const bucket = it.weekday == null ? 'unknown' : it.weekday;
      const arr = byWeekday[bucket] || (byWeekday[bucket] = []);
      arr.push(it);
      total++;
    }
  }
  return { byWeekday, total, errors };
}