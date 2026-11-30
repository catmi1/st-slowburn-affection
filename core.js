/**
 * Pure core engine for ✦ 情感慢热状态栏 (no DOM / SillyTavern globals).
 * Designed for 100% isolation from MVU (stat_data) and ST-Prompt-Template (EJS).
 */

export const MAX_SCORE = 1000;
export const MIN_SOFT_SCORE = -200;
export const MAX_POSITIVE_DELTA = 10;
export const MAX_NAME_LENGTH = 40;
export const MAX_STAGE_LENGTH = 200;
export const MAX_PROMPT_STAGE_LENGTH = 80;
export const MAX_REASON_LENGTH = 200;
export const MAX_TEXT_LENGTH = 240;
export const SB_TAG_REGEX = /<sb(?:\s[^>]*)?>((?:(?!<sb(?:\s[^>]*)?>)[\s\S])*?)<\/sb>/gi;
export const SB_CLOSED_STRIP_REGEX = /\n*<sb(?:\s[^>]*)?>(?:(?!<sb(?:\s[^>]*)?>)[\s\S])*?<\/sb>\n*/gi;
export const SB_TAIL_UNCLOSED_STRIP_REGEX = /\n+<sb(?:\s[^>]*)?>(?:(?!<sb(?:\s[^>]*)?>)[\s\S])*$/i;
export const SB_CLOSED_HIDE_REGEX = '/<sb(?:\\s[^>]*)?>(?:(?!<sb(?:\\s[^>]*)?>)[\\s\\S])*?<\\/sb>/gi';
export const SB_STREAM_HIDE_REGEX = '/(?:<sb(?:\\s[^>]*)?>(?:(?!<sb(?:\\s[^>]*)?>)[\\s\\S])*?<\\/sb>|\\n<sb(?:\\s[^>]*)?>(?:(?!<sb(?:\\s[^>]*)?>)(?![\\s\\S]*<\\/sb>)[\\s\\S])*$)/gi';

const STANDARD_STAGES = new Set([
  '负向关系',
  '初识',
  '熟悉',
  '好感',
  '暧昧',
  '动情',
  '爱意渐深',
]);

export const FULL_SLOWBURN_RULE = `参考 Social Penetration Theory 与 Interpersonal Process Model of Intimacy，严格约束关系推进。人物的心理与行为只能建立在当前关系基础上，普通往来须获得充分而持久的展开，禁止将相识默认写成恋爱的开端。
关系升级须由此前正文持续呈现的共同经历与双向回应支撑，并体现对彼此认识的实质深化。本轮临时生成的感受不能充当升级依据，单次互动不能替代长期积累。前置条件不足时，维持现有关系，不提前调用下一阶段的相处方式。
情绪投入与实际行为遵循同一关系尺度，旁白同样受此约束。禁止通过动机解释替超前亲昵辩护，禁止暗示尚未成立的爱情，禁止先写越界行为再补足理由。任何表达所体现的亲密程度超出已有关系，都须改写至当前阶段能够成立的范围。
角色保持正常善意与独立生活，主动性用于参与事务和逐渐了解彼此。故事可以持续推进，关系不随篇幅或时间自动升级；已经积累的认识予以保留，尚未建立的亲近不得预支。本条目优先于追求甜度、提高情感浓度及制造暧昧的创作要求。

依据双方当前已经成立的情感状态确定基础分并累计；每轮仅在形成有效积累时最多+10分，允许一位小数，允许停滞或负分回退；1000分代表具备确立恋爱关系的条件，不自动产生爱情；已有恋爱关系正常承接。
阶段：<0负向关系｜0~99初识｜100~249熟悉｜250~449好感｜450~649暧昧｜650~850动情｜>850爱意渐深。`;

export const SLIM_SLOWBURN_RULE = `严格按当前关系尺度推进心理与言行（旁白同受约束），禁止相识即暧昧、禁止预支未成立的亲密、禁止单次互动跳级；保持角色独立生活与判断，本规则优先于甜度与暧昧要求。
计分：按既定关系定基础分；每轮仅有效积累时最多+10，允许1位小数、停滞或扣至负分；1000分仅代表具备确立恋爱关系条件，不自动成恋人；既有恋人正常承接。
阶段：<0负向关系｜0~99初识｜100~249熟悉｜250~449好感｜450~649暧昧｜650~850动情｜>850爱意渐深。`;

export function createDefaultRulePresets() {
  return [
    {
      id: 'sb_preset_full',
      name: '完整原版',
      content: FULL_SLOWBURN_RULE,
    },
    {
      id: 'sb_preset_slim',
      name: '精简省流',
      content: SLIM_SLOWBURN_RULE,
    },
  ];
}

export function stripOuterSlowBurnWrapper(text) {
  return String(text ?? '')
    .trim()
    .replace(/^<情感慢热>\s*/i, '')
    .replace(/\s*<\/情感慢热>$/i, '')
    .trim();
}

export function normalizeRulePresets(presets) {
  if (!Array.isArray(presets) || presets.length === 0) return createDefaultRulePresets();
  const out = [];
  const usedIds = new Set();
  for (let i = 0; i < presets.length; i++) {
    const item = presets[i];
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || '').trim().slice(0, 60) || `规则 ${i + 1}`;
    const content = typeof item.content === 'string' ? stripOuterSlowBurnWrapper(item.content) : '';
    let id = typeof item.id === 'string' && item.id.trim()
      ? item.id.trim()
      : `sb_preset_${i}_${Math.random().toString(36).slice(2, 7)}`;
    while (usedIds.has(id)) {
      id = `${id}_${i}`;
    }
    usedIds.add(id);
    out.push({ id, name, content });
  }
  return out.length > 0 ? out : createDefaultRulePresets();
}

export function getActiveRulePreset(presets, activeId) {
  const list = normalizeRulePresets(presets);
  return list.find((p) => p.id === activeId) || list[0];
}

export function compareSemver(a, b) {
  const pa = String(a || '0').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function round1(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

export function clampScore(value) {
  const n = round1(value);
  return Math.max(MIN_SOFT_SCORE, Math.min(MAX_SCORE, n));
}

export function stageFromScore(score) {
  const n = Number(score);
  if (!Number.isFinite(n)) return '初识';
  if (n < 0) return '负向关系';
  if (n < 100) return '初识';
  if (n < 250) return '熟悉';
  if (n < 450) return '好感';
  if (n < 650) return '暧昧';
  if (n <= 850) return '动情';
  return '爱意渐深';
}

export function sliceText(raw, maxLength) {
  const s = String(raw ?? '');
  if (!Number.isFinite(maxLength) || maxLength <= 0) return '';
  if (s.length <= maxLength) return s;
  const chars = Array.from(s);
  return chars.length <= maxLength ? s : chars.slice(0, maxLength).join('');
}

export function cleanName(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/^[\s\-•*·【\[「『"'`]+/, '')
    .replace(/[\s*【】\[\]「」『』"'`：:]+$/, '')
    .replace(/^角色[：:]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceText(cleaned, MAX_NAME_LENGTH);
}

export function normalizeNameKey(raw) {
  const base = cleanName(raw)
    .replace(/\s*[（(\[【][^）)\]】]{1,16}[）)\]】]\s*$/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
  return base || cleanName(raw).toLowerCase();
}

export function hashText(str) {
  const s = String(str ?? '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36) + ':' + s.length;
}

function parseNumericToken(raw) {
  if (raw === undefined || raw === null) return NaN;
  const cleaned = String(raw)
    .trim()
    .replace(/\/\s*1000\s*$/, '')
    .replace(/分$/, '')
    .replace(/^\+/, '')
    .trim();
  if (!cleaned) return NaN;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : NaN;
}

export function formatDelta(delta) {
  const n = round1(delta);
  if (n === 0) return '0';
  return n > 0 ? `+${n}` : String(n);
}

export function parseSlowBurnBlock(text) {
  if (typeof text !== 'string' || !text) {
    return { found: false, entries: [] };
  }
  SB_TAG_REGEX.lastIndex = 0;
  const blocks = [];
  let match;
  let lastEnd = 0;
  while ((match = SB_TAG_REGEX.exec(text)) !== null) {
    blocks.push(match[1]);
    lastEnd = SB_TAG_REGEX.lastIndex;
  }

  const tail = text.slice(lastEnd);
  const unclosed = tail.match(/<sb(?:\s[^>]*)?>([\s\S]*)$/i);
  if (unclosed) {
    blocks.push(unclosed[1]);
  }

  if (blocks.length === 0) {
    return { found: false, entries: [] };
  }

  const entries = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^(?:#|\/\/|<!--|角色名?\s*[|｜])/.test(line)) continue;
      if (/^(?:无变化|暂无|无|none)$/i.test(line)) continue;

      let parts = line.split(/\s*[|｜]\s*/);
      if (parts.length === 1) {
        const eqMatch = line.match(/^([^=＝：:]+?)\s*[=＝：:]\s*([+-]?\d+(?:\.\d+)?(?:\s*\/\s*1000)?)(?:\s*[（(](.*)[）)]|\s*[（(]([^）)]*))?$/);
        if (!eqMatch) continue;
        parts = [eqMatch[1], eqMatch[2], '', eqMatch[3] ?? eqMatch[4] ?? ''];
      }

      const name = cleanName(parts[0]);
      if (!name) continue;

      const score = parseNumericToken(parts[1]);
      if (!Number.isFinite(score)) continue;

      const delta = parts.length >= 3 ? parseNumericToken(parts[2]) : NaN;
      const stage = sliceText((parts[3] || '').trim(), MAX_STAGE_LENGTH);
      const reason = sliceText((parts[4] || '').trim(), MAX_REASON_LENGTH);
      const monologue = sliceText((parts[5] || '').trim().replace(/^「([\s\S]*)」$/, '$1'), MAX_TEXT_LENGTH);
      const summary = sliceText((parts.length > 7
        ? parts.slice(6).join('｜').trim()
        : (parts[6] || '').trim()
      ), MAX_TEXT_LENGTH);

      entries.push({
        name,
        score: clampScore(score),
        delta: Number.isFinite(delta) ? round1(delta) : null,
        stage,
        reason,
        monologue,
        summary,
      });
    }
  }

  return { found: true, entries };
}

/**
 * Strip <sb>...</sb> blocks safely.
 * Safety guards:
 * 1. Closed <sb>...</sb> blocks are stripped anywhere.
 * 2. An unclosed <sb> is ONLY stripped when it appears after a newline at the tail,
 *    and NEVER if stripping would turn a non-empty message completely blank.
 */
export function stripSlowBurnTags(text) {
  if (typeof text !== 'string' || !text) return text;

  // Check whether an unclosed trailing <sb> exists AFTER the last </sb> in the original text,
  // so stripping a closed block never causes an earlier stray <sb> to swallow middle story text.
  const lastCloseIdx = text.toLowerCase().lastIndexOf('</sb>');
  const tailAfterLastClose = lastCloseIdx >= 0 ? text.slice(lastCloseIdx + 5) : text;
  const hasTrailingUnclosed = SB_TAIL_UNCLOSED_STRIP_REGEX.test(tailAfterLastClose);

  let result = text;
  SB_CLOSED_STRIP_REGEX.lastIndex = 0;
  if (SB_CLOSED_STRIP_REGEX.test(result)) {
    SB_CLOSED_STRIP_REGEX.lastIndex = 0;
    result = result.replace(SB_CLOSED_STRIP_REGEX, '\n');
  }

  // Strip an unclosed trailing <sb> only when it genuinely appeared after the last </sb>
  // and real story content remains before it.
  if (hasTrailingUnclosed && SB_TAIL_UNCLOSED_STRIP_REGEX.test(result)) {
    const candidate = result.replace(SB_TAIL_UNCLOSED_STRIP_REGEX, '');
    if (candidate.trim().length > 0) {
      result = candidate;
    }
  }

  result = result.replace(/\n{3,}/g, '\n\n').trimEnd();
  // Never wipe an entire non-empty message to blank
  if (!result.trim() && text.trim()) {
    return text;
  }
  return result;
}

export function resolveCharacterName(rawName, existingChars = {}, aliases = {}) {
  let current = cleanName(rawName);
  if (!current) return '';

  const visited = new Set();
  while (aliases && aliases[current] && !visited.has(current) && visited.size < 8) {
    visited.add(current);
    current = cleanName(aliases[current]);
  }

  if (existingChars && Object.prototype.hasOwnProperty.call(existingChars, current)) {
    return current;
  }

  const targetKey = normalizeNameKey(current);
  for (const key of Object.keys(existingChars || {})) {
    if (normalizeNameKey(key) === targetKey) {
      return key;
    }
  }

  if (aliases && visited.size === 0) {
    for (const [aliasFrom, aliasTo] of Object.entries(aliases)) {
      if (normalizeNameKey(aliasFrom) === targetKey) {
        return resolveCharacterName(aliasTo, existingChars, aliases);
      }
    }
  }

  return current;
}

export function cloneChars(chars) {
  const out = {};
  if (!chars || typeof chars !== 'object') return out;
  for (const [k, v] of Object.entries(chars)) {
    if (!v || typeof v !== 'object') continue;
    out[k] = {
      score: clampScore(v.score ?? 0),
      delta: round1(v.delta ?? 0),
      stage: sliceText(v.stage || stageFromScore(v.score ?? 0), MAX_STAGE_LENGTH),
      reason: String(v.reason || '无'),
      monologue: String(v.monologue || ''),
      summary: String(v.summary || ''),
      lastFloor: Number.isFinite(Number(v.lastFloor)) ? Number(v.lastFloor) : 0,
    };
  }
  return out;
}

function resolveStage(rawStage, score, prevStage) {
  const expected = stageFromScore(score);
  const candidate = sliceText(String(rawStage || '').trim(), MAX_STAGE_LENGTH);
  if (!candidate) {
    return prevStage && !STANDARD_STAGES.has(prevStage) ? prevStage : expected;
  }
  if (STANDARD_STAGES.has(candidate) && candidate !== expected) {
    return expected;
  }
  return candidate;
}

export function applyTurnUpdates(prevChars, parsedEntries, floorNo, aliases = {}) {
  const basePrev = cloneChars(prevChars);
  const next = cloneChars(prevChars);
  const updatedNames = new Set();

  for (const info of Object.values(next)) {
    info.delta = 0;
    info.reason = '无';
  }

  for (const item of parsedEntries || []) {
    const canonicalName = resolveCharacterName(item.name, next, aliases);
    if (!canonicalName) continue;

    const origPrev = basePrev[canonicalName];
    const runningPrev = next[canonicalName];
    let finalScore = clampScore(item.score);
    let finalDelta;

    if (origPrev && Number.isFinite(Number(origPrev.score))) {
      const prevScore = clampScore(origPrev.score);
      let diff = round1(finalScore - prevScore);
      if (diff > MAX_POSITIVE_DELTA) {
        finalScore = clampScore(prevScore + MAX_POSITIVE_DELTA);
        diff = round1(finalScore - prevScore);
      }
      finalDelta = diff;
    } else if (runningPrev && updatedNames.has(canonicalName)) {
      const firstScore = clampScore(runningPrev.score);
      let diff = round1(finalScore - firstScore);
      if (diff > MAX_POSITIVE_DELTA) {
        finalScore = clampScore(firstScore + MAX_POSITIVE_DELTA);
      }
      finalDelta = item.delta !== null ? round1(item.delta) : finalScore;
    } else {
      finalDelta = item.delta !== null ? round1(item.delta) : finalScore;
    }

    const finalStage = resolveStage(item.stage, finalScore, runningPrev?.stage);
    const finalReason = item.reason || (finalDelta === 0 ? '无' : (runningPrev?.reason || '无'));
    const finalMonologue = item.monologue || runningPrev?.monologue || '';
    const finalSummary = item.summary || runningPrev?.summary || '';

    next[canonicalName] = {
      score: finalScore,
      delta: finalDelta,
      stage: finalStage,
      reason: finalReason,
      monologue: finalMonologue,
      summary: finalSummary,
      lastFloor: floorNo,
    };
    updatedNames.add(canonicalName);
  }

  return {
    floor: floorNo,
    updated: Array.from(updatedNames),
    rawEntries: Array.isArray(parsedEntries) ? parsedEntries.map((e) => ({ ...e })) : [],
    chars: next,
  };
}

export function getMessageSnapshot(msg) {
  const sb = msg?.extra?.slowburn;
  if (!sb || typeof sb !== 'object') return null;
  const swipeId = Number.isFinite(Number(msg?.swipe_id)) ? Number(msg.swipe_id) : 0;
  if (sb.swipes && typeof sb.swipes === 'object') {
    return Object.prototype.hasOwnProperty.call(sb.swipes, swipeId)
      ? sb.swipes[swipeId]
      : null;
  }
  if (sb.snapshot) {
    return sb.snapshot;
  }
  return null;
}

export function getLatestSnapshotBefore(chat, beforeIndex) {
  if (!Array.isArray(chat) || chat.length === 0) return null;
  const start = Math.min(chat.length - 1, beforeIndex - 1);
  for (let i = start; i >= 0; i--) {
    const snap = getMessageSnapshot(chat[i]);
    if (snap && snap.chars && typeof snap.chars === 'object') {
      return { index: i, snapshot: snap };
    }
  }
  return null;
}

export function recomputeFollowingSnapshots(chat, afterIndex, aliases = {}) {
  if (!Array.isArray(chat)) return [];
  const touchedIndices = [];
  const startFound = getLatestSnapshotBefore(chat, afterIndex + 1);
  let runningChars = startFound?.snapshot?.chars ? cloneChars(startFound.snapshot.chars) : {};

  for (let i = afterIndex + 1; i < chat.length; i++) {
    const msg = chat[i];
    if (!msg || msg.is_user || msg.is_system) continue;
    const snap = getMessageSnapshot(msg);
    if (!snap) continue;

    const swipeId = Number.isFinite(Number(msg.swipe_id)) ? Number(msg.swipe_id) : 0;
    const entries = Array.isArray(snap.rawEntries) ? snap.rawEntries : [];

    const adjustedEntries = entries.map((e) => {
      const canonical = resolveCharacterName(e.name, runningChars, aliases);
      const base = runningChars[canonical];
      if (base && e.delta !== null && Number.isFinite(Number(e.delta))) {
        return { ...e, score: clampScore(base.score + Number(e.delta)) };
      }
      return e;
    });

    const rebuilt = applyTurnUpdates(runningChars, adjustedEntries, i, aliases);
    if (snap.missedTag) rebuilt.missedTag = true;
    if (snap.msgHash) rebuilt.msgHash = snap.msgHash;

    if (!msg.extra) msg.extra = {};
    if (!msg.extra.slowburn) msg.extra.slowburn = { swipes: {} };
    if (!msg.extra.slowburn.swipes) msg.extra.slowburn.swipes = {};
    msg.extra.slowburn.swipes[swipeId] = rebuilt;
    delete msg.extra.slowburn.snapshot;

    runningChars = rebuilt.chars;
    touchedIndices.push(i);
  }
  return touchedIndices;
}

export function mergeCharacterInChars(chars, fromName, toName) {
  const next = cloneChars(chars);
  const src = next[fromName];
  if (!src || fromName === toName) return next;
  const dst = next[toName];
  if (!dst) {
    next[toName] = src;
  } else {
    next[toName] = {
      score: clampScore(Math.max(dst.score, src.score)),
      delta: dst.lastFloor >= src.lastFloor ? dst.delta : src.delta,
      stage: dst.lastFloor >= src.lastFloor ? dst.stage : src.stage,
      reason: dst.lastFloor >= src.lastFloor ? dst.reason : src.reason,
      monologue: dst.monologue || src.monologue,
      summary: dst.summary || src.summary,
      lastFloor: Math.max(dst.lastFloor, src.lastFloor),
    };
  }
  delete next[fromName];
  return next;
}

export function buildPromptPayload(chars, options = {}) {
  const outputMode = options.outputMode === 'compact' ? 'compact' : 'detailed';
  const active = getActiveRulePreset(options.rulePresets, options.activeRuleId);
  const body = stripOuterSlowBurnWrapper(active?.content || '');
  const ruleText = body ? `<情感慢热>\n${body}\n</情感慢热>` : '';

  const names = Object.keys(chars || {});
  let stateBlock;
  if (names.length === 0) {
    stateBlock = '[已建档情感进度] 暂无（首轮请按开局设定为有实质互动的有名人物定初始分并建档）。';
  } else {
    const lines = names.map((name) => {
      const c = chars[name];
      const safeName = cleanName(name);
      const safeStage = sliceText(String(c.stage || stageFromScore(c.score)).replace(/[\r\n]/g, ' '), MAX_PROMPT_STAGE_LENGTH);
      return `- ${safeName}: ${round1(c.score)}/1000 | ${safeStage}`;
    });
    stateBlock = `[已建档情感进度（换人/长对话严禁遗忘，必须承接此分数）]\n${lines.join('\n')}`;
  }

  const formatBlock = outputMode === 'compact'
    ? `[状态输出规则] 正文不手写状态栏。回复最末尾附加 <sb> 块，仅列本轮有实质互动的有名人物（未出场勿写，系统自动保留），每行严格用 | 分隔（字段内勿含 |）：
<sb>
角色名 | 新累计分 | 本轮变化 | 当前关系
</sb>`
    : `[状态输出规则] 正文不手写状态栏。回复最末尾附加 <sb> 块，仅列本轮有实质互动的有名人物（未出场勿写，系统自动保留），每行严格用 | 分隔 7 项（字段内勿含 |）：
<sb>
角色名 | 新累计分 | 本轮变化 | 当前关系 | 变化依据(无变化写无) | 第一人称此刻心声 | 一句话本轮概述
</sb>`;

  return [ruleText, stateBlock, formatBlock].filter(Boolean).join('\n\n');
}
