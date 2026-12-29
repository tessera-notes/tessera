// What the comparison tool captures: screens, how to reach each one, and the
// matching elements to measure in Obsidian and in Tessera. Each pair is
// [label, Obsidian selector, Tessera selector, options]; options.hover or
// options.focus measure the element while hovered or focused. A selector of
// null means that app has no such element (reported as missing).

const openWelcome = async (page) => {
  await page.click(".nav-file-title:has-text('Welcome')");
  await page.waitForSelector(".workspace-leaf.mod-active .cm-content");
  await page.waitForTimeout(500);
};

/** Close the right sidebar in both apps, so the main area has the same width. */
const closeRight = async (page, app) => {
  if (app === "obsidian") await page.evaluate(() => window.app.workspace.rightSplit.collapse());
  else await page.evaluate(() => document.querySelector(".workspace.is-right-sidedock-open [aria-label='Toggle right sidebar']")?.click());
  await page.waitForTimeout(300);
};

const key = (k) => async (page) => {
  await page.keyboard.press(k);
  await page.waitForTimeout(500);
};

export const SCREENS = [
  {
    name: "start",
    noVault: true,
    pairs: [
      ["logo", ".splash-brand-logo", ".splash-brand-logo, .start-page-logo"],
      ["title", ".splash-brand-logo-text", ".splash-brand-logo-text, .start-page h1"],
      ["version", ".splash-brand-version", ".splash-brand-version, .start-page-version"],
      ["quick start", "button.mod-cta:has-text('Quick start')", "button.mod-cta:has-text('Quick start')"],
      ["card", ".open-vault-options .setting-items", ".open-vault-options .setting-items, .start-page-card"],
      ["card row", ".open-vault-options .setting-item", ".open-vault-options .setting-item, .start-page-row"],
    ],
  },
  {
    name: "editor",
    setup: async (page, app) => {
      await openWelcome(page);
      await closeRight(page, app);
    },
    pairs: [
      ["window buttons box", ".titlebar-button-container.mod-right", ".titlebar-button-container.mod-right"],
      ["window close button", ".titlebar-button.mod-close", ".titlebar-button.mod-close"],
      ["window minimize button", ".titlebar-button.mod-minimize", ".titlebar-button.mod-minimize", { hover: true }],
      ["right sidebar toggle", ".sidebar-toggle-button.mod-right", ".sidebar-toggle-button.mod-right"],
      ["left sidebar toggle", ".sidebar-toggle-button.mod-left", ".sidebar-toggle-button.mod-left"],
      ["sidebar tab row", ".mod-left-split .workspace-tab-header-container, .mod-primary-split .workspace-tab-header-container", ".mod-left-split .workspace-tab-header-container"],
      ["sidebar tab", ".mod-primary-split .workspace-tab-header.is-active", ".mod-left-split .workspace-tab-header.is-active"],
      ["ribbon", ".workspace-ribbon.mod-primary, .workspace-ribbon.mod-left", ".workspace-ribbon.mod-left, .workspace-ribbon.mod-primary"],
      ["ribbon action", ".side-dock-ribbon-action", ".side-dock-ribbon-action", { hover: true }],
      ["left sidebar", ".mod-left-split, .mod-primary-split", ".mod-left-split, .mod-primary-split"],
      ["root tab row", ".mod-root .workspace-tab-header-container", ".mod-root .workspace-tab-header-container"],
      ["root tab", ".mod-root .workspace-tab-header.is-active", ".mod-root .workspace-tab-header.is-active"],
      ["root tab inner", ".mod-root .workspace-tab-header.is-active .workspace-tab-header-inner", ".mod-root .workspace-tab-header.is-active .workspace-tab-header-inner"],
      ["root tab close", ".mod-root .workspace-tab-header.is-active .workspace-tab-header-inner-close-button", ".mod-root .workspace-tab-header.is-active .workspace-tab-header-inner-close-button"],
      ["tab list button", ".mod-root .workspace-tab-header-tab-list", ".mod-root .workspace-tab-header-tab-list"],
      ["root tab title", ".mod-root .workspace-tab-header.is-active .workspace-tab-header-inner-title", ".mod-root .workspace-tab-header.is-active .workspace-tab-header-inner-title"],
      ["new tab button", ".mod-root .workspace-tab-header-new-tab", ".mod-root .workspace-tab-header-new-tab"],
      ["view header", ".mod-root .workspace-leaf.mod-active .view-header", ".mod-root .workspace-leaf.mod-active .view-header"],
      ["nav back", ".mod-root .workspace-leaf.mod-active .view-header-nav-buttons button", ".mod-root .workspace-leaf.mod-active .view-header-nav-buttons button"],
      ["view mode button", ".mod-root .workspace-leaf.mod-active .view-action.mod-view-mode", ".mod-root .workspace-leaf.mod-active .view-action.mod-view-mode"],
      ["more options", ".mod-root .workspace-leaf.mod-active .view-action[aria-label='More options']", ".mod-root .workspace-leaf.mod-active .view-action[aria-label='More options']", { hover: true }],
      ["view header title", ".mod-root .workspace-leaf.mod-active .view-header-title", ".mod-root .workspace-leaf.mod-active .view-header-title"],
      ["view actions", ".mod-root .workspace-leaf.mod-active .view-actions", ".mod-root .workspace-leaf.mod-active .view-actions"],
      ["inline title", ".mod-root .workspace-leaf.mod-active .inline-title", ".mod-root .workspace-leaf.mod-active .inline-title"],
      ["editor line", ".mod-root .workspace-leaf.mod-active .cm-line", ".mod-root .workspace-leaf.mod-active .cm-line"],
      ["h1 line", ".mod-root .workspace-leaf.mod-active .HyperMD-header-1", ".mod-root .workspace-leaf.mod-active .HyperMD-header-1"],
      ["callout", ".mod-root .workspace-leaf.mod-active .callout", ".mod-root .workspace-leaf.mod-active .callout"],
      ["callout title", ".mod-root .workspace-leaf.mod-active .callout-title", ".mod-root .workspace-leaf.mod-active .callout-title"],
      ["callout content", ".mod-root .workspace-leaf.mod-active .callout-content", ".mod-root .workspace-leaf.mod-active .callout-content"],
      ["callout title text", ".mod-root .workspace-leaf.mod-active .callout-title-inner", ".mod-root .workspace-leaf.mod-active .callout-title-inner"],
      ["callout icon", ".mod-root .workspace-leaf.mod-active .callout-icon", ".mod-root .workspace-leaf.mod-active .callout-icon"],
      ["task checkbox", ".mod-root .workspace-leaf.mod-active .task-list-item-checkbox", ".mod-root .workspace-leaf.mod-active .task-list-item-checkbox"],
      ["properties", ".mod-root .workspace-leaf.mod-active .metadata-container", ".mod-root .workspace-leaf.mod-active .metadata-container"],
      ["properties heading", ".mod-root .workspace-leaf.mod-active .metadata-properties-heading", ".mod-root .workspace-leaf.mod-active .metadata-properties-heading"],
      ["properties title", ".mod-root .workspace-leaf.mod-active .metadata-properties-title", ".mod-root .workspace-leaf.mod-active .metadata-properties-title"],
      ["property row", ".mod-root .workspace-leaf.mod-active .metadata-property", ".mod-root .workspace-leaf.mod-active .metadata-property"],
      ["property key", ".mod-root .workspace-leaf.mod-active .metadata-property-key", ".mod-root .workspace-leaf.mod-active .metadata-property-key"],
      ["property key input", ".mod-root .workspace-leaf.mod-active .metadata-property-key-input", ".mod-root .workspace-leaf.mod-active .metadata-property-key-input"],
      ["property icon", ".mod-root .workspace-leaf.mod-active .metadata-property-icon", ".mod-root .workspace-leaf.mod-active .metadata-property-icon"],
      ["property value", ".mod-root .workspace-leaf.mod-active .metadata-property-value", ".mod-root .workspace-leaf.mod-active .metadata-property-value"],
      ["property pill content", ".mod-root .workspace-leaf.mod-active .multi-select-pill-content", ".mod-root .workspace-leaf.mod-active .multi-select-pill-content"],
      ["property pill remove", ".mod-root .workspace-leaf.mod-active .multi-select-pill-remove-button", ".mod-root .workspace-leaf.mod-active .multi-select-pill-remove-button"],
      ["add property", ".mod-root .workspace-leaf.mod-active .metadata-add-button", ".mod-root .workspace-leaf.mod-active .metadata-add-button"],
      ["property tag pill", ".mod-root .workspace-leaf.mod-active .multi-select-pill", ".mod-root .workspace-leaf.mod-active .multi-select-pill"],
      ["file row", ".nav-file-title.is-active", ".nav-file-title.is-active"],
      ["folder row", ".nav-folder-title", ".nav-folder-title", { hover: true }],
      ["status bar", ".status-bar", ".status-bar"],
      ["status item", ".status-bar-item.plugin-word-count", ".status-bar-item.plugin-word-count"],
      ["status segment", ".status-bar-item.plugin-word-count .status-bar-item-segment", ".status-bar-item.plugin-word-count .status-bar-item-segment"],
      ["status sync item", ".status-bar-item.plugin-sync", ".status-bar-item.plugin-sync"],
      ["status mode item", ".status-bar-item.plugin-editor-status", ".status-bar-item.plugin-editor-status"],
      ["vault switcher", ".workspace-sidedock-vault-profile", ".workspace-sidedock-vault-profile"],
      ["vault switcher button", ".workspace-drawer-vault-switcher", ".workspace-drawer-vault-switcher"],
      ["vault name", ".workspace-drawer-vault-name", ".workspace-drawer-vault-name"],
      ["vault actions", ".workspace-drawer-vault-actions", ".workspace-drawer-vault-actions"],
      ["file explorer buttons", ".nav-buttons-container", ".nav-buttons-container"],
      ["file explorer button", ".nav-buttons-container .clickable-icon", ".nav-buttons-container .clickable-icon", { hover: true }],
      ["file tag", ".nav-file-tag", ".nav-file-tag"],
    ],
  },
  {
    name: "reading",
    setup: async (page, app) => {
      await openWelcome(page);
      await closeRight(page, app);
      await key("Control+e")(page);
    },
    pairs: [
      ["reading view", ".mod-root .workspace-leaf.mod-active .markdown-reading-view .markdown-preview-view", ".mod-root .workspace-leaf.mod-active .markdown-preview-view"],
      ["reading h1", ".markdown-preview-view h1", ".markdown-preview-view h1"],
      ["reading h2", ".markdown-preview-view h2", ".markdown-preview-view h2"],
      ["reading p", ".markdown-preview-view p", ".markdown-preview-view p"],
      ["reading table cell", ".markdown-preview-view td", ".markdown-preview-view td"],
      ["reading callout", ".markdown-preview-view .callout", ".markdown-preview-view .callout"],
    ],
  },
  {
    name: "search",
    setup: async (page, app) => {
      await openWelcome(page);
      await closeRight(page, app);
      await page.click(".mod-left-split .workspace-tab-header[aria-label='Search'], .mod-primary-split .workspace-tab-header[aria-label='Search']");
      await page.waitForTimeout(300);
      await page.keyboard.type("vault");
      await page.waitForTimeout(1200);
    },
    pairs: [
      ["search input container", "[data-type=search] .search-input-container", "[data-type=search] .search-input-container"],
      ["search input", "[data-type=search] .search-input-container input", "[data-type=search] .search-input-container input"],
      ["match case", "[data-type=search] .input-right-decorator", "[data-type=search] .input-right-decorator"],
      ["search menu", "[data-type=search] .nav-action-button", "[data-type=search] .nav-action-button"],
      ["result info", ".search-result-info, .search-results-info", ".search-result-info, .search-results-info"],
      ["result file title", ".search-result-file-title", ".search-result-file-title"],
      ["result match", ".search-result-file-match", ".search-result-file-match"],
    ],
  },
  {
    name: "right-sidebar",
    setup: async (page, app) => {
      await openWelcome(page);
      if (app === "obsidian") {
        await page.evaluate(() => window.app.workspace.rightSplit.expand());
        await page.click(".mod-right-split .workspace-tab-header[aria-label='Outline']");
      } else {
        await page.click("[aria-label='Toggle right sidebar']");
        await page.click(".mod-right-split .workspace-tab-header[aria-label='Outline']");
      }
      await page.waitForTimeout(500);
    },
    pairs: [
      ["right split", ".mod-right-split", ".mod-right-split"],
      ["right tab row", ".mod-right-split .workspace-tab-header-container", ".mod-right-split .workspace-tab-header-container"],
      ["right tab", ".mod-right-split .workspace-tab-header.is-active", ".mod-right-split .workspace-tab-header.is-active"],
      ["outline item", ".mod-right-split .tree-item-self", ".mod-right-split .tree-item-self"],
    ],
  },
  {
    name: "palette",
    setup: async (page, app) => {
      await openWelcome(page);
      await closeRight(page, app);
      await key("Control+p")(page);
    },
    pairs: [
      ["prompt", ".prompt", ".prompt"],
      ["prompt input", ".prompt-input", ".prompt-input"],
      ["first row", ".prompt .suggestion-item", ".prompt .suggestion-item"],
      ["hotkey chip", ".prompt .suggestion-hotkey", ".prompt .suggestion-hotkey"],
      ["dim", ".modal-bg", ".modal-bg"],
    ],
  },
  {
    name: "switcher",
    setup: async (page, app) => {
      await openWelcome(page);
      await closeRight(page, app);
      await key("Control+o")(page);
      await page.keyboard.type("Ro");
      await page.waitForTimeout(400);
    },
    pairs: [
      ["prompt", ".prompt", ".prompt"],
      ["prompt input", ".prompt-input", ".prompt-input"],
      ["first row", ".prompt .suggestion-item", ".prompt .suggestion-item"],
      ["instructions", ".prompt-instructions", ".prompt-instructions"],
    ],
  },
  {
    name: "settings",
    // Obsidian 1.16 may open settings in a window of their own: setup then
    // returns that window, which is measured instead.
    setup: async (page, app, electronApp) => {
      await openWelcome(page);
      await closeRight(page, app);
      if (app === "obsidian") {
        const [win] = await Promise.all([
          electronApp.waitForEvent("window", { timeout: 4000 }).catch(() => null),
          page.evaluate(() => window.app.setting.open()),
        ]);
        if (win) {
          await win.waitForTimeout(800);
          await win.click(".vertical-tab-nav-item:has-text('Editor')").catch(() => {});
          await win.waitForTimeout(400);
          return win;
        }
      } else await key("Control+,")(page);
      await page.click(".vertical-tab-nav-item:has-text('Editor')").catch(() => {});
      await page.waitForTimeout(400);
    },
    pairs: [
      ["modal", ".modal.mod-settings", ".modal.mod-settings, .modal.settings-modal, .modal"],
      ["nav", ".vertical-tab-header", ".vertical-tab-header"],
      ["nav item", ".vertical-tab-nav-item.is-active", ".vertical-tab-nav-item.is-active"],
      ["setting row", ".vertical-tab-content .setting-item", ".vertical-tab-content .setting-item"],
      ["setting name", ".setting-item-name", ".setting-item-name"],
      ["toggle", ".checkbox-container", ".checkbox-container"],
    ],
  },
  {
    name: "file-menu",
    setup: async (page, app) => {
      await openWelcome(page);
      await closeRight(page, app);
      await page.click(".nav-file-title:has-text('Welcome')", { button: "right" });
      await page.waitForTimeout(400);
    },
    pairs: [
      ["menu", ".menu", ".menu"],
      ["menu item", ".menu-item", ".menu-item", { hover: true }],
      ["menu item icon", ".menu-item-icon", ".menu-item-icon"],
      ["menu item title", ".menu-item-title", ".menu-item-title"],
      ["separator", ".menu-separator", ".menu-separator"],
    ],
  },
  {
    name: "tab-menu",
    setup: async (page, app) => {
      await openWelcome(page);
      await closeRight(page, app);
      await page.click(".mod-root .workspace-tab-header.is-active", { button: "right" });
      await page.waitForTimeout(400);
    },
    pairs: [
      ["menu", ".menu", ".menu"],
      ["menu item", ".menu-item", ".menu-item"],
    ],
  },
  {
    name: "delete-modal",
    setup: async (page, app) => {
      await openWelcome(page);
      await closeRight(page, app);
      await page.click(".nav-file-title:has-text('Welcome')", { button: "right" });
      await page.click(".menu-item:has-text('Delete')");
      await page.waitForTimeout(500);
    },
    pairs: [
      ["modal", ".modal", ".modal"],
      ["modal title", ".modal-title", ".modal-title"],
      ["modal content", ".modal-content", ".modal-content"],
      ["button row", ".modal-button-container", ".modal-button-container"],
      ["warning button", ".modal-button-container button.mod-warning", ".modal-button-container button.mod-warning"],
      ["cancel button", ".modal-button-container button:not(.mod-warning):not(.mod-cta)", ".modal-button-container button:not(.mod-warning):not(.mod-cta)", { hover: true }],
      ["close x", ".modal-close-button", ".modal-close-button"],
    ],
  },
  {
    name: "rename-modal",
    setup: async (page, app) => {
      await openWelcome(page);
      await closeRight(page, app);
      await page.click(".nav-folder-title:has-text('Projects')", { button: "right" });
      await page.click(".menu-item:has-text('Rename')");
      await page.waitForTimeout(400);
    },
    pairs: [
      ["rename input", ".nav-folder-title [contenteditable], .is-being-renamed", ".tree-item-self:has(.nav-rename-input)"],
    ],
  },
];

// ----- phone screens (COMPARE_DEVICE=phone) -----

/** Open a note on a phone: Obsidian through its API, Tessera through the quick switcher. */
const phoneOpen = (name) => async (page, app) => {
  if (app === "obsidian") await page.evaluate((n) => window.app.workspace.openLinkText(n, ""), name);
  else {
    await page.click(".mobile-navbar [aria-label='Open quick switcher']").catch(() => page.keyboard.press("Control+o"));
    await page.waitForSelector(".prompt-input");
    await page.keyboard.type(name);
    await page.waitForTimeout(300);
    await page.keyboard.press("Enter");
  }
  await page.waitForTimeout(1200);
};

const phoneDrawer = (side) => async (page, app) => {
  await phoneOpen("Welcome")(page, app);
  if (app === "obsidian") await page.evaluate((s) => (s === "left" ? window.app.workspace.leftSplit : window.app.workspace.rightSplit).expand(), side);
  else if (side === "left") await page.click(".mod-root .workspace-leaf.mod-active .view-header .sidebar-toggle-button.mod-left");
  else await page.evaluate(() => document.querySelector(".mobile-navbar [aria-label='Menu']")?.click()).then(() => page.click(".menu-item:has-text('Links and outline')"));
  await page.waitForTimeout(800);
};

const NAV = [
  ["navbar", ".mobile-navbar", ".mobile-navbar"],
  ["navbar action", ".mobile-navbar-action", ".mobile-navbar-action"],
  ["navbar button", ".mobile-navbar-action-back .clickable-icon", ".mobile-navbar-action-back .clickable-icon"],
  ["tabs number", ".mobile-navbar-tabs-number", ".mobile-navbar-tabs-number"],
  ["header sidebar button", ".mod-root .workspace-leaf.mod-active .view-header .sidebar-toggle-button.mod-left", ".mod-root .workspace-leaf.mod-active .view-header .sidebar-toggle-button.mod-left"],
  ["header actions", ".mod-root .workspace-leaf.mod-active .view-header .view-actions", ".mod-root .workspace-leaf.mod-active .view-header .view-actions"],
];

export const PHONE_SCREENS = [
  // The start screen has no phone mode in Obsidian desktop: it is compared on the emulator only.
  {
    name: "editor",
    setup: phoneOpen("Welcome"),
    pairs: [
      ...NAV,
      ["header", ".mod-root .workspace-leaf.mod-active .view-header", ".mod-root .workspace-leaf.mod-active .view-header"],
      ["inline title", ".mod-root .workspace-leaf.mod-active .inline-title", ".mod-root .workspace-leaf.mod-active .inline-title"],
      ["properties", ".mod-root .workspace-leaf.mod-active .metadata-container", ".mod-root .workspace-leaf.mod-active .metadata-container"],
      ["h1 line", ".mod-root .workspace-leaf.mod-active .HyperMD-header-1", ".mod-root .workspace-leaf.mod-active .HyperMD-header-1"],
      ["callout", ".mod-root .workspace-leaf.mod-active .callout", ".mod-root .workspace-leaf.mod-active .callout"],
    ],
  },
  {
    name: "tab-switcher",
    setup: async (page, app) => {
      await phoneOpen("Welcome")(page, app);
      await page.click(".mobile-navbar-action-tabs .clickable-icon");
      await page.waitForTimeout(800);
    },
    pairs: [],
  },
  {
    name: "new-tab",
    setup: async (page, app) => {
      await phoneOpen("Welcome")(page, app);
      if (app === "obsidian") await page.evaluate(() => void window.app.workspace.getLeaf("tab"));
      else await page.click(".mobile-navbar [aria-label='New tab']");
      await page.waitForTimeout(800);
    },
    pairs: [["empty action", ".empty-state-action", ".empty-state-action"]],
  },
  {
    name: "left-drawer",
    setup: phoneDrawer("left"),
    pairs: [
      ["drawer", ".workspace-drawer.mod-left", ".workspace-drawer.mod-left"],
      ["file row", ".workspace-drawer.mod-left .nav-file-title", ".workspace-drawer.mod-left .nav-file-title"],
      ["folder row", ".workspace-drawer.mod-left .nav-folder-title", ".workspace-drawer.mod-left .nav-folder-title"],
      ["tab select", ".workspace-drawer.mod-left .workspace-drawer-tab-select .workspace-tab-header-inner", ".workspace-drawer.mod-left .workspace-drawer-tab-select .workspace-tab-header-inner"],
      ["tab menu", ".workspace-drawer.mod-left .workspace-drawer-tab-menu", ".workspace-drawer.mod-left .workspace-drawer-tab-menu"],
      ["footer", ".workspace-drawer.mod-left .workspace-drawer-header", ".workspace-drawer.mod-left .workspace-drawer-header"],
      ["vault name", ".workspace-drawer.mod-left .workspace-drawer-header-name-text", ".workspace-drawer.mod-left .workspace-drawer-header-name-text"],
      ["vault info", ".workspace-drawer.mod-left .workspace-drawer-header-info", ".workspace-drawer.mod-left .workspace-drawer-header-info"],
      ["settings button", ".workspace-drawer.mod-left .workspace-drawer-header-icon.mod-settings", ".workspace-drawer.mod-left .workspace-drawer-header-icon[aria-label='Settings']"],
    ],
  },
  {
    name: "right-drawer",
    setup: phoneDrawer("right"),
    pairs: [["drawer", ".workspace-drawer.mod-right", ".workspace-drawer.mod-right, .mod-right-split"]],
  },
  {
    name: "palette",
    setup: async (page, app) => {
      await phoneOpen("Welcome")(page, app);
      await key("Control+p")(page);
    },
    pairs: [
      ["prompt", ".prompt", ".prompt"],
      ["prompt input", ".prompt-input", ".prompt-input"],
      ["first row", ".prompt .suggestion-item", ".prompt .suggestion-item"],
    ],
  },
  {
    name: "menu",
    setup: async (page, app) => {
      await phoneDrawer("left")(page, app);
      await page.click(".workspace-drawer.mod-left .nav-file-title:has-text('Welcome')", { button: "right" });
      await page.waitForTimeout(800);
    },
    pairs: [
      ["menu", ".menu", ".menu"],
      ["menu item", ".menu-item", ".menu-item"],
    ],
  },
  {
    name: "settings",
    setup: async (page, app) => {
      await phoneOpen("Welcome")(page, app);
      if (app === "obsidian") await page.evaluate(() => window.app.setting.open());
      else await key("Control+,")(page);
      await page.waitForTimeout(600);
    },
    pairs: [
      ["modal", ".modal.mod-settings", ".modal.mod-settings"],
      ["nav item", ".vertical-tab-nav-item", ".vertical-tab-nav-item"],
    ],
  },
];
