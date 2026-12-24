/**
 * Hot-reloadable runtime module for ✦ 情感慢热状态栏.
 * Receives `core` from index.js bootstrapper so cache-busted hot reloads replace both core and UI cleanly.
 */

export const APP_VERSION = '1.1.7';

const EXT_KEY = 'slowburn_affection';
const REPO_SLUG = 'catmi1/st-slowburn-affection';
const GITHUB_API_MANIFEST_URL = `https://api.github.com/repos/${REPO_SLUG}/contents/manifest.json?ref=main`;
const UPDATE_MANIFEST_URLS = [
  `https://raw.githubusercontent.com/${REPO_SLUG}/main/manifest.json`,
  `https://testingcf.jsdelivr.net/gh/${REPO_SLUG}@main/manifest.json`,
];
const PROMPT_KEY = 'slowburn_affection_prompt';
const STREAM_REGEX_ID = 'slowburn-affection-stream-hide';
const FILTER_STORAGE_KEY = 'slowburn_affection_only_changed';
const MAX_INIT_RETRIES = 30;

export function mount(host) {
  const {
    MAX_STAGE_LENGTH,
    SLOWBURN_CLOSED_HIDE_REGEX,
    SLOWBURN_STREAM_HIDE_REGEX,
    applyTurnUpdates,
    buildPromptPayload,
    clampScore,
    cloneChars,
    compareSemver,
    createDefaultRulePresets,
    formatDelta,
    getActiveRulePreset,
    getLatestSnapshotBefore,
    getMessageSnapshot,
    hashText,
    mergeCharacterInChars,
    normalizeRulePresets,
    parseSlowBurnBlock,
    recomputeFollowingSnapshots,
    round1,
    sliceText,
    stageFromScore,
    stripOuterSlowBurnWrapper,
    stripSlowBurnTags,
  } = host.core;

  const folderName = host.folderName || 'st-slowburn-affection';
  const localVersion = host.localVersion || APP_VERSION;

  let saveTimer = null;
  let domObserver = null;
  let observeTimer = null;
  let scrollTimer = null;
  let isProcessingMessage = false;
  let isUpdating = false;
  let settingsNormalized = false;
  let initRetries = 0;
  let initTimer = null;
  let bootCheckTimer = null;
  let regexRetryTimer = null;
  let disposed = false;
  let latestRemoteVersion = null;
  const boundEvents = [];

  function getCtx() {
    return window.SillyTavern?.getContext?.() || null;
  }

  function getSettings() {
    const ctx = getCtx();
    if (!ctx || !ctx.extensionSettings) {
      const defaults = createDefaultRulePresets();
      return {
        globalEnabled: true,
        outputMode: 'detailed',
        autoHideStreaming: true,
        rulePresets: defaults,
        activeRuleId: defaults[0].id,
        disabledCards: {},
        hideBarCards: {},
      };
    }
    if (!ctx.extensionSettings[EXT_KEY] || typeof ctx.extensionSettings[EXT_KEY] !== 'object') {
      ctx.extensionSettings[EXT_KEY] = {};
    }
    const s = ctx.extensionSettings[EXT_KEY];
    if (typeof s.globalEnabled !== 'boolean') s.globalEnabled = true;
    if (s.outputMode !== 'detailed' && s.outputMode !== 'compact') s.outputMode = 'detailed';
    if (typeof s.autoHideStreaming !== 'boolean') s.autoHideStreaming = true;
    if (!s.disabledCards || typeof s.disabledCards !== 'object') s.disabledCards = {};
    if (!s.hideBarCards || typeof s.hideBarCards !== 'object') s.hideBarCards = {};

    // Initialize or migrate older settings into selectable rulePresets
    if (!Array.isArray(s.rulePresets) || s.rulePresets.length === 0) {
      const presets = createDefaultRulePresets();
      let activeId = presets[0].id;
      if (s.promptMode === 'custom' && typeof s.customRule === 'string' && s.customRule.trim()) {
        presets.push({
          id: 'sb_preset_custom_migrated',
          name: '我的自定义规则',
          content: stripOuterSlowBurnWrapper(s.customRule),
        });
        activeId = 'sb_preset_custom_migrated';
      } else if (s.promptMode === 'slim') {
        activeId = presets[1].id;
      }
      s.rulePresets = presets;
      s.activeRuleId = activeId;
      settingsNormalized = true;
      ctx.saveSettingsDebounced?.();
    } else if (!settingsNormalized) {
      s.rulePresets = normalizeRulePresets(s.rulePresets);
      if (!s.rulePresets.some((p) => p.id === s.activeRuleId)) {
        s.activeRuleId = s.rulePresets[0].id;
      }
      settingsNormalized = true;
    }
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

  function syncStreamingHideRegex(allowRetry = false) {
    const ctx = getCtx();
    const s = getSettings();
    if (!ctx?.extensionSettings) return;
    const list = ctx.extensionSettings.regex;
    if (!Array.isArray(list)) {
      if (allowRetry && !regexRetryTimer && !disposed) {
        regexRetryTimer = setTimeout(() => {
          regexRetryTimer = null;
          if (!disposed) syncStreamingHideRegex(false);
        }, 1500);
      }
      return;
    }

    const enabled = isEnabledForCurrentCard();
    const idx = list.findIndex((r) => r && r.id === STREAM_REGEX_ID);

    if (enabled) {
      const targetRegex = s.autoHideStreaming ? SLOWBURN_STREAM_HIDE_REGEX : SLOWBURN_CLOSED_HIDE_REGEX;
      const entry = {
        id: STREAM_REGEX_ID,
        scriptName: '[情感慢热插件]流式隐藏标签',
        findRegex: targetRegex,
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
      rulePresets: s.rulePresets,
      activeRuleId: s.activeRuleId,
      outputMode: s.outputMode,
    });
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
        if (!existingSnap || (existingSnap.msgHash && existingSnap.msgHash !== curHash)) {
          const carried = applyTurnUpdates(prevChars, [], msgIndex, aliases);
          carried.missedTag = true;
          carried.msgHash = curHash;
          saveSnapshotOnMessage(msg, carried);
          stateChanged = true;
        }
      }

      if (Array.isArray(msg.swipes)) {
        for (let j = 0; j < msg.swipes.length; j++) {
          const swipeText = msg.swipes[j];
          const isText = typeof swipeText === 'string';
          const hasSlowBurnTag = isText && /<slowburn(?:\s[^>]*)?>/i.test(swipeText);
          const hasSbTag = isText && /<sb(?:\s[^>]*)?>/i.test(swipeText);
          if (isText && (hasSlowBurnTag || hasSbTag)) {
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
            // Legacy <sb> is only rewritten when it actually parsed as SlowBurn data;
            // foreign YAML/JSON/HTML <sb> status bars must never be altered.
            const canRewriteSwipe = hasSlowBurnTag
              || (hasSbTag && swipeParsed.found && cleanedSwipe !== swipeText);
            if (canRewriteSwipe && cleanedSwipe !== swipeText) {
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

      // IMPORTANT: Never call ctx.updateMessageBlock() or mutate .mes_text DOM here!
      // Mutating .mes_text wipes out third-party renderers (LittleWhiteBox / JS-Slash-Runner /
      // immersive themes / summary widgets / TauriTavern ChatSurface) and causes blank messages.
      // `msg.mes` is cleaned for future prompts & reloads; live hiding is handled by markdownOnly regex.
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
    try {
      return localStorage.getItem(FILTER_STORAGE_KEY) === '1';
    } catch (_) {
      return false;
    }
  }

  function setOnlyChangedFilter(flag) {
    try {
      localStorage.setItem(FILTER_STORAGE_KEY, flag ? '1' : '0');
    } catch (_) {}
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

    const mountEl = document.createElement('div');
    mountEl.className = 'sb-status-mount';
    mountEl.dataset.sbFloor = String(msgIndex);
    mountEl.dataset.sbSig = sig;

    const details = document.createElement('details');
    details.className = 'sb-fold';

    const summary = document.createElement('summary');
    const label = allNames.length > 0 ? `情感进度 · ${allNames.length}人` : '情感进度';
    summary.innerHTML = `<span class="sb-star">✦</span><span class="sb-summary-label">${escapeHtml(label)}</span><span class="sb-heart">❥</span>`;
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
      setOnlyChangedFilter(nextVal);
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
    mountEl.appendChild(details);
    return mountEl;
  }

  const PIXEL_TRACK_LIST_RE = /^(?:\d+(?:\.\d+)?px\s*)+$/i;

  function getEffectiveLayoutContainer(el) {
    let cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      try {
        const cs = window.getComputedStyle(cur);
        if (cs && cs.display && cs.display !== 'contents') {
          return { el: cur, cs };
        }
      } catch (_) {
        return { el: cur, cs: null };
      }
      cur = cur.parentElement;
    }
    return { el, cs: null };
  }

  function mountStatusBarNode(hostEl, mesEl, node, existing) {
    // Remove previous mount before measuring so grid track counts exclude our own old row.
    if (existing && existing !== node) {
      existing.remove();
    } else if (node.parentNode) {
      node.remove();
    }

    node.style.removeProperty('grid-row');
    node.style.removeProperty('grid-column');
    node.style.removeProperty('flex');

    const layout = getEffectiveLayoutContainer(hostEl);
    const disp = layout.cs?.display || '';
    const isGrid = disp === 'grid' || disp === 'inline-grid';
    const isFlex = disp === 'flex' || disp === 'inline-flex';

    if (isGrid && layout.cs) {
      const rowsStr = (layout.cs.gridTemplateRows || '').trim();
      if (PIXEL_TRACK_LIST_RE.test(rowsStr)) {
        const rowCount = rowsStr.split(/\s+/).length;
        if (rowCount >= 1) {
          node.style.setProperty('grid-row', `${rowCount + 1} / auto`, 'important');
        }
      }
    } else if (isFlex && layout.cs) {
      const dir = layout.cs.flexDirection || '';
      if (dir.startsWith('row') && layout.cs.flexWrap !== 'nowrap') {
        node.style.setProperty('flex', '0 0 100%', 'important');
      } else if (dir.startsWith('column')) {
        node.style.setProperty('flex', '0 0 auto', 'important');
      }
    }

    // Always append to the end of .mes_block so we never displace mesText.nextElementSibling
    // used by third-party summary / theater / renderer extensions.
    hostEl.appendChild(node);

    // Post-mount guard for CSS Grid themes:
    // 1. If explicit grid-row landed above or overlapping .mes_text, release grid-row back to auto + order:9999.
    // 2. If width is still trapped in a narrow column (< 60% of .mes_text), try spanning all resolved columns.
    if (isGrid) {
      try {
        const mesText = mesEl.querySelector('.mes_text');
        const textRect = mesText?.getBoundingClientRect?.();
        let nodeRect = node.getBoundingClientRect();
        if (textRect && textRect.height > 0 && nodeRect.height > 0 && nodeRect.top < textRect.bottom - 2) {
          node.style.removeProperty('grid-row');
          nodeRect = node.getBoundingClientRect();
        }
        if (textRect && textRect.width > 120 && nodeRect.width > 0 && nodeRect.width < textRect.width * 0.6) {
          const colsStr = (window.getComputedStyle(layout.el).gridTemplateColumns || '').trim();
          if (PIXEL_TRACK_LIST_RE.test(colsStr)) {
            const colCount = colsStr.split(/\s+/).length;
            if (colCount > 1) {
              node.style.setProperty('grid-column', `1 / span ${colCount}`, 'important');
            }
          }
        }
      } catch (_) {}
    }

    node.dataset.sbLayoutMode = disp;
  }

  function needsLayoutRepair(hostEl, existing) {
    const layout = getEffectiveLayoutContainer(hostEl);
    const disp = layout.cs?.display || '';
    if (existing.dataset.sbLayoutMode === disp) return false;
    if ((disp === 'grid' || disp === 'inline-grid') && !existing.style.gridRow) {
      const rowsStr = (layout.cs?.gridTemplateRows || '').trim();
      if (PIXEL_TRACK_LIST_RE.test(rowsStr)) return true;
    }
    if ((disp === 'flex' || disp === 'inline-flex') && !existing.style.flex) {
      const dir = layout.cs?.flexDirection || '';
      if (dir.startsWith('row') && layout.cs?.flexWrap !== 'nowrap') return true;
    }
    return false;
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

    const hostEl = mesEl.querySelector('.mes_block') || mesEl;
    const swipeId = Number.isFinite(Number(msg.swipe_id)) ? Number(msg.swipe_id) : 0;
    const sig = snapshotSignature(msgIndex, swipeId, snapshot, isOnlyChangedFilter());
    if (!force && existing && existing.dataset.sbSig === sig) {
      if (needsLayoutRepair(hostEl, existing)) {
        mountStatusBarNode(hostEl, mesEl, existing, existing);
      }
      return;
    }

    const wasOpen = preserveOpen || Boolean(existing?.querySelector('details.sb-fold')?.open);
    const node = buildStatusBarElement(msgIndex, snapshot, sig);
    if (wasOpen) {
      const det = node.querySelector('details.sb-fold');
      if (det) det.open = true;
    }

    mountStatusBarNode(hostEl, mesEl, node, existing);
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

  function openInlineForm(containerId, { title, fields, onSubmit }) {
    const area = document.getElementById(containerId);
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
    okBtn.textContent = '保存';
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

  function fetchWithTimeout(url, options = {}, ms = 12000) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return fetch(url, { ...options, signal: AbortSignal.timeout(ms) });
    }
    return fetch(url, options);
  }

  async function detectExtensionGlobalFlag() {
    const ctx = getCtx();
    try {
      const discResp = await fetchWithTimeout('/api/extensions/discover', {
        headers: ctx?.getRequestHeaders?.() || {},
      }, 10000);
      if (discResp.ok) {
        const list = await discResp.json();
        const match = Array.isArray(list)
          ? list.find((x) => x && (x.name === `third-party/${folderName}` || x.name === folderName))
          : null;
        if (match && match.type === 'global') return true;
      }
    } catch (_) {}
    return false;
  }

  async function fetchRemoteManifestNoCache() {
    // 1. GitHub Contents API has zero CDN lag (unlike raw.githubusercontent.com's 5-min Fastly cache)
    try {
      const resp = await fetchWithTimeout(
        GITHUB_API_MANIFEST_URL,
        {
          cache: 'no-store',
          headers: { Accept: 'application/vnd.github.raw+json' },
        },
        10000
      );
      if (resp.ok) {
        const data = await resp.json();
        if (data && data.version) return data;
      }
    } catch (_) {}

    // 2. Fallback to raw / jsDelivr
    let lastErr = '';
    for (const baseUrl of UPDATE_MANIFEST_URLS) {
      try {
        const resp = await fetchWithTimeout(`${baseUrl}?t=${Date.now()}`, { cache: 'no-store' }, 10000);
        if (!resp.ok) {
          lastErr = `HTTP ${resp.status}`;
          continue;
        }
        const data = await resp.json();
        if (data && data.version) return data;
      } catch (err) {
        lastErr = err?.message || 'network error';
      }
    }
    throw new Error(lastErr || 'network error');
  }

  /**
   * Call /api/extensions/update + hot-reload JS & CSS with zero page reload.
   */
  async function performHotUpdate() {
    if (isUpdating || disposed) return;
    isUpdating = true;

    const ctx = getCtx();
    const updateBtn = document.getElementById('sb_btn_do_update');
    const checkBtn = document.getElementById('sb_btn_check_update');
    const statusEl = document.getElementById('sb_update_status');
    if (updateBtn) {
      updateBtn.disabled = true;
      updateBtn.textContent = '更新中...';
    }
    if (checkBtn) checkBtn.disabled = true;
    if (statusEl) statusEl.textContent = '正在拉取最新版本并热更新...';

    let gitUpdated = false;
    try {
      const isGlobal = await detectExtensionGlobalFlag();
      const headers = {
        ...(ctx?.getRequestHeaders?.() || {}),
        'Content-Type': 'application/json',
      };
      const resp = await fetchWithTimeout('/api/extensions/update', {
        method: 'POST',
        headers,
        body: JSON.stringify({ extensionName: folderName, global: isGlobal }),
      }, 30000);

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(errText || `HTTP ${resp.status}`);
      }
      gitUpdated = true;

      if (typeof host.hotReload === 'function') {
        await host.hotReload();
        window.toastr?.success?.(
          latestRemoteVersion
            ? `已热更新到 v${latestRemoteVersion}（如界面异常请刷新）`
            : '热更新完成（如界面异常请刷新）',
          '✦ 情感慢热状态栏'
        );
      } else {
        window.toastr?.success?.('更新完成，请刷新页面生效');
      }
    } catch (err) {
      const msg = gitUpdated
        ? `代码已拉取成功，但热重载失败（${err?.message || '未知错误'}），请直接刷新页面生效`
        : `一键更新失败（${err?.message || '未知错误'}），可前往「管理扩展」手动点更新`;
      if (!disposed) {
        if (statusEl) statusEl.textContent = msg;
        if (updateBtn) {
          updateBtn.disabled = false;
          updateBtn.textContent = latestRemoteVersion ? `立即更新 v${latestRemoteVersion}` : '立即更新';
        }
        if (checkBtn) checkBtn.disabled = false;
      }
      window.toastr?.error?.(msg);
    } finally {
      isUpdating = false;
    }
  }

  async function checkExtensionUpdate({ silent = false } = {}) {
    if (isUpdating || disposed) return;
    const ctx = getCtx();
    const statusEl = document.getElementById('sb_update_status');
    const checkBtn = document.getElementById('sb_btn_check_update');
    const updateBtn = document.getElementById('sb_btn_do_update');
    if (checkBtn && !silent) checkBtn.disabled = true;
    if (statusEl && !silent) statusEl.textContent = '正在检查更新...';

    // 1. Live git check via ST/TauriTavern /api/extensions/version (zero CDN cache!)
    let gitOutdated = false;
    let gitChecked = false;
    try {
      const isGlobal = await detectExtensionGlobalFlag();
      const vResp = await fetchWithTimeout('/api/extensions/version', {
        method: 'POST',
        headers: {
          ...(ctx?.getRequestHeaders?.() || {}),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ extensionName: folderName, global: isGlobal }),
      }, 15000);
      if (vResp.ok) {
        const vData = await vResp.json();
        if (typeof vData?.isUpToDate === 'boolean') {
          gitChecked = true;
          gitOutdated = !vData.isUpToDate;
        }
      }
    } catch (_) {}

    // 2. Also fetch remote manifest.json for readable version number
    let remoteManifest = null;
    let lastErr = '';
    try {
      remoteManifest = await fetchRemoteManifestNoCache();
    } catch (err) {
      lastErr = err?.message || 'network error';
    }

    if (disposed || isUpdating) return;
    if (checkBtn && !silent) checkBtn.disabled = false;

    if (!gitChecked && !remoteManifest) {
      if (!silent) {
        const msg = `检查更新失败（${lastErr || '网络异常'}）`;
        if (statusEl) statusEl.textContent = msg;
        window.toastr?.warning?.(msg);
      }
      return;
    }

    const remoteVer = remoteManifest?.version ? String(remoteManifest.version).trim() : '';
    const hasNewerSemver = Boolean(remoteVer && compareSemver(remoteVer, localVersion) > 0);
    const hasUpdate = gitOutdated || hasNewerSemver;

    if (hasUpdate) {
      latestRemoteVersion = hasNewerSemver ? remoteVer : '';
      const label = latestRemoteVersion ? `v${latestRemoteVersion}` : '新提交';
      const msg = `发现更新（${label}，当前 v${localVersion}），点「立即更新」即可热更新`;
      if (statusEl) statusEl.textContent = msg;
      if (updateBtn) {
        updateBtn.style.display = 'inline-block';
        updateBtn.disabled = false;
        updateBtn.textContent = latestRemoteVersion ? `立即更新 v${latestRemoteVersion}` : '立即更新';
      }
      if (!silent) {
        window.toastr?.info?.(msg, '✦ 情感慢热状态栏有新版本');
      }
    } else {
      latestRemoteVersion = null;
      if (updateBtn) updateBtn.style.display = 'none';
      if (!silent) {
        const msg = `已是最新版本（v${localVersion}）`;
        if (statusEl) statusEl.textContent = msg;
        window.toastr?.success?.(msg);
      }
    }
  }

  function renderRulePresetSelector() {
    const sel = document.getElementById('sb_rule_select');
    const delBtn = document.getElementById('sb_btn_del_rule');
    if (!sel) return;

    const s = getSettings();
    const presets = s.rulePresets;
    const active = getActiveRulePreset(presets, s.activeRuleId);
    s.activeRuleId = active.id;

    sel.innerHTML = '';
    for (const p of presets) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      if (p.id === active.id) opt.selected = true;
      sel.appendChild(opt);
    }

    if (delBtn) {
      delBtn.disabled = presets.length <= 1;
    }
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
        openInlineForm('sb_inline_form', {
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
              c[name].stage = sliceText(stage.trim(), MAX_STAGE_LENGTH) || stageFromScore(newScore);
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
        openInlineForm('sb_inline_form', {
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

  function mountSettingsPanel() {
    const hostEl = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!hostEl) return;

    const existing = document.getElementById('sb_settings_drawer');
    const wasDrawerOpen = Boolean(existing?.querySelector('.inline-drawer-content')?.style.display === 'block' || existing?.querySelector('.inline-drawer-icon')?.classList.contains('up'));
    if (existing) existing.remove();

    const s = getSettings();
    const wrapper = document.createElement('div');
    wrapper.id = 'sb_settings_drawer';
    wrapper.className = 'inline-drawer';
    wrapper.innerHTML = `
      <div class="inline-drawer-toggle inline-drawer-header">
        <b>✦ 情感慢热状态栏</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down ${wasDrawerOpen ? 'up' : 'down'}"></div>
      </div>
      <div class="inline-drawer-content" style="${wasDrawerOpen ? 'display:block;' : ''}">
        <div class="sb-settings-box">
          <div class="sb-row">
            <span class="sb-note">当前版本：v${escapeHtml(localVersion)}</span>
            <div class="sb-actions-bar">
              <button type="button" class="sb-mini-btn sb-btn-accent" id="sb_btn_do_update" style="display:none;">立即更新</button>
              <button type="button" class="sb-mini-btn" id="sb_btn_check_update">检查更新</button>
            </div>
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
            <select id="sb_rule_select" class="sb-select"></select>
          </div>
          <div class="sb-actions-bar">
            <button type="button" class="sb-mini-btn" id="sb_btn_edit_rule">修改当前</button>
            <button type="button" class="sb-mini-btn" id="sb_btn_add_rule">+ 新增规则</button>
            <button type="button" class="sb-mini-btn" id="sb_btn_del_rule">删除当前</button>
            <button type="button" class="sb-mini-btn" id="sb_btn_reset_rules">重置默认</button>
          </div>
          <div id="sb_rule_inline_form" class="sb-inline-form" style="display:none;"></div>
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
    hostEl.appendChild(wrapper);

    wrapper.querySelector('.inline-drawer-toggle')?.addEventListener('click', () => {
      setTimeout(() => {
        if (disposed) return;
        renderRulePresetSelector();
        renderSettingsCharsList(true);
      }, 50);
    });

    document.getElementById('sb_btn_check_update')?.addEventListener('click', () => {
      checkExtensionUpdate({ silent: false });
    });

    document.getElementById('sb_btn_do_update')?.addEventListener('click', () => {
      performHotUpdate();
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
      syncStreamingHideRegex();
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

    document.getElementById('sb_output_mode')?.addEventListener('change', (e) => {
      const st = getSettings();
      st.outputMode = e.target.value === 'compact' ? 'compact' : 'detailed';
      saveSettings();
      refreshPrompt();
    });

    document.getElementById('sb_rule_select')?.addEventListener('change', (e) => {
      const st = getSettings();
      st.activeRuleId = e.target.value;
      saveSettings();
      refreshPrompt();
      const form = document.getElementById('sb_rule_inline_form');
      if (form) {
        form.style.display = 'none';
        form.innerHTML = '';
      }
      renderRulePresetSelector();
    });

    document.getElementById('sb_btn_edit_rule')?.addEventListener('click', () => {
      const st = getSettings();
      const active = getActiveRulePreset(st.rulePresets, st.activeRuleId);
      const targetId = active.id;
      openInlineForm('sb_rule_inline_form', {
        title: `修改规则「${active.name}」`,
        fields: [
          { name: 'name', label: '选项名称', value: active.name },
          { name: 'content', label: '规则内容', value: active.content, multiline: true, rows: 6 },
        ],
        onSubmit: ({ name, content }) => {
          const list = getSettings().rulePresets;
          const target = list.find((p) => p.id === targetId);
          if (!target) return true;
          const cleanName = String(name || '').trim().slice(0, 60);
          if (!cleanName) {
            window.toastr?.warning?.('请填写选项名称');
            return false;
          }
          target.name = cleanName;
          target.content = stripOuterSlowBurnWrapper(content);
          saveSettings();
          refreshPrompt();
          renderRulePresetSelector();
          window.toastr?.success?.(`已保存规则「${target.name}」`);
          return true;
        },
      });
    });

    document.getElementById('sb_btn_add_rule')?.addEventListener('click', () => {
      const st = getSettings();
      const active = getActiveRulePreset(st.rulePresets, st.activeRuleId);
      openInlineForm('sb_rule_inline_form', {
        title: '新增自定义慢热规则',
        fields: [
          { name: 'name', label: '选项名称', placeholder: '例如：极慢热纯爱 / 快节奏甜文' },
          { name: 'content', label: '规则内容（已预填当前规则方便改）', value: active.content, multiline: true, rows: 6 },
        ],
        onSubmit: ({ name, content }) => {
          const cleanName = String(name || '').trim().slice(0, 60);
          const cleanBody = stripOuterSlowBurnWrapper(content);
          if (!cleanName || !cleanBody) {
            window.toastr?.warning?.('请填写选项名称和规则内容');
            return false;
          }
          const curSettings = getSettings();
          const newId = `sb_preset_${Date.now()}`;
          curSettings.rulePresets.push({
            id: newId,
            name: cleanName,
            content: cleanBody,
          });
          curSettings.activeRuleId = newId;
          saveSettings();
          refreshPrompt();
          renderRulePresetSelector();
          window.toastr?.success?.(`已新增并切换到「${cleanName}」`);
          return true;
        },
      });
    });

    document.getElementById('sb_btn_del_rule')?.addEventListener('click', () => {
      const st = getSettings();
      if (st.rulePresets.length <= 1) {
        window.toastr?.warning?.('至少保留 1 条慢热规则');
        return;
      }
      const idx = st.rulePresets.findIndex((p) => p.id === st.activeRuleId);
      if (idx < 0) return;
      const [removed] = st.rulePresets.splice(idx, 1);
      st.activeRuleId = st.rulePresets[Math.max(0, idx - 1)].id;
      saveSettings();
      refreshPrompt();
      renderRulePresetSelector();
      window.toastr?.info?.(`已删除规则「${removed.name}」`);
    });

    document.getElementById('sb_btn_reset_rules')?.addEventListener('click', () => {
      const st = getSettings();
      const defaults = createDefaultRulePresets();
      st.rulePresets = defaults;
      st.activeRuleId = defaults[0].id;
      saveSettings();
      refreshPrompt();
      renderRulePresetSelector();
      window.toastr?.success?.('已重置为默认规则（完整原版 / 精简省流）');
    });

    document.getElementById('sb_btn_add')?.addEventListener('click', () => {
      openInlineForm('sb_inline_form', {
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
              stage: sliceText(stage.trim(), MAX_STAGE_LENGTH) || stageFromScore(num),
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
          () => openInlineForm('sb_inline_form', {
            title: '复制以下 JSON 备份',
            fields: [{ name: 'json', label: '档案内容', value: text, multiline: true, rows: 6 }],
            onSubmit: () => true,
          })
        );
      } else {
        openInlineForm('sb_inline_form', {
          title: '复制以下 JSON 备份',
          fields: [{ name: 'json', label: '档案内容', value: text, multiline: true, rows: 6 }],
          onSubmit: () => true,
        });
      }
    });

    document.getElementById('sb_btn_import')?.addEventListener('click', () => {
      openInlineForm('sb_inline_form', {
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

    renderRulePresetSelector();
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
    domObserver.observe(chatEl, { childList: true });

    chatEl.removeEventListener('scroll', scheduleVisibleRender);
    chatEl.addEventListener('scroll', scheduleVisibleRender, { passive: true });
  }

  function bindEvent(eventSource, evName, handler) {
    if (!evName) return;
    // Always wrap listeners in try/catch so SlowBurn can NEVER abort downstream extensions
    // (such as LittleWhiteBox, JS-Slash-Runner, summary plugins, or immersive themes).
    const safeHandler = (...args) => {
      if (disposed) return;
      try {
        return handler(...args);
      } catch (err) {
        console.error(`[SlowBurn] error in ${evName} handler:`, err);
      }
    };
    eventSource.on(evName, safeHandler);
    boundEvents.push([eventSource, evName, safeHandler]);
  }

  function start() {
    if (disposed) return;
    const ctx = getCtx();
    if (!ctx?.eventSource || !ctx?.eventTypes || !ctx?.extensionSettings) {
      if (++initRetries < MAX_INIT_RETRIES) {
        initTimer = setTimeout(start, 400);
      }
      return;
    }

    getSettings();
    syncStreamingHideRegex(true);
    mountSettingsPanel();
    attachChatObserver();
    refreshPrompt();
    renderAllVisibleStatusBars(true);

    const { eventSource, eventTypes } = ctx;

    bindEvent(eventSource, eventTypes.CHAT_CHANGED, () => {
      flushSaveChat();
      syncStreamingHideRegex();
      attachChatObserver();
      refreshPrompt();
      renderSettingsCharsList();
      setTimeout(() => {
        if (!disposed) renderAllVisibleStatusBars(true);
      }, 80);
    });

    bindEvent(eventSource, eventTypes.GENERATION_STARTED, () => {
      refreshPrompt();
    });

    bindEvent(eventSource, eventTypes.GENERATION_AFTER_COMMANDS, () => {
      refreshPrompt();
    });

    bindEvent(eventSource, eventTypes.MESSAGE_RECEIVED, (msgIndex) => {
      const idx = Number.isFinite(Number(msgIndex)) ? Number(msgIndex) : (ctx.chat?.length ?? 1) - 1;
      processMessageAt(idx, { allowEmptyCarry: true, cascade: false });
      refreshPrompt();
      renderSettingsCharsList();
      // Defer DOM mount until after CHARACTER_MESSAGE_RENDERED & third-party renderers finish
      setTimeout(() => {
        if (!disposed) renderMessageStatusBar(idx, false, true);
      }, 60);
    });

    bindEvent(eventSource, eventTypes.CHARACTER_MESSAGE_RENDERED, (msgIndex) => {
      const idx = Number.isFinite(Number(msgIndex)) ? Number(msgIndex) : -1;
      if (idx >= 0) {
        setTimeout(() => {
          if (!disposed) renderMessageStatusBar(idx);
        }, 0);
      }
    });

    bindEvent(eventSource, eventTypes.MESSAGE_SWIPED, (msgIndex) => {
      const idx = Number.isFinite(Number(msgIndex)) ? Number(msgIndex) : -1;
      if (idx >= 0) {
        processMessageAt(idx, { allowEmptyCarry: false, cascade: true });
        setTimeout(() => {
          if (!disposed) renderMessageStatusBar(idx, false, true);
        }, 60);
      }
      refreshPrompt();
      renderSettingsCharsList();
    });

    const onEditOrUpdate = (msgIndex) => {
      if (isProcessingMessage) return;
      const idx = Number(msgIndex);
      if (Number.isFinite(idx)) {
        processMessageAt(idx, { allowEmptyCarry: false, cascade: true });
        setTimeout(() => {
          if (!disposed) renderMessageStatusBar(idx, false, true);
        }, 60);
      }
      refreshPrompt();
      renderSettingsCharsList();
    };

    bindEvent(eventSource, eventTypes.MESSAGE_UPDATED, onEditOrUpdate);
    bindEvent(eventSource, eventTypes.MESSAGE_EDITED, onEditOrUpdate);

    bindEvent(eventSource, eventTypes.MESSAGE_DELETED, () => {
      refreshPrompt();
      renderSettingsCharsList();
      setTimeout(() => {
        if (!disposed) renderAllVisibleStatusBars();
      }, 60);
    });

    // Silent background update check 3s after boot so "立即更新" button appears automatically if a new release exists
    bootCheckTimer = setTimeout(() => {
      if (!disposed) checkExtensionUpdate({ silent: true });
    }, 3000);

    console.info(`[SlowBurn] ✦ 情感慢热状态栏 v${localVersion} 已就绪`);
  }

  start();

  // Cleanup function invoked automatically before a hot reload
  return function cleanup() {
    disposed = true;
    flushSaveChat();
    if (initTimer) clearTimeout(initTimer);
    if (observeTimer) clearTimeout(observeTimer);
    if (scrollTimer) clearTimeout(scrollTimer);
    if (bootCheckTimer) clearTimeout(bootCheckTimer);
    if (regexRetryTimer) clearTimeout(regexRetryTimer);
    if (domObserver) domObserver.disconnect();
    const chatEl = document.getElementById('chat');
    if (chatEl) chatEl.removeEventListener('scroll', scheduleVisibleRender);
    for (const [es, evName, fn] of boundEvents) {
      try {
        if (typeof es.removeListener === 'function') es.removeListener(evName, fn);
        else if (typeof es.off === 'function') es.off(evName, fn);
      } catch (_) {}
    }
    boundEvents.length = 0;
  };
}
