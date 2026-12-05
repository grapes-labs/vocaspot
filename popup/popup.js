// VocaSpot - Vocabulary spotter for English learners
// Copyright (C) 2026 Grapes Labs by Viet Hoa Nguyen
// Licensed under GPL v3 — see LICENSE for details

const CEFR_DESCRIPTIONS = {
  A1: 'Beginner — basic everyday words',
  A2: 'Elementary — simple familiar topics',
  B1: 'Intermediate — common work and study words',
  B2: 'Upper-Intermediate — complex topic vocabulary',
  C1: 'Advanced — sophisticated and nuanced words',
  C2: 'Proficient — rare and specialised vocabulary',
};

// Must match MIN_HIGHLIGHTS / MAX_HIGHLIGHTS / DEFAULT_HIGHLIGHTS in content_script.js.
const MIN_CUSTOM_HIGHLIGHTS = 1;
const MAX_CUSTOM_HIGHLIGHTS = 100;
const DEFAULT_CUSTOM_HIGHLIGHTS = 20;

let currentSettings = {
  targetLevel: 'B2',
  highlightStyle: 'underline-dashed',
  includeHigherLevels: false,
  highlightAmount: 'normal',
  customMaxHighlights: DEFAULT_CUSTOM_HIGHLIGHTS,
  disabledSites: [],
};

async function loadSettings() {
  const stored = await chrome.storage.sync.get({
    targetLevel: 'B2',
    highlightStyle: 'underline-dashed',
    includeHigherLevels: false,
    highlightAmount: 'normal',
    customMaxHighlights: DEFAULT_CUSTOM_HIGHLIGHTS,
    disabledSites: [],
  });
  currentSettings = { ...currentSettings, ...stored };
}

function applyUI() {
  document.querySelectorAll('.vs-cefr-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.level === currentSettings.targetLevel);
  });
  document.getElementById('cefr-desc').textContent =
    CEFR_DESCRIPTIONS[currentSettings.targetLevel] || '';

  document.querySelectorAll('.vs-swatch').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.style === currentSettings.highlightStyle);
  });

  document.getElementById('higher-toggle').checked = currentSettings.includeHigherLevels;

  document.querySelectorAll('.vs-amount-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.amount === currentSettings.highlightAmount);
  });
  document.getElementById('custom-amount').hidden = currentSettings.highlightAmount !== 'custom';
  document.getElementById('custom-max').value = currentSettings.customMaxHighlights;
}

// Returns the typed custom amount as a whole number in 1..100,
// or null when the field is empty or not a number.
function readCustomMax(input) {
  const n = Math.round(Number(input.value));
  if (input.value.trim() === '' || !Number.isFinite(n)) return null;
  return Math.min(MAX_CUSTOM_HIGHLIGHTS, Math.max(MIN_CUSTOM_HIGHLIGHTS, n));
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

async function getHostname() {
  const tab = await getActiveTab();
  if (!tab?.url) return null;
  try {
    const u = new URL(tab.url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.hostname;
  } catch {
    return null;
  }
}

async function loadSiteToggle() {
  const hostname = await getHostname();
  const toggle = document.getElementById('site-toggle');
  if (!hostname) {
    toggle.disabled = true;
    return;
  }
  toggle.checked = !currentSettings.disabledSites.includes(hostname);
}

async function notifyTab() {
  const tab = await getActiveTab();
  if (!tab?.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, {
      action: 'settingsUpdated',
      settings: {
        targetLevel: currentSettings.targetLevel,
        highlightStyle: currentSettings.highlightStyle,
        includeHigherLevels: currentSettings.includeHigherLevels,
        highlightAmount: currentSettings.highlightAmount,
        customMaxHighlights: currentSettings.customMaxHighlights,
      },
    });
  } catch {
    // No content script is listening in this tab. This happens when the tab
    // was already open before the extension was installed, reloaded or
    // updated: Chrome does not inject the new content script into existing
    // tabs. The setting is saved, but the page only picks it up after a
    // reload, so tell the user instead of failing silently.
    // Skip non-web pages (chrome://, new tab), where VocaSpot never runs.
    if (await getHostname()) showReloadHint(tab.id);
  }
}

function showReloadHint(tabId) {
  const hint = document.getElementById('reload-hint');
  hint.hidden = false;
  document.getElementById('reload-page-btn').onclick = () => {
    chrome.tabs.reload(tabId);
    window.close();
  };
}

function bindEvents() {
  document.querySelectorAll('.vs-cefr-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      currentSettings.targetLevel = btn.dataset.level;
      applyUI();
      await chrome.storage.sync.set({ targetLevel: currentSettings.targetLevel });
      notifyTab();
    });
  });

  document.querySelectorAll('.vs-swatch').forEach(btn => {
    btn.addEventListener('click', async () => {
      currentSettings.highlightStyle = btn.dataset.style;
      applyUI();
      await chrome.storage.sync.set({ highlightStyle: currentSettings.highlightStyle });
      notifyTab();
    });
  });

  document.getElementById('higher-toggle').addEventListener('change', async e => {
    currentSettings.includeHigherLevels = e.target.checked;
    await chrome.storage.sync.set({ includeHigherLevels: currentSettings.includeHigherLevels });
    notifyTab();
  });

  document.querySelectorAll('.vs-amount-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      currentSettings.highlightAmount = btn.dataset.amount;
      applyUI();
      await chrome.storage.sync.set({ highlightAmount: currentSettings.highlightAmount });
      notifyTab();
      if (btn.dataset.amount === 'custom') document.getElementById('custom-max').focus();
    });
  });

  // Save on "change" (Enter, blur, spinner click), not on every keystroke, so
  // typing "40" does not rescan the page for "4" first.
  document.getElementById('custom-max').addEventListener('change', async e => {
    const n = readCustomMax(e.target);
    if (n === null) {
      e.target.value = currentSettings.customMaxHighlights;
      return;
    }
    e.target.value = n;
    if (n === currentSettings.customMaxHighlights) return;
    currentSettings.customMaxHighlights = n;
    await chrome.storage.sync.set({ customMaxHighlights: n });
    notifyTab();
  });

  document.getElementById('site-toggle').addEventListener('change', async e => {
    const hostname = await getHostname();
    if (!hostname) return;
    if (e.target.checked) {
      currentSettings.disabledSites =
        currentSettings.disabledSites.filter(h => h !== hostname);
    } else {
      if (!currentSettings.disabledSites.includes(hostname)) {
        currentSettings.disabledSites.push(hostname);
      }
    }
    await chrome.storage.sync.set({ disabledSites: currentSettings.disabledSites });
    notifyTab();
  });
}

async function init() {
  await loadSettings();
  applyUI();
  await loadSiteToggle();
  bindEvents();
}

init();
