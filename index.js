import {
  FULL_SLOWBURN_RULE,
  SB_STREAM_HIDE_REGEX,
  SLIM_SLOWBURN_RULE,
  applyTurnUpdates,
  buildPromptPayload,
  clampScore,
  cloneChars,
  formatDelta,
  getLatestSnapshotBefore,
  getMessageSnapshot,
  hashText,
  mergeCharacterInChars,
  parseSlowBurnBlock,
  recomputeFollowingSnapshots,
  round1,
  stageFromScore,
  stripSlowBurnTags,
} from './core.js';

const EXT_KEY = 'slowburn_affection';
const EXT_VERSION = '1.0.3';
const REPO_SLUG = 'catmi1/st-slowburn-affection';
const UPDATE_MANIFEST_URLS = [
  `https://raw.githubusercontent.com/${REPO_SLUG}/main/manifest.json`,
  `https://testingcf.jsdelivr.net/gh/${REPO_SLUG}@main/manifest.json`,
];
const PROMPT_KEY = 'slowburn_affection_prompt';
const STREAM_REGEX_ID = 'slowburn-affection-stream-hide';
const FILTER_STORAGE_KEY = 'slowburn_affection_only_changed';
const MAX_INIT_RETRIES = 30;

const DEFAULT_SETTINGS = {
  globalEnabled: true,
  promptMode: 'full',      // 'full' | 'slim' | 'custom'
  customRule: '',
  outputMode: 'detailed',  // 'detailed' | 'compact'
  autoHideStreaming: true,
  disabledCards: {},       // { [cardKey]: true }
  hideBarCards: {},        // { [cardKey]: true }
};

let saveTimer = null;
let domObserver = null;
let observeTimer = null;
let scrollTimer = null;
let isProcessingMessage = false;
let initRetries = 0;

function getCtx() {
  return window.SillyTavern?.getContext?.() || null;
}

function getSettings() {
  const ctx = getCtx();
  if (!ctx || !ctx.extensionSettings) return { ...DEFAULT_SETTINGS };
  if (!ctx.extensionSettings[EXT_KEY] || typeof ctx.extensionSettings[EXT_KEY] !== 'object') {
    ctx.extensionSettings[EXT_KEY] = {};
  }
  const s = ctx.extensionSettings[EXT_KEY];
  if (typeof s.globalEnabled !== 'boolean') s.globalEnabled = DEFAULT_SETTINGS.globalEnabled;
  if (s.promptMode !== 'full' && s.promptMode !== 'slim' && s.promptMode !== 'custom') {
    s.promptMode = DEFAULT_SETTINGS.promptMode;
  }
  if (typeof s.customRule !== 'string') s.customRule = '';
  if (s.outputMode !== 'detailed' && s.outputMode !== 'compact') s.outputMode = DEFAULT_SETTINGS.outputMode;
  if (typeof s.autoHideStreaming !== 'boolean') s.autoHideStreaming = DEFAULT_SETTINGS.autoHideStreaming;
  if (!s.disabledCards || typeof s.disabledCards !== 'object') s.disabledCards = {};
  if (!s.hideBarCards || typeof s.hideBarCards !== 'object') s.hideBarCards = {};
  return s;
}

function saveSettings() {
  getCtx()?.saveSettingsDebounced?.();
}

function getCurrentCardKey() {
  const ctx = getCtx();
  if (!ctx) return '';
  if (ctx.groupId) return `group:${ctx.groupId}`;
  const ch = ctx.characters?.[ctx.characterId];
  if (ch?.avatar) return `char:${ch.avatar}`;
  if (ctx.characterId !== undefined && ctx.characterId !== null) return `chid:${ctx.characterId}`;
  return '';
}

function getCurrentCardLabel() {
  const ctx = getCtx();
  if (!ctx) return '未打开角色';
  if (ctx.groupId) {
    const g = ctx.groups?.find?.((x) => String(x.id) === String(ctx.groupId));
    return `群聊：${g?.name || ctx.groupId}`;
  }
  const ch = ctx.characters?.[ctx.characterId];
  return ch?.name || '未打开角色';
}

function isEnabledForCurrentCard() {
  const s = getSettings();
  if (!s.globalEnabled) return false;
  const key = getCurrentCardKey();
  if (!key) return false;
  return !s.disabledCards[key];
}

function isBarHiddenForCurrentCard() {
  const s = getSettings();
  const key = getCurrentCardKey();
  return Boolean(key && s.hideBarCards[key]);
}

function getChatAliases() {
  const ctx = getCtx();
  if (!ctx?.chatMetadata) return {};
  if (!ctx.chatMetadata.slowburn_aliases || typeof ctx.chatMetadata.slowburn_aliases !== 'object') {
    ctx.chatMetadata.slowburn_aliases = {};
  }
  return ctx.chatMetadata.slowburn_aliases;
}

function flushSaveChat() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
    try {
      getCtx()?.saveChat?.();
    } catch (err) {
      console.warn('[SlowBurn] flushSaveChat failed:', err);
    }
  }
}

function scheduleSaveChat() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      getCtx()?.saveChat?.();
    } catch (err) {
      console.warn('[SlowBurn] saveChat failed:', err);
    }
  }, 450);
}

/**
 * Optionally maintain a single markdownOnly streaming-hide regex inside ST's built-in regex list.
 */
function syncStreamingHideRegex() {
  const ctx = getCtx();
  const s = getSettings();
  if (!ctx?.extensionSettings) return;
  const list = ctx.extensionSettings.regex;
  if (!Array.isArray(list)) return;

  const shouldHave = Boolean(s.globalEnabled && s.autoHideStreaming);
  const idx = list.findIndex((r) => r && r.id === STREAM_REGEX_ID);

  if (shouldHave) {
    const entry = {
      id: STREAM_REGEX_ID,
      scriptName: '[情感慢热插件]流式隐藏标签',
      findRegex: SB_STREAM_HIDE_REGEX,
      replaceString: '',
      trimStrings: [],
      placement: [2],
      disabled: false,
      markdownOnly: true,
      promptOnly: false,
      runOnEdit: false,
      substituteRegex: 0,
      minDepth: null,
      maxDepth: null,
    };
    if (idx === -1) {
      list.push(entry);
      saveSettings();
    } else if (list[idx].findRegex !== entry.findRegex || list[idx].disabled) {
      list[idx] = entry;
      saveSettings();
    }
  } else if (idx !== -1) {
    list.splice(idx, 1);
    saveSettings();
  }
}

function getLatestStateForChat() {
  const ctx = getCtx();
  const chat = ctx?.chat;
  if (!Array.isArray(chat) || chat.length === 0) return { index: -1, chars: {} };
  const found = getLatestSnapshotBefore(chat, chat.length);
  if (!found) return { index: -1, chars: {} };
  return { index: found.index, chars: found.snapshot.chars || {} };
}

function refreshPrompt() {
  const ctx = getCtx();
  if (!ctx?.setExtensionPrompt) return;
  if (!isEnabledForCurrentCard()) {
    ctx.setExtensionPrompt(PROMPT_KEY, '', 1, 1, false, 0);
    return;
  }
  const s = getSettings();
  const { chars } = getLatestStateForChat();
  const payload = buildPromptPayload(chars, {
    promptMode: s.promptMode,
    customRule: s.customRule,
    outputMode: s.outputMode,
  });
  // position=1 (IN_CHAT), depth=1, scan=false, role=0 (SYSTEM)
  ctx.setExtensionPrompt(PROMPT_KEY, payload, 1, 1, false, 0);
}

function saveSnapshotOnMessage(msg, snapshot) {
  if (!msg || typeof msg !== 'object') return;
  if (!msg.extra || typeof msg.extra !== 'object') msg.extra = {};
  if (!msg.extra.slowburn || typeof msg.extra.slowburn !== 'object') {
    msg.extra.slowburn = { swipes: {} };
  }
  if (!msg.extra.slowburn.swipes || typeof msg.extra.slowburn.swipes !== 'object') {
    msg.extra.slowburn.swipes = {};
  }
  const swipeId = Number.isFinite(Number(msg.swipe_id)) ? Number(msg.swipe_id) : 0;
  msg.extra.slowburn.swipes[swipeId] = snapshot;
  delete msg.extra.slowburn.snapshot;
}

function processMessageAt(msgIndex, { allowEmptyCarry = true, cascade = false } = {}) {
  if (isProcessingMessage) return false;
  const ctx = getCtx();
  const chat = ctx?.chat;
  if (!Array.isArray(chat) || msgIndex < 0 || msgIndex >= chat.length) return false;
  if (!isEnabledForCurrentCard()) return false;

  const msg = chat[msgIndex];
  if (!msg || msg.is_user || msg.is_system) return false;

  isProcessingMessage = true;
  try {
    const swipeId = Number.isFinite(Number(msg.swipe_id)) ? Number(msg.swipe_id) : 0;
    const rawText = typeof msg.mes === 'string' ? msg.mes : '';
    const parsed = parseSlowBurnBlock(rawText);

    const prevFound = getLatestSnapshotBefore(chat, msgIndex);
    const prevChars = prevFound?.snapshot?.chars || {};
    const aliases = getChatAliases();

    let mesChanged = false;
    let stateChanged = false;

    if (parsed.found) {
      const cleaned = stripSlowBurnTags(rawText);
      const snapshot = applyTurnUpdates(prevChars, parsed.entries, msgIndex, aliases);
      snapshot.msgHash = hashText(cleaned);
      saveSnapshotOnMessage(msg, snapshot);
      stateChanged = true;

      if (cleaned !== rawText) {
        msg.mes = cleaned;
        mesChanged = true;
        if (Array.isArray(msg.swipes) && typeof msg.swipes[swipeId] === 'string') {
          msg.swipes[swipeId] = stripSlowBurnTags(msg.swipes[swipeId]);
        }
      }
    } else if (allowEmptyCarry && Object.keys(prevChars).length > 0) {
      const curHash = hashText(rawText);
      const existingSnap = getMessageSnapshot(msg);
      // Re-carry if no snapshot for this swipe yet OR message was re-rolled/replaced without <sb>
      if (!existingSnap || (existingSnap.msgHash && existingSnap.msgHash !== curHash)) {
        const carried = applyTurnUpdates(prevChars, [], msgIndex, aliases);
        carried.missedTag = true;
        carried.msgHash = curHash;
        saveSnapshotOnMessage(msg, carried);
        stateChanged = true;
      }
    }

    // Scrub stray <sb> tags from other swipes only when actually modified
    if (Array.isArray(msg.swipes)) {
      for (let j = 0; j < msg.swipes.length; j++) {
        const swipeText = msg.swipes[j];
        if (typeof swipeText === 'string' && /<sb(?:\s[^>]*)?>/i.test(swipeText)) {
          const swipeParsed = parseSlowBurnBlock(swipeText);
          const cleanedSwipe = stripSlowBurnTags(swipeText);
          if (swipeParsed.found && !msg.extra?.slowburn?.swipes?.[j]) {
            const snapJ = applyTurnUpdates(prevChars, swipeParsed.entries, msgIndex, aliases);
            snapJ.msgHash = hashText(cleanedSwipe);
            if (!msg.extra) msg.extra = {};
            if (!msg.extra.slowburn) msg.extra.slowburn = { swipes: {} };
            if (!msg.extra.slowburn.swipes) msg.extra.slowburn.swipes = {};
            msg.extra.slowburn.swipes[j] = snapJ;
            delete msg.extra.slowburn.snapshot;
            stateChanged = true;
          }
          if (cleanedSwipe !== swipeText) {
            msg.swipes[j] = cleanedSwipe;
            stateChanged = true;
          }
        }
      }
    }

    if (stateChanged && cascade && msgIndex < chat.length - 1) {
      const touched = recomputeFollowingSnapshots(chat, msgIndex, aliases);
      for (const tIdx of touched) {
        renderMessageStatusBar(tIdx);
      }
    }

    if (mesChanged) {
      try {
        ctx.updateMessageBlock?.(msgIndex, msg);
      } catch (_) {}
    }
    if (mesChanged || stateChanged) {
      scheduleSaveChat();
    }
    return mesChanged || stateChanged;
  } finally {
    isProcessingMessage = false;
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isOnlyChangedFilter() {
  return localStorage.getItem(FILTER_STORAGE_KEY) === '1';
}

function snapshotSignature(msgIndex, swipeId, snapshot, onlyChanged) {
  const chars = snapshot?.chars || {};
  const summary = Object.entries(chars)
    .map(([k, v]) => `${k}:${v.score}:${v.delta}:${v.stage}:${v.reason}:${v.monologue}:${v.summary}`)
    .join('|');
  return `${msgIndex}#${swipeId}#${onlyChanged ? 1 : 0}#${snapshot?.missedTag ? 1 : 0}#${summary}`;
}

function buildStatusBarElement(msgIndex, snapshot, sig) {
  const chars = snapshot?.chars || {};
  const allNames = Object.keys(chars);
  const onlyChanged = isOnlyChangedFilter();
  const updatedSet = new Set(snapshot?.updated || []);
  const shownNames = onlyChanged
    ? allNames.filter((name) => Number(chars[name]?.delta || 0) !== 0 || updatedSet.has(name))
    : allNames;

  const mount = document.createElement('div');
  mount.className = 'sb-status-mount';
  mount.dataset.sbFloor = String(msgIndex);
  mount.dataset.sbSig = sig;

  const details = document.createElement('details');
  details.className = 'sb-fold';
  // Collapsed by default per user preference

  const summary = document.createElement('summary');
  const label = allNames.length > 0 ? `情感进度 · ${allNames.length}人` : '情感进度';
  summary.innerHTML = `<span>✦</span><span>${escapeHtml(label)}</span><span class="sb-heart">❥</span>`;
  details.appendChild(summary);

  const body = document.createElement('div');
  body.className = 'sb-body';

  const toolbar = document.createElement('div');
  toolbar.className = 'sb-toolbar';
  const metaSpan = document.createElement('span');
  metaSpan.textContent = `第 ${msgIndex} 楼 · 共 ${allNames.length} 人` + (snapshot?.missedTag ? '（本轮未触发更新）' : '');
  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'sb-toggle-btn';
  toggleBtn.textContent = onlyChanged ? '仅本轮变化' : '全部已建档';
  toggleBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const nextVal = !isOnlyChangedFilter();
    localStorage.setItem(FILTER_STORAGE_KEY, nextVal ? '1' : '0');
    const wasOpen = details.open;
    renderMessageStatusBar(msgIndex, wasOpen, true);
  });
  toolbar.appendChild(metaSpan);
  toolbar.appendChild(toggleBtn);
  body.appendChild(toolbar);

  if (allNames.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'sb-empty';
    empty.textContent = '暂无已建档人物（有实质互动后自动记录）';
    body.appendChild(empty);
  } else if (shownNames.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'sb-empty';
    empty.textContent = '本轮无人分数变动（点右上角可切回「全部已建档」）';
    body.appendChild(empty);
  } else {
    for (const name of shownNames) {
      const info = chars[name];
      const section = document.createElement('section');
      section.className = 'sb-section';

      const deltaStr = formatDelta(info.delta);
      let inner = `
        <div class="sb-section-head">
          <div class="sb-char-name">${escapeHtml(name)}</div>
          <div class="sb-floor">第 ${escapeHtml(msgIndex)} 楼</div>
        </div>
        <div class="sb-score-row">
          <span class="sb-score-num">${escapeHtml(round1(info.score))}</span>
          <span class="sb-score-max">/ 1000</span>
          <span class="sb-spacer"></span>
          <span class="sb-delta">本轮变化 ${escapeHtml(deltaStr)}</span>
        </div>
        <div class="sb-divider"></div>
        <div class="sb-field">
          <div class="sb-field-label">当前关系</div>
          <div class="sb-stage-val">${escapeHtml(info.stage || stageFromScore(info.score))}</div>
        </div>
      `;

      if (info.reason) {
        inner += `
          <div class="sb-field">
            <div class="sb-field-label">变化依据</div>
            <div class="sb-text-val">${escapeHtml(info.reason)}</div>
          </div>
        `;
      }
      if (info.monologue) {
        inner += `
          <div class="sb-monologue">
            <div class="sb-field-label">此刻心声</div>
            <div class="sb-monologue-val">「${escapeHtml(info.monologue)}」</div>
          </div>
        `;
      }
      if (info.summary) {
        inner += `
          <div class="sb-field">
            <div class="sb-field-label">本轮概述</div>
            <div class="sb-text-val">${escapeHtml(info.summary)}</div>
          </div>
        `;
      }
      inner += '<div class="sb-divider-end"></div>';

      section.innerHTML = inner;
      body.appendChild(section);
    }
  }

  details.appendChild(body);
  mount.appendChild(details);
  return mount;
}

function renderMessageStatusBar(msgIndex, preserveOpen = false, force = false) {
  const ctx = getCtx();
  const chat = ctx?.chat;
  if (!Array.isArray(chat) || msgIndex < 0 || msgIndex >= chat.length) return;

  const mesEl = document.querySelector(`#chat .mes[mesid="${msgIndex}"]`);
  if (!mesEl) return;

  const existing = mesEl.querySelector('.sb-status-mount');

  if (!isEnabledForCurrentCard() || isBarHiddenForCurrentCard()) {
    if (existing) existing.remove();
    return;
  }

  const msg = chat[msgIndex];
  if (!msg || msg.is_user || msg.is_system) {
    if (existing) existing.remove();
    return;
  }

  const snapshot = getMessageSnapshot(msg);
  if (!snapshot) {
    if (existing) existing.remove();
    return;
  }

  const swipeId = Number.isFinite(Number(msg.swipe_id)) ? Number(msg.swipe_id) : 0;
  const sig = snapshotSignature(msgIndex, swipeId, snapshot, isOnlyChangedFilter());
  if (!force && existing && existing.dataset.sbSig === sig) {
    return;
  }

  const wasOpen = preserveOpen || Boolean(existing?.querySelector('details.sb-fold')?.open);
  const host = mesEl.querySelector('.mes_block') || mesEl;
  const node = buildStatusBarElement(msgIndex, snapshot, sig);
  if (wasOpen) {
    const det = node.querySelector('details.sb-fold');
    if (det) det.open = true;
  }

  if (existing) {
    existing.replaceWith(node);
  } else {
    const mesText = host.querySelector('.mes_text');
    if (mesText && mesText.parentNode === host) {
      mesText.insertAdjacentElement('afterend', node);
    } else {
      host.appendChild(node);
    }
  }
}

function renderAllVisibleStatusBars(force = false) {
  const mesNodes = document.querySelectorAll('#chat .mes[mesid]');
  for (const el of mesNodes) {
    const id = Number(el.getAttribute('mesid'));
    if (Number.isFinite(id)) {
      renderMessageStatusBar(id, false, force);
    }
  }
}

function ensureLatestTargetMessage() {
  const ctx = getCtx();
  const chat = ctx?.chat;
  if (!Array.isArray(chat) || chat.length === 0) return -1;
  for (let i = chat.length - 1; i >= 0; i--) {
    if (chat[i] && !chat[i].is_user && !chat[i].is_system) return i;
  }
  return chat.length - 1;
}

function mutateLatestChars(mutator) {
  const ctx = getCtx();
  const chat = ctx?.chat;
  if (!Array.isArray(chat) || chat.length === 0) {
    window.toastr?.warning?.('请先打开一个聊天再操作');
    return false;
  }
  const latest = getLatestStateForChat();
  const targetIdx = latest.index >= 0 ? latest.index : ensureLatestTargetMessage();
  if (targetIdx < 0) return false;

  const updatedChars = mutator(cloneChars(latest.chars), targetIdx);
  if (!updatedChars) return false;

  const prevSnap = getMessageSnapshot(chat[targetIdx]);
  const snapshot = {
    floor: targetIdx,
    updated: prevSnap?.updated || [],
    rawEntries: prevSnap?.rawEntries || [],
    missedTag: prevSnap?.missedTag,
    msgHash: prevSnap?.msgHash,
    chars: updatedChars,
  };
  saveSnapshotOnMessage(chat[targetIdx], snapshot);
  scheduleSaveChat();
  refreshPrompt();
  renderMessageStatusBar(targetIdx, false, true);
  renderSettingsCharsList(true);
  return true;
}

/**
 * Inline drawer form helper (avoids broken window.prompt on Android WebView / TauriTavern).
 */
function openInlineForm({ title, fields, onSubmit }) {
  const area = document.getElementById('sb_inline_form');
  if (!area) return;
  area.innerHTML = '';
  area.style.display = 'flex';

  const heading = document.createElement('div');
  heading.className = 'sb-form-title';
  heading.textContent = title;
  area.appendChild(heading);

  const inputs = {};
  for (const f of fields) {
    const lbl = document.createElement('label');
    lbl.className = 'sb-form-field';
    const span = document.createElement('span');
    span.textContent = f.label;
    lbl.appendChild(span);

    const el = f.multiline ? document.createElement('textarea') : document.createElement('input');
    if (!f.multiline) el.type = f.type || 'text';
    if (f.multiline) el.rows = f.rows || 4;
    el.value = f.value ?? '';
    el.placeholder = f.placeholder || '';
    el.className = 'sb-input';
    lbl.appendChild(el);
    area.appendChild(lbl);
    inputs[f.name] = el;
  }

  const btnRow = document.createElement('div');
  btnRow.className = 'sb-actions-bar';
  const okBtn = document.createElement('button');
  okBtn.type = 'button';
  okBtn.className = 'sb-mini-btn sb-btn-primary';
  okBtn.textContent = '确定';
  okBtn.addEventListener('click', () => {
    const values = {};
    for (const [k, el] of Object.entries(inputs)) values[k] = el.value;
    if (onSubmit(values) !== false) {
      area.style.display = 'none';
      area.innerHTML = '';
    }
  });

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'sb-mini-btn';
  cancelBtn.textContent = '取消';
  cancelBtn.addEventListener('click', () => {
    area.style.display = 'none';
    area.innerHTML = '';
  });

  btnRow.appendChild(okBtn);
  btnRow.appendChild(cancelBtn);
  area.appendChild(btnRow);
}

function renderSettingsCharsList(force = false) {
  const box = document.getElementById('sb_char_list');
  const cardLabel = document.getElementById('sb_card_label');
  const cardToggle = document.getElementById('sb_card_enabled');
  const hideBarToggle = document.getElementById('sb_card_hide_bar');
  if (!box) return;

  const s = getSettings();
  const key = getCurrentCardKey();
  if (cardLabel) cardLabel.textContent = getCurrentCardLabel();
  if (cardToggle) {
    cardToggle.disabled = !key;
    cardToggle.checked = Boolean(key && !s.disabledCards[key]);
  }
  if (hideBarToggle) {
    hideBarToggle.disabled = !key;
    hideBarToggle.checked = Boolean(key && s.hideBarCards[key]);
  }

  if (!force && box.offsetParent === null) return;

  const { chars } = getLatestStateForChat();
  const names = Object.keys(chars);
  box.innerHTML = '';

  if (names.length === 0) {
    box.innerHTML = '<div class="sb-note">当前聊天暂无已建档人物（发送对话后自动建档，或点上方「+ 新增」）。</div>';
    return;
  }

  for (const name of names) {
    const info = chars[name];
    const row = document.createElement('div');
    row.className = 'sb-char-item';

    const meta = document.createElement('div');
    meta.className = 'sb-char-meta';
    meta.innerHTML = `<strong>${escapeHtml(name)}</strong><span class="sb-note">${escapeHtml(round1(info.score))}/1000 · ${escapeHtml(info.stage)}</span>`;

    const actions = document.createElement('div');
    actions.className = 'sb-char-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'sb-mini-btn';
    editBtn.textContent = '修改';
    editBtn.addEventListener('click', () => {
      openInlineForm({
        title: `修改「${name}」档案`,
        fields: [
          { name: 'score', label: '累计进度（-200 ~ 1000，允许1位小数）', type: 'number', value: String(info.score) },
          { name: 'stage', label: '当前关系（留空按分数自动判定）', value: info.stage || stageFromScore(info.score) },
          { name: 'reason', label: '变化依据', value: info.reason || '无' },
          { name: 'monologue', label: '此刻心声', value: info.monologue || '', multiline: true, rows: 2 },
          { name: 'summary', label: '本轮概述', value: info.summary || '', multiline: true, rows: 2 },
        ],
        onSubmit: ({ score, stage, reason, monologue, summary }) => {
          const num = Number(String(score).trim());
          if (!Number.isFinite(num)) {
            window.toastr?.warning?.('请输入有效数字');
            return false;
          }
          const newScore = clampScore(num);
          mutateLatestChars((c) => {
            if (!c[name]) return null;
            c[name].score = newScore;
            c[name].stage = stage.trim() || stageFromScore(newScore);
            c[name].reason = reason.trim() || '无';
            c[name].monologue = monologue.trim();
            c[name].summary = summary.trim();
            return c;
          });
          window.toastr?.success?.(`已更新「${name}」档案`);
          return true;
        },
      });
    });

    const mergeBtn = document.createElement('button');
    mergeBtn.type = 'button';
    mergeBtn.className = 'sb-mini-btn';
    mergeBtn.textContent = '改名/合并';
    mergeBtn.addEventListener('click', () => {
      openInlineForm({
        title: `改名或合并「${name}」（后续 AI 写旧名将自动归并）`,
        fields: [
          { name: 'target', label: '目标角色名', value: name },
        ],
        onSubmit: ({ target }) => {
          const toName = String(target || '').trim();
          if (!toName || toName === name) return true;
          mutateLatestChars((c) => mergeCharacterInChars(c, name, toName));
          const aliases = getChatAliases();
          aliases[name] = toName;
          getCtx()?.saveMetadataDebounced?.();
          window.toastr?.success?.(`已将「${name}」归并到「${toName}」`);
          return true;
        },
      });
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'sb-mini-btn';
    delBtn.textContent = '删';
    delBtn.addEventListener('click', () => {
      mutateLatestChars((c) => {
        delete c[name];
        return c;
      });
      window.toastr?.info?.(`已移除「${name}」`);
    });

    actions.appendChild(editBtn);
    actions.appendChild(mergeBtn);
    actions.appendChild(delBtn);
    row.appendChild(meta);
    row.appendChild(actions);
    box.appendChild(row);
  }
}

function compareSemver(a, b) {
  const pa = String(a || '0').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function getLocalVersion() {
  try {
    const ctx = getCtx();
    const m = ctx?.getExtensionManifest?.('st-slowburn-affection');
    if (m?.version) return String(m.version);
  } catch (_) {}
  return EXT_VERSION;
}

async function checkExtensionUpdate() {
  const statusEl = document.getElementById('sb_update_status');
  const btn = document.getElementById('sb_btn_check_update');
  const localVer = getLocalVersion();
  if (btn) btn.disabled = true;
  if (statusEl) statusEl.textContent = '正在检查更新...';

  let remoteManifest = null;
  let lastErr = '';
  for (const baseUrl of UPDATE_MANIFEST_URLS) {
    try {
      const resp = await fetch(`${baseUrl}?t=${Date.now()}`, { cache: 'no-store' });
      if (!resp.ok) {
        lastErr = `HTTP ${resp.status}`;
        continue;
      }
      const data = await resp.json();
      if (data && data.version) {
        remoteManifest = data;
        break;
      }
    } catch (err) {
      lastErr = err?.message || 'network error';
    }
  }

  if (btn) btn.disabled = false;

  if (!remoteManifest) {
    const msg = `检查更新失败（${lastErr || '网络异常'}），请确认网络可访问 GitHub`;
    if (statusEl) statusEl.textContent = msg;
    window.toastr?.warning?.(msg);
    return;
  }

  const remoteVer = String(remoteManifest.version).trim();
  if (compareSemver(remoteVer, localVer) > 0) {
    const msg = `发现新版本 v${remoteVer}（当前 v${localVer}），请到「管理扩展」点击更新并刷新`;
    if (statusEl) statusEl.textContent = msg;
    window.toastr?.info?.(msg, '✦ 情感慢热状态栏有新版本');
  } else {
    const msg = `已是最新版本（v${localVer}）`;
    if (statusEl) statusEl.textContent = msg;
    window.toastr?.success?.(msg);
  }
}

function mountSettingsPanel() {
  if (document.getElementById('sb_settings_drawer')) return;
  const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
  if (!host) return;

  const s = getSettings();
  const wrapper = document.createElement('div');
  wrapper.id = 'sb_settings_drawer';
  wrapper.className = 'inline-drawer';
  wrapper.innerHTML = `
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>✦ 情感慢热状态栏</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="sb-settings-box">
        <div class="sb-row">
          <span class="sb-note">当前版本：v${escapeHtml(getLocalVersion())}</span>
          <button type="button" class="sb-mini-btn" id="sb_btn_check_update">检查更新</button>
        </div>
        <div id="sb_update_status" class="sb-note"></div>
        <div class="sb-row">
          <label><input type="checkbox" id="sb_global_enabled" ${s.globalEnabled ? 'checked' : ''}> 插件总开关</label>
          <label><input type="checkbox" id="sb_auto_hide_stream" ${s.autoHideStreaming ? 'checked' : ''}> 流式防闪现</label>
        </div>
        <div class="sb-row">
          <label><input type="checkbox" id="sb_card_enabled"> 当前卡启用（<span id="sb_card_label">-</span>）</label>
          <label><input type="checkbox" id="sb_card_hide_bar"> 仅本卡隐藏状态栏</label>
        </div>
        <div class="sb-row">
          <span>慢热规则：</span>
          <select id="sb_prompt_mode" class="sb-select">
            <option value="full" ${s.promptMode === 'full' ? 'selected' : ''}>完整原版（约850字）</option>
            <option value="slim" ${s.promptMode === 'slim' ? 'selected' : ''}>精简省流（约420字）</option>
            <option value="custom" ${s.promptMode === 'custom' ? 'selected' : ''}>自定义规则</option>
          </select>
        </div>
        <div id="sb_custom_rule_box" class="sb-inline-form" style="display:${s.promptMode === 'custom' ? 'flex' : 'none'};">
          <div class="sb-form-title">自定义慢热规则（留空则自动回退默认原版）</div>
          <textarea id="sb_custom_rule_input" class="sb-input" rows="6" placeholder="粘贴或修改你的慢热规则提示词...">${escapeHtml(s.customRule)}</textarea>
          <div class="sb-actions-bar">
            <button type="button" class="sb-mini-btn sb-btn-primary" id="sb_btn_save_rule">保存规则</button>
            <button type="button" class="sb-mini-btn" id="sb_btn_fill_full">填入原版</button>
            <button type="button" class="sb-mini-btn" id="sb_btn_fill_slim">填入精简版</button>
          </div>
        </div>
        <div class="sb-row">
          <span>状态栏字段：</span>
          <select id="sb_output_mode" class="sb-select">
            <option value="detailed" ${s.outputMode === 'detailed' ? 'selected' : ''}>完整 7 项（含依据/心声/概述）</option>
            <option value="compact" ${s.outputMode === 'compact' ? 'selected' : ''}>极简 4 项（仅分数与关系）</option>
          </select>
        </div>
        <hr style="opacity:0.2;margin:2px 0;">
        <div class="sb-row">
          <b>当前聊天人物档案</b>
          <div class="sb-actions-bar">
            <button type="button" class="sb-mini-btn" id="sb_btn_add">+ 新增</button>
            <button type="button" class="sb-mini-btn" id="sb_btn_export">导出</button>
            <button type="button" class="sb-mini-btn" id="sb_btn_import">导入</button>
          </div>
        </div>
        <div id="sb_inline_form" class="sb-inline-form" style="display:none;"></div>
        <div id="sb_char_list" class="sb-char-table"></div>
        <div class="sb-note">数据按聊天与楼层分支独立保存，不碰 MVU 的 stat_data，也不依赖提示词模板（EJS）。新开聊天默认从 0 起算。</div>
      </div>
    </div>
  `;
  host.appendChild(wrapper);

  // Refresh character list whenever the user opens the drawer
  wrapper.querySelector('.inline-drawer-toggle')?.addEventListener('click', () => {
    setTimeout(() => renderSettingsCharsList(true), 50);
  });

  document.getElementById('sb_btn_check_update')?.addEventListener('click', () => {
    checkExtensionUpdate();
  });

  document.getElementById('sb_global_enabled')?.addEventListener('change', (e) => {
    const st = getSettings();
    st.globalEnabled = Boolean(e.target.checked);
    saveSettings();
    syncStreamingHideRegex();
    refreshPrompt();
    renderAllVisibleStatusBars(true);
  });

  document.getElementById('sb_auto_hide_stream')?.addEventListener('change', (e) => {
    const st = getSettings();
    st.autoHideStreaming = Boolean(e.target.checked);
    saveSettings();
    syncStreamingHideRegex();
  });

  document.getElementById('sb_card_enabled')?.addEventListener('change', (e) => {
    const key = getCurrentCardKey();
    if (!key) return;
    const st = getSettings();
    if (e.target.checked) delete st.disabledCards[key];
    else st.disabledCards[key] = true;
    saveSettings();
    refreshPrompt();
    renderAllVisibleStatusBars(true);
  });

  document.getElementById('sb_card_hide_bar')?.addEventListener('change', (e) => {
    const key = getCurrentCardKey();
    if (!key) return;
    const st = getSettings();
    if (e.target.checked) st.hideBarCards[key] = true;
    else delete st.hideBarCards[key];
    saveSettings();
    renderAllVisibleStatusBars(true);
  });

  document.getElementById('sb_prompt_mode')?.addEventListener('change', (e) => {
    const st = getSettings();
    const val = e.target.value;
    st.promptMode = val === 'slim' ? 'slim' : (val === 'custom' ? 'custom' : 'full');
    const box = document.getElementById('sb_custom_rule_box');
    const ta = document.getElementById('sb_custom_rule_input');
    if (box) box.style.display = st.promptMode === 'custom' ? 'flex' : 'none';
    if (st.promptMode === 'custom' && ta && !ta.value.trim()) {
      ta.value = FULL_SLOWBURN_RULE;
    }
    saveSettings();
    refreshPrompt();
  });

  document.getElementById('sb_btn_save_rule')?.addEventListener('click', () => {
    const ta = document.getElementById('sb_custom_rule_input');
    if (!ta) return;
    const st = getSettings();
    st.customRule = ta.value.trim();
    saveSettings();
    refreshPrompt();
    window.toastr?.success?.(st.customRule ? '自定义慢热规则已保存并生效' : '已清空自定义规则（回退默认原版）');
  });

  document.getElementById('sb_btn_fill_full')?.addEventListener('click', () => {
    const ta = document.getElementById('sb_custom_rule_input');
    if (ta) ta.value = FULL_SLOWBURN_RULE;
  });

  document.getElementById('sb_btn_fill_slim')?.addEventListener('click', () => {
    const ta = document.getElementById('sb_custom_rule_input');
    if (ta) ta.value = SLIM_SLOWBURN_RULE;
  });

  document.getElementById('sb_output_mode')?.addEventListener('change', (e) => {
    const st = getSettings();
    st.outputMode = e.target.value === 'compact' ? 'compact' : 'detailed';
    saveSettings();
    refreshPrompt();
  });

  document.getElementById('sb_btn_add')?.addEventListener('click', () => {
    openInlineForm({
      title: '手动新增角色',
      fields: [
        { name: 'name', label: '角色名', placeholder: '例如：林晚' },
        { name: 'score', label: '初始累计进度（初识填 0）', type: 'number', value: '0' },
        { name: 'stage', label: '当前关系（留空按分数自动判定）', placeholder: '例如：已有恋人 / 初识' },
      ],
      onSubmit: ({ name, score, stage }) => {
        const clean = String(name || '').trim();
        if (!clean) {
          window.toastr?.warning?.('请输入角色名');
          return false;
        }
        const num = clampScore(Number(score));
        mutateLatestChars((c, floor) => {
          c[clean] = {
            score: num,
            delta: 0,
            stage: stage.trim() || stageFromScore(num),
            reason: '手动建档',
            monologue: '',
            summary: '',
            lastFloor: floor,
          };
          return c;
        });
        window.toastr?.success?.(`已手动建档「${clean}」`);
        return true;
      },
    });
  });

  document.getElementById('sb_btn_export')?.addEventListener('click', () => {
    const { chars } = getLatestStateForChat();
    const text = JSON.stringify({ chars, aliases: getChatAliases() }, null, 2);
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(
        () => window.toastr?.success?.('已复制当前聊天档案 JSON 到剪贴板'),
        () => openInlineForm({
          title: '复制以下 JSON 备份',
          fields: [{ name: 'json', label: '档案内容', value: text, multiline: true, rows: 6 }],
          onSubmit: () => true,
        })
      );
    } else {
      openInlineForm({
        title: '复制以下 JSON 备份',
        fields: [{ name: 'json', label: '档案内容', value: text, multiline: true, rows: 6 }],
        onSubmit: () => true,
      });
    }
  });

  document.getElementById('sb_btn_import')?.addEventListener('click', () => {
    openInlineForm({
      title: '粘贴之前导出的 JSON',
      fields: [{ name: 'json', label: 'JSON 内容', placeholder: '{"chars": {...}}', multiline: true, rows: 5 }],
      onSubmit: ({ json }) => {
        try {
          const parsed = JSON.parse(String(json || '').trim());
          const importedChars = parsed.chars || parsed;
          if (!importedChars || typeof importedChars !== 'object') throw new Error('格式无效');
          mutateLatestChars((c) => ({ ...c, ...cloneChars(importedChars) }));
          if (parsed.aliases && typeof parsed.aliases === 'object') {
            Object.assign(getChatAliases(), parsed.aliases);
            getCtx()?.saveMetadataDebounced?.();
          }
          window.toastr?.success?.('导入成功');
          return true;
        } catch (err) {
          window.toastr?.error?.(`导入失败：${err.message}`);
          return false;
        }
      },
    });
  });

  renderSettingsCharsList(true);
}

function scheduleVisibleRender() {
  if (scrollTimer) return;
  scrollTimer = setTimeout(() => {
    scrollTimer = null;
    renderAllVisibleStatusBars();
  }, 150);
}

function attachChatObserver() {
  if (domObserver) domObserver.disconnect();
  const chatEl = document.getElementById('chat');
  if (!chatEl) return;

  domObserver = new MutationObserver(() => {
    if (observeTimer) clearTimeout(observeTimer);
    observeTimer = setTimeout(() => {
      renderAllVisibleStatusBars();
    }, 120);
  });
  // Strictly childList only (never subtree) to prevent replaceWith feedback loops
  domObserver.observe(chatEl, { childList: true });

  // Passive scroll listener ensures older floors revealed under TauriTavern virtualization get mounted
  chatEl.removeEventListener('scroll', scheduleVisibleRender);
  chatEl.addEventListener('scroll', scheduleVisibleRender, { passive: true });
}

function initExtension() {
  const ctx = getCtx();
  if (!ctx?.eventSource || !ctx?.eventTypes || !ctx?.extensionSettings) {
    if (++initRetries < MAX_INIT_RETRIES) {
      setTimeout(initExtension, 400);
    }
    return;
  }

  getSettings();
  syncStreamingHideRegex();
  mountSettingsPanel();
  attachChatObserver();
  refreshPrompt();
  renderAllVisibleStatusBars();

  const { eventSource, eventTypes } = ctx;

  eventSource.on(eventTypes.CHAT_CHANGED, () => {
    flushSaveChat();
    syncStreamingHideRegex();
    attachChatObserver();
    refreshPrompt();
    renderSettingsCharsList();
    setTimeout(() => renderAllVisibleStatusBars(true), 80);
  });

  if (eventTypes.GENERATION_STARTED) {
    eventSource.on(eventTypes.GENERATION_STARTED, () => {
      refreshPrompt();
    });
  }
  if (eventTypes.GENERATION_AFTER_COMMANDS) {
    eventSource.on(eventTypes.GENERATION_AFTER_COMMANDS, () => {
      refreshPrompt();
    });
  }

  eventSource.on(eventTypes.MESSAGE_RECEIVED, (msgIndex) => {
    const idx = Number.isFinite(Number(msgIndex)) ? Number(msgIndex) : (ctx.chat?.length ?? 1) - 1;
    processMessageAt(idx, { allowEmptyCarry: true, cascade: false });
    refreshPrompt();
    renderMessageStatusBar(idx, false, true);
    renderSettingsCharsList();
  });

  if (eventTypes.CHARACTER_MESSAGE_RENDERED) {
    eventSource.on(eventTypes.CHARACTER_MESSAGE_RENDERED, (msgIndex) => {
      const idx = Number.isFinite(Number(msgIndex)) ? Number(msgIndex) : -1;
      if (idx >= 0) renderMessageStatusBar(idx);
    });
  }

  if (eventTypes.MESSAGE_SWIPED) {
    eventSource.on(eventTypes.MESSAGE_SWIPED, (msgIndex) => {
      const idx = Number(msgIndex);
      if (Number.isFinite(idx)) {
        processMessageAt(idx, { allowEmptyCarry: false, cascade: true });
        renderMessageStatusBar(idx, false, true);
      }
      refreshPrompt();
      renderSettingsCharsList();
    });
  }

  const onEditOrUpdate = (msgIndex) => {
    if (isProcessingMessage) return;
    const idx = Number(msgIndex);
    if (Number.isFinite(idx)) {
      processMessageAt(idx, { allowEmptyCarry: false, cascade: true });
      renderMessageStatusBar(idx, false, true);
    }
    refreshPrompt();
    renderSettingsCharsList();
  };

  if (eventTypes.MESSAGE_UPDATED) eventSource.on(eventTypes.MESSAGE_UPDATED, onEditOrUpdate);
  if (eventTypes.MESSAGE_EDITED) eventSource.on(eventTypes.MESSAGE_EDITED, onEditOrUpdate);

  if (eventTypes.MESSAGE_DELETED) {
    eventSource.on(eventTypes.MESSAGE_DELETED, () => {
      refreshPrompt();
      renderSettingsCharsList();
      setTimeout(() => renderAllVisibleStatusBars(), 60);
    });
  }

  console.info('[SlowBurn] 情感慢热好感状态栏扩展已就绪');
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => setTimeout(initExtension, 300));
} else {
  setTimeout(initExtension, 300);
}
