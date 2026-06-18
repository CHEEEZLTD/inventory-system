(function () {
  "use strict";

  var STORAGE_KEY = "cheeez_inventory_live_v1";
  var GITHUB_CONFIG_KEY = "cheeez_inventory_github_config_v1";
  var CLOUD_SYNC_META_KEY = "cheeez_inventory_cloud_sync_meta_v1";
  var PENDING_MOVEMENTS_KEY = "cheeez_inventory_pending_movements_v1";
  var CLOUD_SYNC_INTERVAL_MS = 5 * 60 * 1000;
  var GITHUB_CONFLICT_RETRY_MS = 10 * 1000;
  var NOTE_REQUIRED_REASONS = [
    "damaged_lost",
    "gift_free_issue",
    "stock_correction",
    "admin_adjustment",
    "influencer_seeding"
  ];
  var SALE_REASONS = ["merch_sale", "online_sale"];
  var TRANSACTION_REASONS = ["merch_sale", "online_sale"];
  var STORE_COLORS = ["#e31c19", "#1f8a57", "#2468b2", "#6f5ab7", "#087f83", "#d98b00"];
  var PRODUCT_COLORS = ["#2468b2", "#e31c19", "#1f8a57", "#6f5ab7", "#087f83", "#d98b00"];

  var state = ensureStateShape(loadState());
  var githubConfig = loadGithubConfig();
  var githubShaCache = {};
  var cloudSyncMeta = loadCloudSyncMeta();
  var pendingGithubMovements = loadPendingGithubMovements();
  var githubWriteQueue = Promise.resolve();
  var cloudSyncTimer = null;
  var conflictCountdownTimer = null;
  var session = null;
  var currentTab = "overview";
  var currentItemType = "merch";
  var salesScale = "monthly";
  var salesMetric = "amount";
  var salesStart = "";
  var salesEnd = "";
  var logSearch = "";
  var logDate = "";

  function seedState() {
    return {
      stores: [
        { id: "office-stock", code: "OFFICE", name: "Office Stock", active: true, type: "office" },
        { id: "tcr", code: "TCR", name: "Tottenham Court Road Studio", active: true },
        { id: "cam", code: "CAM", name: "Camden Studio", active: true }
      ],
      users: [
        { id: "office", role: "admin", name: "Office Admin", username: "admin", password: "admin123", storeId: null },
        { id: "tcr-user", role: "store", name: "TCR Store", username: "tcr", password: "tcr123", storeId: "tcr" },
        { id: "cam-user", role: "store", name: "CAM Store", username: "cam", password: "cam123", storeId: "cam" }
      ],
      items: [
        { id: "paper-opened", name: "Opened paper rolls and ribbons", type: "supplies", price: 0, active: true },
        { id: "paper-box", name: "Paper rolls and ribbon box", type: "supplies", price: 0, active: true },
        { id: "big-sleeves", name: "Big sleeves", type: "supplies", price: 0, active: true },
        { id: "small-sleeves", name: "Small sleeves", type: "supplies", price: 0, active: true },
        { id: "sweets", name: "Sweets", type: "supplies", price: 0, active: true },
        { id: "packaging-bag", name: "Packaging Bag", type: "supplies", price: 0, active: true },
        { id: "logo-tape", name: "Logo tape", type: "supplies", price: 0, active: true },
        { id: "chdr-1", name: "CHDR-1 Digital Camera", type: "merch", price: 45, active: true },
        { id: "mzr-1", name: "MZR-1 Camera", type: "merch", price: 25, active: true },
        { id: "londoners-sticker", name: "Londoners Sticker", type: "merch", price: 3, active: true },
        { id: "gemstone-sticker", name: "Gemstone Sticker", type: "merch", price: 3, active: true }
      ],
      movements: [],
      thresholds: {}
    };
  }

  function ensureStateShape(nextState) {
    if (!nextState.thresholds) nextState.thresholds = {};
    if (!nextState.stores.some(function (store) { return store.id === "office-stock"; })) {
      nextState.stores.unshift({ id: "office-stock", code: "OFFICE", name: "Office Stock", active: true, type: "office" });
    }
    nextState.stores.forEach(function (store) {
      if (!nextState.thresholds[store.id]) nextState.thresholds[store.id] = {};
      nextState.items.forEach(function (item) {
        if (nextState.thresholds[store.id][item.id] === undefined) {
          nextState.thresholds[store.id][item.id] = defaultThreshold(item);
        }
      });
    });
    return nextState;
  }

  function initialMovement(storeId, itemId, quantity, reason, note, userId, date) {
    return {
      id: uid("mov"),
      date: date,
      storeId: storeId,
      itemId: itemId,
      quantity: quantity,
      reason: reason,
      note: note,
      transactionId: "",
      userId: userId,
      beforeQty: 0,
      afterQty: quantity
    };
  }

  function loadState() {
    var raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return seedState();
    try {
      return JSON.parse(raw);
    } catch (error) {
      return seedState();
    }
  }

  function saveState() {
    ensureStateShape(state);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  function loadGithubConfig() {
    var raw = localStorage.getItem(GITHUB_CONFIG_KEY);
    if (!raw) return { owner: "", repo: "", branch: "main", token: "" };
    try {
      return Object.assign({ owner: "", repo: "", branch: "main", token: "" }, JSON.parse(raw));
    } catch (error) {
      return { owner: "", repo: "", branch: "main", token: "" };
    }
  }

  function saveGithubConfig(config) {
    githubConfig = Object.assign({ owner: "", repo: "", branch: "main", token: "" }, config);
    localStorage.setItem(GITHUB_CONFIG_KEY, JSON.stringify(githubConfig));
  }

  function loadCloudSyncMeta() {
    var raw = localStorage.getItem(CLOUD_SYNC_META_KEY);
    if (!raw) return { lastPulledAt: "", lastPushedAt: "", lastError: "", retryAfter: "" };
    try {
      return Object.assign({ lastPulledAt: "", lastPushedAt: "", lastError: "", retryAfter: "" }, JSON.parse(raw));
    } catch (error) {
      return { lastPulledAt: "", lastPushedAt: "", lastError: "", retryAfter: "" };
    }
  }

  function saveCloudSyncMeta() {
    localStorage.setItem(CLOUD_SYNC_META_KEY, JSON.stringify(cloudSyncMeta));
  }

  function githubConfigured() {
    return Boolean(githubConfig.owner && githubConfig.repo && githubConfig.branch && githubConfig.token);
  }

  function loadPendingGithubMovements() {
    var raw = localStorage.getItem(PENDING_MOVEMENTS_KEY);
    if (!raw) return [];
    try {
      var parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      return [];
    }
  }

  function savePendingGithubMovements() {
    localStorage.setItem(PENDING_MOVEMENTS_KEY, JSON.stringify(pendingGithubMovements));
  }

  function currentMovementFile() {
    var now = new Date();
    return "data/movements-" + now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0") + ".json";
  }

  function githubApiUrl(path) {
    return "https://api.github.com/repos/" + encodeURIComponent(githubConfig.owner) + "/" + encodeURIComponent(githubConfig.repo) + "/contents/" + path + "?ref=" + encodeURIComponent(githubConfig.branch || "main");
  }

  function githubContentUrl(path) {
    return "https://api.github.com/repos/" + encodeURIComponent(githubConfig.owner) + "/" + encodeURIComponent(githubConfig.repo) + "/contents/" + path;
  }

  function githubHeaders() {
    return {
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + githubConfig.token,
      "X-GitHub-Api-Version": "2022-11-28"
    };
  }

  function decodeBase64Json(content) {
    var json = decodeURIComponent(escape(atob(content.replace(/\n/g, ""))));
    return JSON.parse(json);
  }

  function encodeBase64Json(data) {
    var json = JSON.stringify(data, null, 2) + "\n";
    return btoa(unescape(encodeURIComponent(json)));
  }

  async function githubReadJson(path) {
    var response = await fetch(githubApiUrl(path), { headers: githubHeaders() });
    if (!response.ok) {
      throw new Error("GitHub read failed for " + path + " (" + response.status + ")");
    }
    var payload = await response.json();
    githubShaCache[path] = payload.sha;
    return decodeBase64Json(payload.content || "");
  }

  async function githubWriteJson(path, data, message) {
    var body = {
      message: message,
      content: encodeBase64Json(data),
      branch: githubConfig.branch || "main"
    };
    if (githubShaCache[path]) body.sha = githubShaCache[path];
    var response = await fetch(githubContentUrl(path), {
      method: "PUT",
      headers: Object.assign({ "Content-Type": "application/json" }, githubHeaders()),
      body: JSON.stringify(body)
    });
    if (!response.ok) {
      throw new Error("GitHub write failed for " + path + " (" + response.status + ")");
    }
    var payload = await response.json();
    if (payload.content && payload.content.sha) githubShaCache[path] = payload.content.sha;
    return payload;
  }

  function defaultThreshold(item) {
    return item && item.type === "supplies" ? 5 : 3;
  }

  function uid(prefix) {
    return prefix + "-" + Math.random().toString(16).slice(2) + "-" + Date.now().toString(16);
  }

  function qs(selector) {
    return document.querySelector(selector);
  }

  function money(value) {
    return "GBP " + Number(value || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function formatDate(value) {
    return new Date(value).toLocaleString("en-GB", {
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit"
    });
  }

  function formatSyncTime(value) {
    if (!value) return "Not synced yet";
    return new Date(value).toLocaleString("en-GB", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit"
    });
  }

  function reasonLabel(reason) {
    var labels = {
      opening_stock: "Opening stock",
      merch_sale: "Merch sale",
      store_restock: "Store restock received",
      gift_free_issue: "Gift/free issue",
      damaged_lost: "Damaged/lost stock",
      supplies_used: "Supplies used",
      stock_correction: "Stock correction",
      admin_adjustment: "Admin adjustment",
      online_sale: "Online sale",
      influencer_seeding: "Influencer seeding",
      transfer_out: "Stock transfer out",
      transfer_in: "Stock transfer in",
      new_stock: "New stock added",
      removed_stock: "Stock removed/discontinued",
      restock_allocation: "Store restock allocation"
    };
    return labels[reason] || reason;
  }

  function activeStores() {
    return state.stores.filter(function (store) { return store.active; });
  }

  function branchStores() {
    return activeStores().filter(function (store) { return store.id !== "office-stock"; });
  }

  function activeItems() {
    return state.items.filter(function (item) { return item.active; });
  }

  function activeItemsByType(type) {
    return activeItems().filter(function (item) { return item.type === type; });
  }

  function findStore(id) {
    return state.stores.find(function (store) { return store.id === id; });
  }

  function findItem(id) {
    return state.items.find(function (item) { return item.id === id; });
  }

  function findUser(id) {
    return state.users.find(function (user) { return user.id === id; });
  }

  function stockFor(storeId, itemId) {
    return state.movements
      .filter(function (movement) { return movement.storeId === storeId && movement.itemId === itemId; })
      .reduce(function (sum, movement) { return sum + Number(movement.quantity); }, 0);
  }

  function thresholdFor(storeId, itemId) {
    ensureStateShape(state);
    return Number(state.thresholds[storeId] && state.thresholds[storeId][itemId] !== undefined ? state.thresholds[storeId][itemId] : defaultThreshold(findItem(itemId)));
  }

  function itemIcon(item) {
    var name = item.name.toLowerCase();
    if (name.indexOf("camera") >= 0) return "📷";
    if (name.indexOf("sticker") >= 0) return "🏷️";
    if (name.indexOf("ribbon") >= 0) return "🎀";
    if (name.indexOf("paper") >= 0 || name.indexOf("roll") >= 0) return "🧾";
    if (name.indexOf("sleeve") >= 0) return "🗂️";
    if (name.indexOf("bag") >= 0 || name.indexOf("packaging") >= 0) return "🛍️";
    if (name.indexOf("tape") >= 0) return "🔴";
    if (name.indexOf("sweet") >= 0) return "🍬";
    if (name.indexOf("box") >= 0) return "📦";
    return item.type === "merch" ? "🧀" : "📦";
  }

  function addMovement(input, options) {
    var beforeQty = stockFor(input.storeId, input.itemId);
    var afterQty = beforeQty + Number(input.quantity);
    var movement = {
      id: uid("mov"),
      date: new Date().toISOString(),
      storeId: input.storeId,
      itemId: input.itemId,
      quantity: Number(input.quantity),
      reason: input.reason,
      note: input.note || "",
      transactionId: input.transactionId || "",
      userId: session ? session.id : "office",
      beforeQty: beforeQty,
      afterQty: afterQty
    };
    state.movements.unshift(movement);
    saveState();
    if (!options || !options.skipGithubSync) queueMovementWrite([movement]);
    return movement;
  }

  function addPendingMovements(movements) {
    movements.forEach(function (movement) {
      var existingIndex = pendingGithubMovements.findIndex(function (row) { return row.id === movement.id; });
      if (existingIndex >= 0) {
        pendingGithubMovements[existingIndex] = movement;
      } else {
        pendingGithubMovements.push(movement);
      }
    });
    savePendingGithubMovements();
  }

  function removePendingMovements(ids) {
    pendingGithubMovements = pendingGithubMovements.filter(function (movement) {
      return ids.indexOf(movement.id) < 0;
    });
    savePendingGithubMovements();
  }

  function mergeMovements(remoteMovements, localMovements) {
    var merged = Array.isArray(remoteMovements) ? remoteMovements.slice() : [];
    localMovements.forEach(function (movement) {
      var existingIndex = merged.findIndex(function (row) { return row.id === movement.id; });
      if (existingIndex >= 0) {
        merged[existingIndex] = Object.assign({}, merged[existingIndex], movement);
      } else {
        merged.unshift(movement);
      }
    });
    merged.sort(function (a, b) { return new Date(b.date) - new Date(a.date); });
    return merged;
  }

  function validateMovement(input, options) {
    var item = findItem(input.itemId);
    if (!input.storeId || !findStore(input.storeId)) return "Choose a store.";
    if (!item) return "Choose an item.";
    if (!input.reason) return "Choose a reason.";
    if (!Number.isFinite(Number(input.quantity)) || Number(input.quantity) === 0) return "Enter a quantity above zero.";
    if (NOTE_REQUIRED_REASONS.indexOf(input.reason) >= 0 && !input.note.trim()) {
      return "A note is required for " + reasonLabel(input.reason) + ".";
    }
    if (options && options.preventNegative) {
      var afterQty = stockFor(input.storeId, input.itemId) + Number(input.quantity);
      if (afterQty < 0) return "This would take stock below zero. Ask office admin to investigate or adjust.";
    }
    if (SALE_REASONS.indexOf(input.reason) >= 0 && item.type !== "merch") return "Sales reports only use merch items.";
    return "";
  }

  function shell(content, userLabel) {
    return [
      '<div class="app-frame">',
      '<header class="topbar">',
      '<div class="brand"><span class="logo-plate"><img src="assets/cheeez-logo-red.png" alt="CHEEEZ"></span><span>Stock and Merch Inventory System</span></div>',
      '<div class="topbar-actions">',
      userLabel ? '<span class="user-pill">' + escapeHtml(userLabel) + '</span>' : '',
      session ? '<button class="button small" data-action="logout">Log out</button>' : '',
      '</div>',
      '</header>',
      content,
      syncFooter(),
      '</div>'
    ].join("");
  }

  function syncFooter() {
    if (!session) return "";
    var sourceLabel = session.role === "admin" ? "GitHub" : "Cloud";
    var pending = pendingGithubMovements.length ? '<span>' + pendingGithubMovements.length + ' pending save' + (pendingGithubMovements.length === 1 ? '' : 's') + '</span>' : "";
    var status = githubConfigured() ? sourceLabel + " sync active" : sourceLabel + " not connected";
    var retrySeconds = retrySecondsRemaining();
    var retryNotice = retrySeconds ? '<span class="sync-wait">GitHub is busy. Retrying in ' + retrySeconds + 's.</span>' : "";
    var error = cloudSyncMeta.lastError && !retrySeconds ? '<span class="sync-error">' + escapeHtml(cloudSyncMeta.lastError) + '</span>' : "";
    var syncButton = retrySeconds ? '<button class="button small ghost" data-action="cloud-sync-now" disabled>Wait ' + retrySeconds + 's</button>' : '<button class="button small ghost" data-action="cloud-sync-now">Sync now</button>';
    return [
      '<footer class="sync-footer">',
      '<span>' + status + '</span>',
      '<span>Last sync: ' + escapeHtml(formatSyncTime(cloudSyncMeta.lastPulledAt)) + '</span>',
      '<span>Last save: ' + escapeHtml(formatSyncTime(cloudSyncMeta.lastPushedAt)) + '</span>',
      pending,
      syncButton,
      retryNotice,
      error,
      '</footer>'
    ].join("");
  }

  function retrySecondsRemaining() {
    if (!cloudSyncMeta.retryAfter) return 0;
    var remaining = Math.ceil((new Date(cloudSyncMeta.retryAfter).getTime() - Date.now()) / 1000);
    return remaining > 0 ? remaining : 0;
  }

  function render() {
    if (!session) return renderLogin();
    if (session.role === "admin") return renderAdmin();
    return renderStore();
  }

  function renderLogin() {
    qs("#app").innerHTML = [
      '<div class="app-frame login-page">',
      '<main class="container login-example">',
      '<section class="login-brand-lockup">',
      '<span class="login-logo-plate"><img src="assets/cheeez-logo-red.png" alt="CHEEEZ"></span>',
      '<h1>Stock and Merch Inventory System</h1>',
      '</section>',
      '<section class="single-login">',
      loginPanel("Login Portal", "any", "", ""),
      '</section>',
      '<div class="login-support"><a class="button ghost" href="mailto:kelwyn@cheeez.co.uk?subject=CHEEEZ%20Inventory%20Portal%20Support%20Request">Raise a request</a></div>',
      '</main>',
      '</div>'
    ].join("");
  }

  function loginPanel(title, role, demoUser, demoPass) {
    return [
      '<form class="panel panel-pad form-grid" data-form="login" data-role="' + role + '">',
      '<div class="section-title"><div><h2>' + title + '</h2><p>Use the assigned password before accessing stock records.</p></div></div>',
      '<div class="form-row"><label>Username</label><input name="username" autocomplete="username" value="' + demoUser + '"></div>',
      '<div class="form-row"><label>Password</label><input name="password" type="password" autocomplete="current-password" value="' + demoPass + '"></div>',
      '<p class="error" data-error></p>',
      '<button class="button primary" type="submit">Log in</button>',
      '</form>'
    ].join("");
  }

  function renderStore() {
    var store = findStore(session.storeId);
    var content = [
      tabs([{ id: "overview", label: "Overview" }, { id: "merch", label: "Merch" }, { id: "supplies", label: "Supplies" }, { id: "history", label: "History Logs" }]),
      '<main class="container">',
      '<section class="page-heading compact-heading"><h1>' + escapeHtml(store.name) + '</h1></section>',
      storePage(store),
      '</main>'
    ].join("");
    qs("#app").innerHTML = shell(content, session.name);
  }

  function storePage(store) {
    if (currentTab === "history") return historyPanel({ storeId: store.id });
    if (currentTab === "overview") return storeOverviewBoard(store);
    return storeStockControl(store);
  }

  function storeOverviewBoard(store) {
    return [
      '<section class="panel panel-pad">',
      '<div class="section-title"><div><h2>Stock Level At A Glance</h2></div></div>',
      stockAtGlanceTable(store.id),
      '</section>',
      '<div class="grid two store-log-grid" style="margin-top: 18px;">',
      '<section class="panel panel-pad"><div class="section-title"><div><h2>Recent Sales Logs</h2></div></div>' + compactMovementList(latestMovements({ storeId: store.id, saleOnly: true, limit: 6 })) + '</section>',
      '<section class="panel panel-pad"><div class="section-title"><div><h2>Previous History</h2></div></div>' + compactMovementList(latestMovements({ storeId: store.id, limit: 6 })) + '</section>',
      '</div>'
    ].join("");
  }

  function stockAtGlanceTable(storeId) {
    return [
      '<div class="table-wrap glance-table-wrap"><table class="glance-table"><thead><tr><th>Item</th><th>Type</th><th>Current</th><th>Low Alert</th><th>Status</th></tr></thead><tbody>',
      activeItems().map(function (item) {
        var qty = stockFor(storeId, item.id);
        var threshold = thresholdFor(storeId, item.id);
        var status = qty <= 0 ? "No stock" : qty <= threshold ? "Low stock" : "In stock";
        return '<tr><td class="item-cell"><span class="item-emoji">' + itemIcon(item) + '</span><span><strong>' + escapeHtml(item.name) + '</strong></span></td><td><span class="tag ' + item.type + '">' + item.type + '</span></td><td><span class="qty ' + qtyClass(qty) + '">' + qty + '</span></td><td>' + threshold + '</td><td>' + status + '</td></tr>';
      }).join(""),
      '</tbody></table></div>'
    ].join("");
  }

  function compactMovementList(rows) {
    if (!rows.length) return '<p class="empty">No logs yet.</p>';
    return '<div class="compact-log-list">' + rows.map(function (movement) {
      var item = findItem(movement.itemId);
      var store = findStore(movement.storeId);
      var meta = reasonLabel(movement.reason) + " · " + escapeHtml(store ? store.code : "-") + " · " + formatDate(movement.date);
      var transaction = movement.transactionId ? '<small>Transaction ID: ' + escapeHtml(movement.transactionId) + '</small>' : '';
      return '<article class="compact-log-row ' + (Number(movement.quantity) < 0 ? "movement-minus" : "movement-plus") + '"><div><strong>' + escapeHtml(item ? item.name : "-") + '</strong><small>' + meta + '</small>' + transaction + '</div><span>' + signed(movement.quantity) + '</span></article>';
    }).join("") + '</div>';
  }

  function storeStockControl(store) {
    var itemType = currentTab === "supplies" ? "supplies" : "merch";
    return [
      stockActionTable({ storeId: store.id, mode: "store", itemType: itemType }),
      '<section class="panel panel-pad" style="margin-top: 18px;">',
      '<div class="section-title"><div><h2>Recent Logs</h2></div></div>',
      logFilters(),
      movementTable(latestMovements({ storeId: store.id, limit: 8 })),
      '</section>'
    ].join("");
  }

  function stockActionTable(config) {
    var store = findStore(config.storeId);
    var items = activeItemsByType(config.itemType);
    return [
      '<section class="panel panel-pad stock-table-panel">',
      '<div class="section-title"><div><h2>' + escapeHtml(store.code + " · " + (config.itemType === "merch" ? "Merch" : "Supplies")) + '</h2></div></div>',
      '<div class="stock-action-table-wrap"><table class="stock-action-table"><thead><tr><th>Item</th><th>Current</th><th>Consuming</th><th>Restock</th></tr></thead><tbody>',
      items.map(function (item) {
        return '<tr><td class="item-cell"><span class="item-emoji">' + itemIcon(item) + '</span><span><strong>' + escapeHtml(item.name) + '</strong><small>' + (item.type === "merch" ? money(item.price) : "Supplies") + '</small></span></td><td><span class="qty ' + qtyClass(stockFor(config.storeId, item.id)) + '">' + stockFor(config.storeId, item.id) + '</span><small class="threshold-note">Low: ' + thresholdFor(config.storeId, item.id) + '</small></td><td>' + actionCell(config, item, "consume") + '</td><td>' + actionCell(config, item, "restock") + '</td></tr>';
      }).join(""),
      '</tbody></table></div>',
      '</section>'
    ].join("");
  }

  function actionCell(config, item, zone) {
    var reasons = reasonOptionsFor(config.mode, zone, item.type);
    var defaultReason = reasons[0][0];
    var noteRequired = NOTE_REQUIRED_REASONS.indexOf(defaultReason) >= 0;
    var needsTransaction = TRANSACTION_REASONS.indexOf(defaultReason) >= 0;
    return [
      '<form class="action-cell-form" data-form="item-movement" data-zone="' + zone + '" data-mode="' + config.mode + '">',
      '<input type="hidden" name="storeId" value="' + config.storeId + '">',
      '<input type="hidden" name="itemId" value="' + item.id + '">',
      '<div class="stepper compact-stepper"><button type="button" data-qty-step="-1">-</button><input name="quantity" type="number" min="1" step="1" value="1"><button type="button" data-qty-step="1">+</button></div>',
      '<select name="reason" data-reason-select>' + reasons.map(function (reason) { return '<option value="' + reason[0] + '">' + reason[1] + '</option>'; }).join("") + '</select>',
      '<input class="transaction-field ' + (needsTransaction ? "" : "hidden") + '" name="transactionId" placeholder="Transaction ID">',
      '<button class="button small ghost add-note-button ' + (noteRequired ? "hidden" : "") + '" type="button" data-action="show-note">+ add note</button>',
      '<textarea class="note-field ' + (noteRequired ? "" : "hidden") + '" name="note" placeholder="' + (noteRequired ? "Note required" : "Optional note") + '"></textarea>',
      '<p class="error" data-error></p><p class="success" data-success></p>',
      '<button class="button action-save ' + (zone === "consume" ? "primary" : "restock-button") + '" type="submit">Save</button>',
      '</form>'
    ].join("");
  }

  function itemTypeSwitch() {
    return [
      '<div class="segmented item-type-switch">',
      '<button class="' + (currentItemType === "merch" ? "active" : "") + '" data-item-type="merch">Merch</button>',
      '<button class="' + (currentItemType === "supplies" ? "active" : "") + '" data-item-type="supplies">Supplies</button>',
      '</div>'
    ].join("");
  }

  function movementZone(config) {
    var items = activeItemsByType(config.itemType);
    return [
      '<section class="panel panel-pad zone-panel ' + config.zone + '-panel">',
      '<div class="section-title"><div><h2>' + config.title + '</h2></div></div>',
      items.length ? '<div class="item-card-grid">' + items.map(function (item) {
        return movementItemCard(config, item);
      }).join("") + '</div>' : '<p class="empty">No active items in this category.</p>',
      '</section>'
    ].join("");
  }

  function movementItemCard(config, item) {
    var qty = stockFor(config.storeId, item.id);
    var threshold = thresholdFor(config.storeId, item.id);
    var reasons = reasonOptionsFor(config.mode, config.zone, item.type);
    return [
      '<form class="item-island form-grid" data-form="item-movement" data-zone="' + config.zone + '" data-mode="' + config.mode + '">',
      '<input type="hidden" name="storeId" value="' + config.storeId + '">',
      '<input type="hidden" name="itemId" value="' + item.id + '">',
      '<div class="island-head">',
      '<span class="item-icon">' + itemIcon(item) + '</span>',
      '<span class="tag ' + item.type + '">' + item.type + '</span>',
      '</div>',
      '<h3>' + escapeHtml(item.name) + '</h3>',
      '<div class="island-stock"><strong>' + qty + '</strong><span>Current stock</span><small>Low alert: ' + threshold + '</small></div>',
      '<div class="stepper"><button type="button" data-qty-step="-1">-</button><input name="quantity" type="number" min="1" step="1" value="1"><button type="button" data-qty-step="1">+</button></div>',
      '<div class="form-row compact"><label>Reason</label><select name="reason">' + reasons.map(function (reason) { return '<option value="' + reason[0] + '">' + reason[1] + '</option>'; }).join("") + '</select></div>',
      '<div class="form-row compact"><label>Note</label><textarea name="note" placeholder="Required for damage, gifts, corrections, admin adjustment, and influencer seeding."></textarea></div>',
      '<p class="error" data-error></p><p class="success" data-success></p>',
      '<button class="button ' + (config.zone === "consume" ? "primary" : "restock-button") + '" type="submit">' + (config.zone === "consume" ? "Save Consuming" : "Save Restock") + '</button>',
      '</form>'
    ].join("");
  }

  function reasonOptionsFor(mode, zone, itemType) {
    if (zone === "restock") {
      return mode === "admin" ? [
        ["new_stock", "New stock added"],
        ["restock_allocation", "Store restock allocation"],
        ["stock_correction", "Stock correction"],
        ["admin_adjustment", "Admin adjustment"]
      ] : [
        ["store_restock", "Store restock received"],
        ["stock_correction", "Stock correction"]
      ];
    }
    var storeReasons = itemType === "merch" ? [
      ["merch_sale", "Merch sale"],
      ["gift_free_issue", "Gift/free issue"],
      ["damaged_lost", "Damaged/lost stock"],
      ["stock_correction", "Stock correction"]
    ] : [
      ["supplies_used", "Supplies used"],
      ["damaged_lost", "Damaged/lost stock"],
      ["stock_correction", "Stock correction"]
    ];
    var adminReasons = itemType === "merch" ? [
      ["online_sale", "Online sale"],
      ["influencer_seeding", "Influencer seeding"],
      ["removed_stock", "Stock removed/discontinued"],
      ["stock_correction", "Stock correction"],
      ["admin_adjustment", "Admin adjustment"]
    ] : [
      ["supplies_used", "Supplies used"],
      ["removed_stock", "Stock removed/discontinued"],
      ["stock_correction", "Stock correction"],
      ["admin_adjustment", "Admin adjustment"]
    ];
    return mode === "admin" ? adminReasons : storeReasons;
  }

  function renderAdmin() {
    var content = [
      tabs([
        { id: "overview", label: "Overview" },
        { id: "office_stock", label: "Office Stock" },
        { id: "store_stock", label: "Store Stock" },
        { id: "transfer", label: "Transfers" },
        { id: "sales", label: "Sales Report" },
        { id: "settings", label: "Settings" },
        { id: "history", label: "General History Logs" }
      ]),
      '<main class="container">',
      adminPage(),
      '</main>'
    ].join("");
    qs("#app").innerHTML = shell(content, session.name);
  }

  function adminPage() {
    if (currentTab === "office_stock") return officeStockPage();
    if (currentTab === "store_stock") return storeStockPage();
    if (currentTab === "sales") return salesPage();
    if (currentTab === "transfer") return transferPage();
    if (currentTab === "settings") return settingsPage();
    if (currentTab === "history") return historyPanel({});
    return adminOverview();
  }

  function adminOverview() {
    var merchRevenue = salesMovements().reduce(function (sum, movement) {
      return sum + Math.abs(movement.quantity) * findItem(movement.itemId).price;
    }, 0);
    var lowStock = [];
    activeStores().forEach(function (store) {
      activeItems().forEach(function (item) {
        var qty = stockFor(store.id, item.id);
        var threshold = thresholdFor(store.id, item.id);
        if (qty <= threshold) lowStock.push({ store: store, item: item, qty: qty, threshold: threshold });
      });
    });
    return [
      '<section class="page-heading compact-heading"><h1>Office Admin</h1></section>',
      '<div class="grid three" style="margin-top: 22px;">',
      statCard(branchStores().length, "Active branches"),
      statCard(activeItems().length, "Active stock items"),
      statCard(money(merchRevenue), "Recorded merch revenue"),
      '</div>',
      '<section class="panel panel-pad" style="margin-top: 18px;"><div class="section-title"><div><h2>All Stock Level At A Glance</h2></div></div>' + allStockAtGlanceTable() + '</section>',
      '<div class="grid two admin-overview-grid" style="margin-top: 18px;">',
      '<section class="panel panel-pad"><div class="section-title"><div><h2>Stock Folder View</h2></div></div>' + storeFolderOverview() + '</section>',
      '<section class="panel panel-pad"><div class="section-title"><div><h2>Low Stock Watch</h2></div></div>' + lowStockList(lowStock) + '</section>',
      '</div>'
    ].join("");
  }

  function statCard(value, label) {
    return '<section class="panel panel-pad stat"><strong>' + value + '</strong><span>' + label + '</span></section>';
  }

  function overviewTable() {
    var rows = [];
    activeStores().forEach(function (store) {
      activeItems().forEach(function (item) {
        rows.push('<tr><td>' + escapeHtml(store.code) + '</td><td>' + escapeHtml(item.name) + '</td><td><span class="tag ' + item.type + '">' + item.type + '</span></td><td>' + stockFor(store.id, item.id) + '</td></tr>');
      });
    });
    return '<div class="table-wrap"><table><thead><tr><th>Store</th><th>Item</th><th>Type</th><th>Current</th></tr></thead><tbody>' + rows.join("") + '</tbody></table></div>';
  }

  function allStockAtGlanceTable() {
    var stores = activeStores();
    return [
      '<div class="table-wrap all-stock-table-wrap"><table class="all-stock-table"><thead><tr><th>Item</th><th>Type</th>',
      stores.map(function (store) { return '<th>' + escapeHtml(store.code) + '</th>'; }).join(""),
      '</tr></thead><tbody>',
      activeItems().map(function (item) {
        return [
          '<tr><td class="item-cell"><span class="item-emoji">' + itemIcon(item) + '</span><span><strong>' + escapeHtml(item.name) + '</strong></span></td><td><span class="tag ' + item.type + '">' + item.type + '</span></td>',
          stores.map(function (store) {
            var qty = stockFor(store.id, item.id);
            return '<td><span class="qty ' + qtyClass(qty) + '">' + qty + '</span><small class="threshold-note">Low: ' + thresholdFor(store.id, item.id) + '</small></td>';
          }).join(""),
          '</tr>'
        ].join("");
      }).join(""),
      '</tbody></table></div>'
    ].join("");
  }

  function storeFolderOverview() {
    return '<div class="store-folder-list">' + activeStores().map(function (store) {
      return [
        '<details class="store-folder">',
        '<summary><span>' + escapeHtml(store.code) + '</span><strong>' + escapeHtml(store.name) + '</strong></summary>',
        '<div class="stock-island-grid">',
        activeItems().map(function (item) {
          var qty = stockFor(store.id, item.id);
          var threshold = thresholdFor(store.id, item.id);
          return '<article class="stock-island"><div class="island-head"><span class="item-icon">' + itemIcon(item) + '</span><span class="tag ' + item.type + '">' + item.type + '</span></div><h3>' + escapeHtml(item.name) + '</h3><div class="island-stock"><strong>' + qty + '</strong><span>Current stock</span><small>Low alert: ' + threshold + '</small></div></article>';
        }).join(""),
        '</div>',
        '</details>'
      ].join("");
    }).join("") + '</div>';
  }

  function lowStockList(rows) {
    if (!rows.length) return '<p class="empty">No low stock items right now.</p>';
    rows.sort(function (a, b) {
      return a.store.code.localeCompare(b.store.code) || (a.qty - b.qty) || a.item.name.localeCompare(b.item.name);
    });
    var grouped = {};
    rows.forEach(function (row) {
      if (!grouped[row.store.id]) grouped[row.store.id] = { store: row.store, rows: [] };
      grouped[row.store.id].rows.push(row);
    });
    return '<div class="low-stock-groups">' + Object.keys(grouped).map(function (storeId) {
      var group = grouped[storeId];
      return [
        '<section class="low-stock-group">',
        '<h3>' + escapeHtml(group.store.code) + '<span>' + group.rows.length + ' alert' + (group.rows.length === 1 ? '' : 's') + '</span></h3>',
        '<div class="stock-list">',
        group.rows.map(function (row) {
          return '<div class="stock-row low-stock-alert"><div><strong>' + itemIcon(row.item) + ' ' + escapeHtml(row.item.name) + '</strong><small>Threshold: ' + row.threshold + '</small></div><span class="qty ' + qtyClass(row.qty) + '">' + row.qty + '</span></div>';
        }).join(""),
        '</div>',
        '</section>'
      ].join("");
    }).join("") + '</div>';
  }

  function adminMovementPage() {
    return [
      '<section class="page-heading compact-heading"><h1>Record Stock</h1></section>',
      itemTypeSwitch(),
      '<div class="admin-store-actions">',
      activeStores().map(function (store) {
        return '<section class="store-action-folder"><h2>' + escapeHtml(store.code) + '</h2><div class="movement-zones">' + movementZone({ title: "Consuming", zone: "consume", storeId: store.id, mode: "admin", itemType: currentItemType }) + movementZone({ title: "Restock", zone: "restock", storeId: store.id, mode: "admin", itemType: currentItemType }) + '</div></section>';
      }).join(""),
      '</div>',
      '<section class="panel panel-pad" style="margin-top: 18px;"><div class="section-title"><div><h2>Set Exact Stock</h2></div></div>' + overwriteForm() + '</section>'
    ].join("");
  }

  function officeStockPage() {
    return [
      '<section class="page-heading compact-heading"><h1>Office Stock</h1></section>',
      '<div class="stacked-panels">',
      stockActionTable({ storeId: "office-stock", mode: "admin", itemType: "merch" }),
      stockActionTable({ storeId: "office-stock", mode: "admin", itemType: "supplies" }),
      '</div>',
      '<section class="panel panel-pad" style="margin-top: 18px;"><div class="section-title"><div><h2>Set Exact Office Stock</h2></div></div>' + overwriteForm("office-stock") + '</section>'
    ].join("");
  }

  function storeStockPage() {
    return [
      '<section class="page-heading compact-heading"><h1>Store Stock</h1></section>',
      '<div class="store-folder-list">',
      branchStores().map(function (store) {
        return [
          '<details class="store-folder">',
          '<summary><span>' + escapeHtml(store.code) + '</span><strong>' + escapeHtml(store.name) + '</strong></summary>',
          stockActionTable({ storeId: store.id, mode: "admin", itemType: "merch" }),
          stockActionTable({ storeId: store.id, mode: "admin", itemType: "supplies" }),
          '</details>'
        ].join("");
      }).join(""),
      '</div>'
    ].join("");
  }

  function overwriteForm(fixedStoreId) {
    return [
      '<form class="form-grid" data-form="overwrite">',
      '<p class="notice">Use this when office needs to manually overwrite the visible stock number. The app keeps the old stock, new stock, and note in the history log.</p>',
      fixedStoreId ? '<input type="hidden" name="storeId" value="' + fixedStoreId + '">' : '<div class="form-row"><label>Store</label><select name="storeId">' + storeOptions() + '</select></div>',
      '<div class="form-row"><label>Item</label><select name="itemId">' + itemOptions(activeItems()) + '</select></div>',
      '<div class="form-row"><label>Set stock to</label><input name="targetQty" type="number" min="0" step="1" value="0"></div>',
      '<div class="form-row"><label>Admin adjustment note</label><textarea name="note" placeholder="Reason for manual overwrite."></textarea></div>',
      '<p class="error" data-error></p><p class="success" data-success></p>',
      '<button class="button primary" type="submit">Set exact stock</button>',
      '</form>'
    ].join("");
  }

  function movementForm(config) {
    var storeOptions = activeStores().map(function (store) {
      var selected = config.storeId === store.id ? " selected" : "";
      return '<option value="' + store.id + '"' + selected + '>' + escapeHtml(store.code + " - " + store.name) + '</option>';
    }).join("");
    var reasons = config.mode === "store" ? [
      ["merch_sale", "Merch sale"],
      ["store_restock", "Store restock received"],
      ["gift_free_issue", "Gift/free issue"],
      ["damaged_lost", "Damaged/lost stock"],
      ["supplies_used", "Supplies used"],
      ["stock_correction", "Stock correction"]
    ] : [
      ["admin_adjustment", "Admin adjustment"],
      ["online_sale", "Online sale"],
      ["influencer_seeding", "Influencer seeding"],
      ["new_stock", "New stock added"],
      ["removed_stock", "Stock removed/discontinued"],
      ["restock_allocation", "Store restock allocation"],
      ["stock_correction", "Stock correction"]
    ];
    return [
      '<form class="form-grid" data-form="movement" data-mode="' + config.mode + '">',
      '<div class="form-row"><label>Store</label><select name="storeId" ' + (config.storeId ? "disabled" : "") + '>' + storeOptions + '</select></div>',
      config.storeId ? '<input type="hidden" name="storeId" value="' + config.storeId + '">' : '',
      '<div class="form-row"><label>Item</label><select name="itemId">' + itemOptions(activeItems()) + '</select></div>',
      '<div class="form-row"><label>Reason</label><select name="reason">' + reasons.map(function (reason) { return '<option value="' + reason[0] + '">' + reason[1] + '</option>'; }).join("") + '</select></div>',
      '<div class="form-row"><label>Quantity</label><input name="quantity" type="number" min="1" step="1" value="1"></div>',
      '<div class="form-row"><label>Direction</label><select name="direction"><option value="-1">Debit stock</option><option value="1">Credit stock</option></select></div>',
      '<div class="form-row"><label>Note / description</label><textarea name="note" placeholder="Required for damage, gifts, corrections, admin adjustment, and influencer seeding."></textarea></div>',
      '<p class="error" data-error></p><p class="success" data-success></p>',
      '<button class="button primary" type="submit">Save movement</button>',
      '</form>'
    ].join("");
  }

  function itemOptions(items) {
    return items.map(function (item) {
      var detail = item.type === "merch" ? " - GBP " + item.price : "";
      return '<option value="' + item.id + '">' + escapeHtml(item.name + " (" + item.type + detail + ")") + '</option>';
    }).join("");
  }

  function stockList(storeId) {
    return '<div class="stock-list">' + activeItems().map(function (item) {
      var qty = stockFor(storeId, item.id);
      return '<div class="stock-row"><div><strong>' + escapeHtml(item.name) + '</strong><small>' + item.type + (item.type === "merch" ? " - " + money(item.price) : "") + '</small></div><span class="qty ' + qtyClass(qty) + '">' + qty + '</span></div>';
    }).join("") + '</div>';
  }

  function qtyClass(qty) {
    if (qty <= 0) return "zero";
    if (qty <= 3) return "low";
    return "ok";
  }

  function transferPage() {
    return [
      '<section class="page-heading"><h1>Stock Transfer</h1><p>Transfers create one debit log and one credit log for investigation trail.</p></section>',
      '<section class="panel panel-pad" style="margin-top: 22px;">',
      '<form class="form-grid" data-form="transfer">',
      '<div class="transfer-route">',
      '<div class="form-row"><label>From location</label><select name="fromStore">' + storeOptions() + '</select></div>',
      '<div class="transfer-arrow" aria-hidden="true">→</div>',
      '<div class="form-row"><label>To location</label><select name="toStore">' + storeOptions() + '</select></div>',
      '</div>',
      '<div class="form-row"><label>Item</label><select name="itemId">' + itemOptions(activeItems()) + '</select></div>',
      '<div class="form-row"><label>Quantity</label><input name="quantity" type="number" min="1" step="1" value="1"></div>',
      '<div class="form-row"><label>Note / reference</label><textarea name="note" placeholder="Delivery note, staff name, or reason."></textarea></div>',
      '<p class="error" data-error></p><p class="success" data-success></p>',
      '<button class="button primary" type="submit">Record transfer</button>',
      '</form>',
      '</section>'
    ].join("");
  }

  function storeOptions() {
    return activeStores().map(function (store) {
      return '<option value="' + store.id + '">' + escapeHtml(store.code + " - " + store.name) + '</option>';
    }).join("");
  }

  function storesPage(embedded) {
    var rows = state.stores.map(function (store) {
      var user = state.users.find(function (account) { return account.storeId === store.id; });
      var actions = store.id === "office-stock" ? "-" : '<div class="split-actions"><button class="button small ghost" data-action="reset-password" data-store-id="' + store.id + '">Reset password</button><button class="button small danger" data-action="delete-store" data-store-id="' + store.id + '">Delete branch</button></div>';
      return '<tr><td>' + escapeHtml(store.code) + '</td><td>' + escapeHtml(store.name) + '</td><td>' + (store.active ? "Active" : "Deleted") + '</td><td>' + escapeHtml(user ? user.username : "-") + '</td><td>' + actions + '</td></tr>';
    }).join("");
    return [
      embedded ? '' : '<section class="page-heading"><h1>Stores</h1><p>Create branches and reset store passwords from office admin only.</p></section>',
      '<div class="grid two" style="margin-top: 22px;">',
      '<section class="panel panel-pad"><div class="section-title"><div><h2>Branch List</h2></div></div><div class="table-wrap"><table><thead><tr><th>Code</th><th>Name</th><th>Status</th><th>Login</th><th>Actions</th></tr></thead><tbody>' + rows + '</tbody></table></div></section>',
      '<section class="panel panel-pad"><div class="section-title"><div><h2>Add Branch</h2></div></div><form class="form-grid" data-form="store"><div class="form-row"><label>Store code</label><input name="code" placeholder="SOH"></div><div class="form-row"><label>Store name</label><input name="name" placeholder="Soho Studio"></div><div class="form-row"><label>Initial password</label><input name="password" value="store123"></div><p class="error" data-error></p><p class="success" data-success></p><button class="button primary" type="submit">Create branch</button></form></section>',
      '</div>'
    ].join("");
  }

  function itemsPage(embedded) {
    var rows = state.items.map(function (item) {
      return '<tr><td>' + escapeHtml(item.name) + '</td><td><span class="tag ' + item.type + '">' + item.type + '</span></td><td>' + (item.type === "merch" ? money(item.price) : "-") + '</td><td>' + (item.active ? "Active" : "Removed") + '</td><td><button class="button small danger" data-action="delete-item" data-item-id="' + item.id + '">Remove</button></td></tr>';
    }).join("");
    return [
      embedded ? '' : '<section class="page-heading"><h1>Items</h1><p>Add merch or supplies. Removed items stay in historic logs.</p></section>',
      '<div class="grid two" style="margin-top: 22px;">',
      '<section class="panel panel-pad"><div class="section-title"><div><h2>Item List</h2></div></div><div class="table-wrap"><table><thead><tr><th>Name</th><th>Type</th><th>Price</th><th>Status</th><th>Actions</th></tr></thead><tbody>' + rows + '</tbody></table></div></section>',
      '<section class="panel panel-pad"><div class="section-title"><div><h2>Add Item</h2></div></div><form class="form-grid" data-form="item"><div class="form-row"><label>Name</label><input name="name" placeholder="Product name"></div><div class="form-row"><label>Type</label><select name="type"><option value="merch">Merch</option><option value="supplies">Supplies</option></select></div><div class="form-row"><label>Price for merch</label><input name="price" type="number" min="0" step="0.01" value="0"></div><p class="error" data-error></p><p class="success" data-success></p><button class="button primary" type="submit">Add item</button></form></section>',
      '</div>'
    ].join("");
  }

  function settingsPage() {
    return [
      '<section class="page-heading compact-heading"><h1>Admin Settings</h1></section>',
      '<div class="settings-stack settings-accordion">',
      settingsSection("Stores Setting", storesPage(true), true),
      settingsSection("Items Setting", itemsPage(true), false),
      settingsSection("Low Stock Thresholds", thresholdSettingsForm(), false),
      settingsSection("GitHub Sync", githubSyncForm(), false),
      settingsSection("Change Admin Password", adminPasswordForm(), false),
      '</div>'
    ].join("");
  }

  function settingsSection(title, body, open) {
    return [
      '<details class="settings-section panel" ' + (open ? "open" : "") + '>',
      '<summary><span>' + escapeHtml(title) + '</span></summary>',
      '<div class="settings-section-body">',
      body,
      '</div>',
      '</details>'
    ].join("");
  }

  function githubSyncForm() {
    return [
      '<form class="form-grid" data-form="github-sync">',
      '<p class="notice">Paste your fine-grained token here only in your own browser. It needs Contents read/write access to the private data repo and is not added to the project files.</p>',
      '<div class="grid two">',
      '<div class="form-row"><label>GitHub owner</label><input name="owner" placeholder="your-github-username-or-org" value="' + escapeHtml(githubConfig.owner) + '"></div>',
      '<div class="form-row"><label>Data repository</label><input name="repo" placeholder="inventory-system-data" value="' + escapeHtml(githubConfig.repo) + '"></div>',
      '</div>',
      '<div class="grid two">',
      '<div class="form-row"><label>Branch</label><input name="branch" value="' + escapeHtml(githubConfig.branch || "main") + '"></div>',
      '<div class="form-row"><label>Fine-grained token</label><input name="token" type="password" autocomplete="off" value="' + escapeHtml(githubConfig.token) + '"></div>',
      '</div>',
      '<div class="split-actions"><button class="button primary" type="submit">Save sync settings</button><button class="button ghost" type="button" data-action="test-github-sync">Test GitHub connection</button><button class="button restock-button" type="button" data-action="pull-github-data">Sync from GitHub</button></div>',
      '<p class="error" data-error></p><p class="success" data-success></p>',
      '</form>'
    ].join("");
  }

  function thresholdSettingsForm() {
    return [
      '<form class="form-grid" data-form="thresholds">',
      '<div class="threshold-grid">',
      activeStores().map(function (store) {
        return [
          '<section class="threshold-store">',
          '<h3>' + escapeHtml(store.code) + '</h3>',
          activeItems().map(function (item) {
            return '<label class="threshold-row"><span>' + escapeHtml(item.name) + '<small>' + item.type + '</small></span><input name="threshold__' + store.id + '__' + item.id + '" type="number" min="0" step="1" value="' + thresholdFor(store.id, item.id) + '"></label>';
          }).join(""),
          '</section>'
        ].join("");
      }).join(""),
      '</div>',
      '<p class="error" data-error></p><p class="success" data-success></p>',
      '<button class="button primary" type="submit">Save thresholds</button>',
      '</form>'
    ].join("");
  }

  function adminPasswordForm() {
    return [
      '<form class="form-grid" data-form="admin-password">',
      '<div class="form-row"><label>Current password</label><input name="currentPassword" type="password" autocomplete="current-password"></div>',
      '<div class="form-row"><label>New password</label><input name="newPassword" type="password" autocomplete="new-password"></div>',
      '<p class="error" data-error></p><p class="success" data-success></p>',
      '<button class="button primary" type="submit">Change password</button>',
      '</form>'
    ].join("");
  }

  function salesPage() {
    var scaleLabel = salesScale === "monthly" ? "Monthly" : "Daily";
    var metricLabel = salesMetric === "amount" ? "Sales Amount" : "Sales Units";
    var rangeType = salesScale === "monthly" ? "month" : "date";
    return [
      '<section class="page-heading"><h1>Merch Sales Report</h1><p>Supplies are excluded. Revenue is calculated from merch sale and online sale logs only.</p></section>',
      '<section class="report-controls panel panel-pad"><div class="segmented"><button class="' + (salesScale === "monthly" ? "active" : "") + '" data-sales-scale="monthly">Monthly</button><button class="' + (salesScale === "daily" ? "active" : "") + '" data-sales-scale="daily">Daily</button></div><div class="segmented"><button class="' + (salesMetric === "amount" ? "active" : "") + '" data-sales-metric="amount">Sales Amount</button><button class="' + (salesMetric === "units" ? "active" : "") + '" data-sales-metric="units">Sales Units</button></div><div class="range-controls"><label>From<input data-sales-start type="' + rangeType + '" value="' + escapeHtml(salesStart) + '"></label><label>To<input data-sales-end type="' + rangeType + '" value="' + escapeHtml(salesEnd) + '"></label><button class="button small ghost" data-action="clear-sales-range">Clear range</button></div></section>',
      salesSummaryIslands(),
      '<section class="panel panel-pad" style="margin-top: 22px;">',
      '<div class="section-title"><div><h2>' + scaleLabel + ' Sales By Product</h2><p>' + metricLabel + ' with product colours.</p></div></div>',
      salesChart("product"),
      '</section>',
      '<section class="panel panel-pad" style="margin-top: 18px;">',
      '<div class="section-title"><div><h2>' + scaleLabel + ' Sales By Store</h2><p>' + metricLabel + ' with store colours.</p></div></div>',
      salesChart("store"),
      '</section>'
    ].join("");
  }

  function salesSummaryIslands() {
    return [
      '<div class="grid two sales-summary-grid" style="margin-top: 18px;">',
      '<section class="panel panel-pad sales-number-island"><div class="section-title"><div><h2>Sold Units By Product</h2></div></div>' + salesSummaryTable("product") + '</section>',
      '<section class="panel panel-pad sales-number-island"><div class="section-title"><div><h2>Sold Units By Store</h2></div></div>' + salesSummaryTable("store") + '</section>',
      '</div>'
    ].join("");
  }

  function salesSummaryTable(groupBy) {
    var rows = salesSummaryRows(groupBy);
    if (!rows.length) return '<p class="empty">No merch sales in this range.</p>';
    return '<div class="number-table-wrap"><table class="number-table"><thead><tr><th>' + (groupBy === "product" ? "Product" : "Store") + '</th><th>Sold</th></tr></thead><tbody>' + rows.map(function (row) {
      return '<tr><td>' + escapeHtml(row.label) + '</td><td><strong>' + row.qty + '</strong></td></tr>';
    }).join("") + '</tbody></table></div>';
  }

  function salesSummaryRows(groupBy) {
    var totals = {};
    filteredSalesMovements().forEach(function (movement) {
      var item = findItem(movement.itemId);
      var store = findStore(movement.storeId);
      var key = groupBy === "product" ? item.name : store.code;
      totals[key] = (totals[key] || 0) + Math.abs(Number(movement.quantity));
    });
    return Object.keys(totals).map(function (key) {
      return { label: key, qty: totals[key] };
    }).sort(function (a, b) {
      return b.qty - a.qty || a.label.localeCompare(b.label);
    });
  }

  function salesMovements() {
    return state.movements.filter(function (movement) {
      var item = findItem(movement.itemId);
      return item && item.type === "merch" && SALE_REASONS.indexOf(movement.reason) >= 0 && movement.quantity < 0;
    });
  }

  function formatSalesValue(value) {
    return salesMetric === "amount" ? money(value) : Number(value || 0).toLocaleString("en-GB") + " units";
  }

  function salesChart(groupBy) {
    var sales = filteredSalesMovements();
    if (!sales.length) return '<p class="empty">No merch sales recorded yet.</p>';
    var bars = [];
    var segments = [];
    sales.forEach(function (movement) {
      var item = findItem(movement.itemId);
      var store = findStore(movement.storeId);
      var period = salesScale === "monthly" ? movement.date.slice(0, 7) : movement.date.slice(0, 10);
      var primary = groupBy === "product" ? item.name : store.code;
      var segment = groupBy === "product" ? store.code : item.name;
      var key = period + "||" + primary + "||" + segment;
      var qty = Math.abs(movement.quantity);
      var amount = qty * item.price;
      var metricValue = salesMetric === "amount" ? amount : qty;
      if (segments.indexOf(segment) < 0) segments.push(segment);
      var existing = bars.find(function (bar) { return bar.key === key; });
      if (!existing) {
        existing = { key: key, period: period, primary: primary, segment: segment, value: 0, qty: 0, amount: 0 };
        bars.push(existing);
      }
      existing.value += metricValue;
      existing.qty += qty;
      existing.amount += amount;
    });
    bars.sort(function (a, b) { return a.period.localeCompare(b.period) || a.primary.localeCompare(b.primary) || a.segment.localeCompare(b.segment); });
    var max = Math.max.apply(null, bars.map(function (bar) { return bar.value; }));
    var colourGroups = [];
    bars.forEach(function (bar) {
      if (colourGroups.indexOf(bar.primary) < 0) colourGroups.push(bar.primary);
    });
    var palette = groupBy === "product" ? PRODUCT_COLORS : STORE_COLORS;
    var legend = '<div class="legend">' + colourGroups.map(function (colourGroup, index) {
      return '<span class="legend-item"><span class="swatch" style="background:' + palette[index % palette.length] + '"></span>' + escapeHtml(colourGroup) + '</span>';
    }).join("") + '</div>';
    var barsHtml = bars.map(function (bar) {
      var index = colourGroups.indexOf(bar.primary);
      var height = max ? Math.max(8, (bar.value / max) * 100) : 0;
      var label = groupBy === "product" ? bar.primary + " · " + bar.segment : bar.segment + " · " + bar.primary;
      return '<div class="vertical-bar-item" title="' + escapeHtml(bar.period + " - " + label + ": " + bar.qty + " units, " + money(bar.amount)) + '"><div class="vertical-bar" style="height:' + height + '%;background:' + palette[index % palette.length] + '">' + barLabelHtml(groupBy, bar) + '<strong>' + escapeHtml(formatSalesValue(bar.value)) + '</strong></div><small>' + escapeHtml(bar.period) + '</small></div>';
    }).join("");
    return '<div class="chart vertical-chart">' + legend + '<div class="vertical-bars">' + barsHtml + '</div></div>';
  }

  function filteredSalesMovements() {
    return salesMovements().filter(function (movement) {
      var period = salesScale === "monthly" ? movement.date.slice(0, 7) : movement.date.slice(0, 10);
      if (salesStart && period < salesStart) return false;
      if (salesEnd && period > salesEnd) return false;
      return true;
    });
  }

  function barLabelHtml(groupBy, bar) {
    var product = groupBy === "product" ? bar.primary : bar.segment;
    var storeCode = groupBy === "product" ? bar.segment : bar.primary;
    var shortProduct = product.length > 13 ? product.slice(0, 12) + "…" : product;
    return '<span><b>' + escapeHtml(shortProduct) + '</b><em>' + escapeHtml(storeCode) + '</em></span>';
  }

  function historyPanel(filter) {
    return [
      '<section class="panel panel-pad" style="margin-top: 22px;">',
      '<div class="section-title"><div><h2>Stock History Logs</h2><p>Every stock change is kept for validation and investigation.</p></div><button class="button small ghost" data-action="export-csv">Export CSV</button></div>',
      logFilters(),
      movementTable(latestMovements(filter)),
      '</section>'
    ].join("");
  }

  function logFilters() {
    return '<form class="log-filters" data-form="log-filter"><input name="logSearch" placeholder="Search logs" value="' + escapeHtml(logSearch) + '"><input name="logDate" type="date" value="' + escapeHtml(logDate) + '"><button class="button small primary" type="submit" title="Search logs">⌕ Search</button><button class="button small ghost" type="button" data-action="clear-log-filters">Clear</button></form>';
  }

  function latestMovements(filter) {
    var rows = state.movements.slice();
    if (filter && filter.storeId) rows = rows.filter(function (movement) { return movement.storeId === filter.storeId; });
    if (filter && filter.saleOnly) rows = rows.filter(function (movement) {
      return SALE_REASONS.indexOf(movement.reason) >= 0 && movement.quantity < 0;
    });
    if (logDate) rows = rows.filter(function (movement) { return movement.date.slice(0, 10) === logDate; });
    if (logSearch.trim()) {
      var query = logSearch.trim().toLowerCase();
      rows = rows.filter(function (movement) {
        var store = findStore(movement.storeId);
        var item = findItem(movement.itemId);
        var user = findUser(movement.userId);
        return [
          store ? store.code : "",
          store ? store.name : "",
          item ? item.name : "",
          reasonLabel(movement.reason),
          movement.note || "",
          movement.transactionId || "",
          user ? user.name : ""
        ].join(" ").toLowerCase().indexOf(query) >= 0;
      });
    }
    rows.sort(function (a, b) { return new Date(b.date) - new Date(a.date); });
    if (filter && filter.limit) rows = rows.slice(0, filter.limit);
    return rows;
  }

  function movementTable(rows) {
    if (!rows.length) return '<p class="empty">No logs yet.</p>';
    return '<div class="table-wrap"><table><thead><tr><th>Date</th><th>Store</th><th>Item</th><th>Reason</th><th>Qty</th><th>Before</th><th>After</th><th>Transaction ID</th><th>Note</th><th>User</th></tr></thead><tbody>' + rows.map(function (movement) {
      var store = findStore(movement.storeId);
      var item = findItem(movement.itemId);
      var user = findUser(movement.userId);
      var transactionCell = TRANSACTION_REASONS.indexOf(movement.reason) >= 0 ? '<input class="history-transaction-input" data-movement-id="' + movement.id + '" value="' + escapeHtml(movement.transactionId || "") + '" placeholder="Add ID">' : '-';
      var rowClass = Number(movement.quantity) < 0 ? "movement-minus" : Number(movement.quantity) > 0 ? "movement-plus" : "";
      return '<tr class="' + rowClass + '"><td>' + formatDate(movement.date) + '</td><td>' + escapeHtml(store ? store.code : "-") + '</td><td>' + escapeHtml(item ? item.name : "-") + '</td><td>' + escapeHtml(reasonLabel(movement.reason)) + '</td><td>' + signed(movement.quantity) + '</td><td>' + movement.beforeQty + '</td><td>' + movement.afterQty + '</td><td>' + transactionCell + '</td><td>' + escapeHtml(movement.note || "-") + '</td><td>' + escapeHtml(user ? user.name : "System") + '</td></tr>';
    }).join("") + '</tbody></table></div>';
  }

  function signed(value) {
    return Number(value) > 0 ? "+" + value : String(value);
  }

  function tabs(items) {
    return '<nav class="tabs">' + items.map(function (item) {
      return '<button class="tab ' + (currentTab === item.id ? "active" : "") + '" data-tab="' + item.id + '">' + item.label + '</button>';
    }).join("") + '</nav>';
  }

  function escapeHtml(value) {
    return String(value || "").replace(/[&<>"']/g, function (char) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char];
    });
  }

  function formData(form) {
    return Object.fromEntries(new FormData(form).entries());
  }

  document.addEventListener("submit", function (event) {
    var form = event.target;
    if (!form.matches("form")) return;
    event.preventDefault();
    var type = form.dataset.form;
    if (type === "login") return handleLogin(form);
    if (type === "item-movement") return handleItemMovement(form);
    if (type === "movement") return handleMovement(form);
    if (type === "overwrite") return handleOverwrite(form);
    if (type === "transfer") return handleTransfer(form);
    if (type === "store") return handleStore(form);
    if (type === "item") return handleItem(form);
    if (type === "thresholds") return handleThresholds(form);
    if (type === "admin-password") return handleAdminPassword(form);
    if (type === "log-filter") return handleLogFilter(form);
    if (type === "github-sync") return handleGithubSyncSettings(form);
  });

  document.addEventListener("click", function (event) {
    var target = event.target.closest("button");
    if (!target) return;
    if (target.dataset.qtyStep) {
      var form = target.closest("form");
      var input = form && form.querySelector('input[name="quantity"]');
      if (input) input.value = Math.max(1, Number(input.value || 1) + Number(target.dataset.qtyStep));
      return;
    }
    if (target.dataset.action === "show-note") {
      var noteForm = target.closest("form");
      var noteField = noteForm && noteForm.querySelector(".note-field");
      if (noteField) noteField.classList.remove("hidden");
      target.classList.add("hidden");
      return;
    }
    if (target.dataset.action === "clear-log-filters") {
      logSearch = "";
      logDate = "";
      render();
      return;
    }
    if (target.dataset.action === "clear-sales-range") {
      salesStart = "";
      salesEnd = "";
      render();
      return;
    }
    if (target.dataset.itemType) {
      currentItemType = target.dataset.itemType;
      render();
      return;
    }
    if (target.dataset.salesScale) {
      salesScale = target.dataset.salesScale;
      salesStart = "";
      salesEnd = "";
      render();
      return;
    }
    if (target.dataset.salesMetric) {
      salesMetric = target.dataset.salesMetric;
      render();
      return;
    }
    if (target.dataset.action === "logout") {
      session = null;
      currentTab = "overview";
      stopCloudAutoSync();
      render();
      return;
    }
    if (target.dataset.tab) {
      currentTab = target.dataset.tab;
      currentItemType = "merch";
      render();
      return;
    }
    if (target.dataset.action === "reset-password") handlePasswordReset(target.dataset.storeId);
    if (target.dataset.action === "delete-store") handleDeleteStore(target.dataset.storeId);
    if (target.dataset.action === "delete-item") handleDeleteItem(target.dataset.itemId);
    if (target.dataset.action === "export-csv") exportCsv();
    if (target.dataset.action === "test-github-sync") handleGithubTest(target.closest("form"));
    if (target.dataset.action === "pull-github-data") handleGithubPull(target.closest("form"));
    if (target.dataset.action === "cloud-sync-now") handleCloudSyncNow();
  });

  document.addEventListener("change", function (event) {
    var target = event.target;
    if (target.matches("[data-sales-start]")) {
      salesStart = target.value;
      render();
      return;
    }
    if (target.matches("[data-sales-end]")) {
      salesEnd = target.value;
      render();
      return;
    }
    if (target.matches(".history-transaction-input")) {
      var movement = state.movements.find(function (row) { return row.id === target.dataset.movementId; });
      if (movement) {
        movement.transactionId = target.value.trim();
        saveState();
        queueMovementWrite([movement]);
      }
      return;
    }
    if (!target.matches("[data-reason-select]")) return;
    var form = target.closest("form");
    var required = NOTE_REQUIRED_REASONS.indexOf(target.value) >= 0;
    var transactionRequired = TRANSACTION_REASONS.indexOf(target.value) >= 0;
    var noteField = form.querySelector(".note-field");
    var addButton = form.querySelector(".add-note-button");
    var transactionField = form.querySelector(".transaction-field");
    if (transactionField) {
      transactionField.classList.toggle("hidden", !transactionRequired);
    }
    if (required) {
      noteField.classList.remove("hidden");
      noteField.placeholder = "Note required";
      addButton.classList.add("hidden");
    } else {
      noteField.placeholder = "Optional note";
      if (!noteField.value.trim()) noteField.classList.add("hidden");
      addButton.classList.remove("hidden");
    }
  });

  function handleLogin(form) {
    var data = formData(form);
    var error = form.querySelector("[data-error]");
    var user = state.users.find(function (candidate) {
      return candidate.username.toLowerCase() === data.username.toLowerCase() && candidate.password === data.password;
    });
    if (!user) {
      error.textContent = "Login details do not match.";
      return;
    }
    if (user.role === "store") {
      var store = findStore(user.storeId);
      if (!store || !store.active) {
        error.textContent = "This store account is not active.";
        return;
      }
    }
    session = user;
    currentTab = "overview";
    render();
    startCloudAutoSync();
    if (githubConfigured()) handleCloudSyncNow(true);
  }

  function handleLogFilter(form) {
    var data = formData(form);
    logSearch = data.logSearch || "";
    logDate = data.logDate || "";
    render();
  }

  function handleMovement(form) {
    var data = formData(form);
    var reason = data.reason;
    var direction = Number(data.direction);
    var quantity = Math.abs(Number(data.quantity)) * direction;
    if (["merch_sale", "gift_free_issue", "damaged_lost", "supplies_used", "online_sale", "influencer_seeding", "removed_stock"].indexOf(reason) >= 0) quantity = -Math.abs(Number(data.quantity));
    if (["store_restock", "new_stock", "restock_allocation"].indexOf(reason) >= 0) quantity = Math.abs(Number(data.quantity));
    var input = {
      storeId: data.storeId,
      itemId: data.itemId,
      reason: reason,
      quantity: quantity,
      note: data.note || "",
      transactionId: data.transactionId || ""
    };
    var error = validateMovement(input, { preventNegative: form.dataset.mode === "store" });
    form.querySelector("[data-error]").textContent = error;
    form.querySelector("[data-success]").textContent = "";
    if (error) return;
    addMovement(input);
    form.querySelector("[data-success]").textContent = "Movement saved.";
    setTimeout(render, 350);
  }

  function handleItemMovement(form) {
    var data = formData(form);
    var qty = Math.abs(Number(data.quantity));
    var reason = data.reason;
    var creditReasons = ["store_restock", "new_stock", "restock_allocation"];
    var quantity = creditReasons.indexOf(reason) >= 0 ? qty : -qty;
    if (reason === "stock_correction" || reason === "admin_adjustment") {
      quantity = form.dataset.zone === "restock" ? qty : -qty;
    }
    var input = {
      storeId: data.storeId,
      itemId: data.itemId,
      reason: reason,
      quantity: quantity,
      note: data.note || "",
      transactionId: data.transactionId || ""
    };
    var error = validateMovement(input, { preventNegative: form.dataset.mode === "store" });
    form.querySelector("[data-error]").textContent = error;
    form.querySelector("[data-success]").textContent = "";
    if (error) return;
    addMovement(input);
    form.querySelector("[data-success]").textContent = "Saved.";
    setTimeout(render, 350);
  }

  function handleTransfer(form) {
    var data = formData(form);
    var error = form.querySelector("[data-error]");
    form.querySelector("[data-success]").textContent = "";
    if (data.fromStore === data.toStore) {
      error.textContent = "Choose two different stores.";
      return;
    }
    var qty = Math.abs(Number(data.quantity));
    if (!qty) {
      error.textContent = "Enter a quantity above zero.";
      return;
    }
    var available = stockFor(data.fromStore, data.itemId);
    if (available - qty < 0) {
      error.textContent = "The source store does not have enough stock.";
      return;
    }
    error.textContent = "";
    var note = data.note || "Office stock transfer";
    var transferOut = addMovement({ storeId: data.fromStore, itemId: data.itemId, quantity: -qty, reason: "transfer_out", note: note }, { skipGithubSync: true });
    var transferIn = addMovement({ storeId: data.toStore, itemId: data.itemId, quantity: qty, reason: "transfer_in", note: note }, { skipGithubSync: true });
    queueMovementWrite([transferOut, transferIn]);
    form.querySelector("[data-success]").textContent = "Transfer saved.";
    setTimeout(render, 350);
  }

  function handleOverwrite(form) {
    var data = formData(form);
    var error = form.querySelector("[data-error]");
    form.querySelector("[data-success]").textContent = "";
    var targetQty = Number(data.targetQty);
    if (!Number.isFinite(targetQty) || targetQty < 0) {
      error.textContent = "Enter a stock number of zero or above.";
      return;
    }
    if (!data.note.trim()) {
      error.textContent = "A note is required for Admin adjustment.";
      return;
    }
    var currentQty = stockFor(data.storeId, data.itemId);
    var delta = targetQty - currentQty;
    if (delta === 0) {
      error.textContent = "The stock already matches that number.";
      return;
    }
    error.textContent = "";
    addMovement({
      storeId: data.storeId,
      itemId: data.itemId,
      quantity: delta,
      reason: "admin_adjustment",
      note: data.note + " Previous stock: " + currentQty + ". New stock: " + targetQty + "."
    });
    form.querySelector("[data-success]").textContent = "Exact stock saved as Admin adjustment.";
    setTimeout(render, 350);
  }

  function handleStore(form) {
    var data = formData(form);
    var code = data.code.trim().toUpperCase();
    var name = data.name.trim();
    var error = form.querySelector("[data-error]");
    form.querySelector("[data-success]").textContent = "";
    if (!code || !name || !data.password.trim()) {
      error.textContent = "Code, name, and password are required.";
      return;
    }
    if (state.stores.some(function (store) { return store.code === code; })) {
      error.textContent = "That store code already exists.";
      return;
    }
    var id = code.toLowerCase();
    state.stores.push({ id: id, code: code, name: name, active: true });
    state.users.push({ id: id + "-user", role: "store", name: code + " Store", username: code.toLowerCase(), password: data.password, storeId: id });
    state.thresholds[id] = {};
    activeItems().forEach(function (item) { state.thresholds[id][item.id] = defaultThreshold(item); });
    saveState();
    queueMasterDataWrite(["stores", "users", "thresholds"]);
    form.querySelector("[data-success]").textContent = "Branch created.";
    setTimeout(render, 350);
  }

  function handleItem(form) {
    var data = formData(form);
    var name = data.name.trim();
    var error = form.querySelector("[data-error]");
    form.querySelector("[data-success]").textContent = "";
    if (!name) {
      error.textContent = "Item name is required.";
      return;
    }
    var price = data.type === "merch" ? Number(data.price) : 0;
    if (data.type === "merch" && price < 0) {
      error.textContent = "Price cannot be negative.";
      return;
    }
    var item = { id: uid("item"), name: name, type: data.type, price: price, active: true };
    state.items.push(item);
    activeStores().forEach(function (store) {
      if (!state.thresholds[store.id]) state.thresholds[store.id] = {};
      state.thresholds[store.id][item.id] = defaultThreshold(item);
    });
    saveState();
    queueMasterDataWrite(["items", "thresholds"]);
    form.querySelector("[data-success]").textContent = "Item added.";
    setTimeout(render, 350);
  }

  function handlePasswordReset(storeId) {
    var user = state.users.find(function (account) { return account.storeId === storeId; });
    if (!user) return;
    var nextPassword = prompt("Enter a new password for " + user.username + ":");
    if (!nextPassword) return;
    user.password = nextPassword;
    saveState();
    queueMasterDataWrite(["users"]);
    alert("Password reset for " + user.username + ".");
  }

  function handleDeleteStore(storeId) {
    var store = findStore(storeId);
    if (!store || !store.active) return;
    if (!confirm("Delete branch " + store.code + "? Historic logs will remain.")) return;
    store.active = false;
    saveState();
    queueMasterDataWrite(["stores"]);
    render();
  }

  function handleDeleteItem(itemId) {
    var item = findItem(itemId);
    if (!item || !item.active) return;
    if (!confirm("Remove item " + item.name + "? Historic logs will remain.")) return;
    item.active = false;
    saveState();
    queueMasterDataWrite(["items"]);
    render();
  }

  function handleThresholds(form) {
    var data = formData(form);
    var error = form.querySelector("[data-error]");
    form.querySelector("[data-success]").textContent = "";
    Object.keys(data).forEach(function (key) {
      if (key.indexOf("threshold__") !== 0) return;
      var parts = key.split("__");
      var storeId = parts[1];
      var itemId = parts[2];
      var value = Math.max(0, Number(data[key] || 0));
      if (!state.thresholds[storeId]) state.thresholds[storeId] = {};
      state.thresholds[storeId][itemId] = value;
    });
    error.textContent = "";
    saveState();
    queueMasterDataWrite(["thresholds"]);
    form.querySelector("[data-success]").textContent = "Thresholds saved.";
    setTimeout(render, 350);
  }

  function handleAdminPassword(form) {
    var data = formData(form);
    var error = form.querySelector("[data-error]");
    form.querySelector("[data-success]").textContent = "";
    if (data.currentPassword !== session.password) {
      error.textContent = "Current password is incorrect.";
      return;
    }
    if (!data.newPassword || data.newPassword.length < 6) {
      error.textContent = "New password must be at least 6 characters.";
      return;
    }
    session.password = data.newPassword;
    var account = findUser(session.id);
    if (account) account.password = data.newPassword;
    saveState();
    queueMasterDataWrite(["users"]);
    error.textContent = "";
    form.querySelector("[data-success]").textContent = "Admin password changed.";
    form.reset();
  }

  function readGithubForm(form) {
    var data = formData(form);
    return {
      owner: (data.owner || "").trim(),
      repo: (data.repo || "").trim(),
      branch: (data.branch || "main").trim(),
      token: (data.token || "").trim()
    };
  }

  function setGithubFormMessage(form, type, message) {
    form.querySelector("[data-error]").textContent = type === "error" ? message : "";
    form.querySelector("[data-success]").textContent = type === "success" ? message : "";
  }

  function validateGithubConfig(config) {
    if (!config.owner) return "GitHub owner is required.";
    if (!config.repo) return "Data repository is required.";
    if (!config.branch) return "Branch is required.";
    if (!config.token) return "Token is required.";
    return "";
  }

  function handleGithubSyncSettings(form) {
    var config = readGithubForm(form);
    var error = validateGithubConfig(config);
    if (error) {
      setGithubFormMessage(form, "error", error);
      return;
    }
    saveGithubConfig(config);
    setGithubFormMessage(form, "success", "GitHub sync settings saved on this browser.");
    startCloudAutoSync();
  }

  async function handleGithubTest(form) {
    var config = readGithubForm(form);
    var error = validateGithubConfig(config);
    if (error) {
      setGithubFormMessage(form, "error", error);
      return;
    }
    saveGithubConfig(config);
    setGithubFormMessage(form, "success", "Testing connection...");
    try {
      var stores = await githubReadJson("data/stores.json");
      setGithubFormMessage(form, "success", "Connection OK. Found " + stores.length + " locations.");
    } catch (error) {
      setGithubFormMessage(form, "error", error.message || String(error));
    }
  }

  async function handleGithubPull(form) {
    var config = readGithubForm(form);
    var error = validateGithubConfig(config);
    if (error) {
      setGithubFormMessage(form, "error", error);
      return;
    }
    saveGithubConfig(config);
    setGithubFormMessage(form, "success", "Pulling data from GitHub...");
    try {
      await runQueuedGithubWrite(function () {
        return syncPendingMovementsToGithub();
      });
      await pullGithubData();
      setGithubFormMessage(form, "success", "Pulled GitHub data into this browser.");
      setTimeout(render, 700);
    } catch (error) {
      setGithubFormMessage(form, "error", error.message || String(error));
    }
  }

  async function pullGithubData() {
    var stores = await githubReadJson("data/stores.json");
    var items = await githubReadJson("data/items.json");
    var thresholds = await githubReadJson("data/thresholds.json");
    var users = await githubReadJson("data/users.json");
    var movements = await githubReadJson(currentMovementFile());
    if (pendingGithubMovements.length) {
      movements = mergeMovements(movements, pendingGithubMovements);
    }
    state = ensureStateShape({ stores: stores, items: items, thresholds: thresholds, users: users, movements: movements });
    cloudSyncMeta.lastPulledAt = new Date().toISOString();
    cloudSyncMeta.lastError = "";
    saveCloudSyncMeta();
    saveState();
  }

  async function handleCloudSyncNow(silent) {
    if (!githubConfigured()) {
      cloudSyncMeta.lastError = "Sync settings are missing.";
      saveCloudSyncMeta();
      if (!silent) render();
      return;
    }
    if (retrySecondsRemaining()) {
      if (!silent) render();
      return;
    }
    try {
      await runQueuedGithubWrite(function () {
        return syncPendingMovementsToGithub();
      });
      await pullGithubData();
    } catch (error) {
      cloudSyncMeta.lastError = error.message || String(error);
      saveCloudSyncMeta();
    }
    render();
  }

  function runQueuedGithubWrite(task) {
    if (!githubConfigured()) {
      cloudSyncMeta.lastError = "Cloud save pending. Sync settings are missing.";
      saveCloudSyncMeta();
      return Promise.resolve();
    }
    githubWriteQueue = githubWriteQueue.catch(function () {
      return null;
    }).then(function () {
      return task();
    }).then(function () {
      cloudSyncMeta.lastPushedAt = new Date().toISOString();
      cloudSyncMeta.lastError = "";
      cloudSyncMeta.retryAfter = "";
      saveCloudSyncMeta();
    }).catch(function (error) {
      handleGithubWriteError(error);
      saveCloudSyncMeta();
      throw error;
    });
    return githubWriteQueue;
  }

  function queueGithubWrite(task) {
    runQueuedGithubWrite(task).catch(function () {
      return null;
    });
  }

  function queueMovementWrite(movements) {
    addPendingMovements(movements);
    queueGithubWrite(function () {
      return syncPendingMovementsToGithub();
    });
  }

  async function syncPendingMovementsToGithub(attempt) {
    if (!pendingGithubMovements.length) return;
    if (!githubConfigured()) throw new Error("Cloud save pending. Sync settings are missing.");
    var path = currentMovementFile();
    try {
      var remoteMovements = [];
      try {
        remoteMovements = await githubReadJson(path);
      } catch (readError) {
        if (String(readError.message || readError).indexOf("(404)") < 0) throw readError;
        githubShaCache[path] = "";
      }
      var pendingIds = pendingGithubMovements.map(function (movement) { return movement.id; });
      var mergedMovements = mergeMovements(remoteMovements, pendingGithubMovements);
      await githubWriteJson(path, mergedMovements, "Update CHEEEZ inventory movements");
      state.movements = mergeMovements(mergedMovements, []);
      removePendingMovements(pendingIds);
      saveState();
    } catch (error) {
      githubShaCache[path] = "";
      if (!attempt) return syncPendingMovementsToGithub(1);
      throw error;
    }
  }

  function handleGithubWriteError(error) {
    var message = error.message || String(error);
    if (message.indexOf("(409)") >= 0) {
      cloudSyncMeta.retryAfter = new Date(Date.now() + GITHUB_CONFLICT_RETRY_MS).toISOString();
      cloudSyncMeta.lastError = "GitHub is busy saving another update. Please wait 10 seconds; this browser will retry automatically.";
      scheduleConflictRetry();
      return;
    }
    cloudSyncMeta.lastError = message;
  }

  function scheduleConflictRetry() {
    if (conflictCountdownTimer) window.clearInterval(conflictCountdownTimer);
    conflictCountdownTimer = window.setInterval(function () {
      if (!retrySecondsRemaining()) {
        window.clearInterval(conflictCountdownTimer);
        conflictCountdownTimer = null;
        if (pendingGithubMovements.length) handleCloudSyncNow(true);
      }
      render();
    }, 1000);
  }

  function queueMasterDataWrite(files) {
    queueGithubWrite(function () {
      return syncMasterDataFiles(files);
    });
  }

  async function syncMasterDataFiles(files) {
    var paths = {
      stores: { path: "data/stores.json", data: state.stores },
      items: { path: "data/items.json", data: state.items },
      thresholds: { path: "data/thresholds.json", data: state.thresholds },
      users: { path: "data/users.json", data: state.users }
    };
    for (var index = 0; index < files.length; index += 1) {
      var entry = paths[files[index]];
      if (!entry) continue;
      await githubReadJson(entry.path);
      await githubWriteJson(entry.path, entry.data, "Update CHEEEZ inventory " + files[index]);
    }
  }

  function startCloudAutoSync() {
    stopCloudAutoSync();
    if (!githubConfigured()) return;
    cloudSyncTimer = window.setInterval(function () {
      handleCloudSyncNow(true);
    }, CLOUD_SYNC_INTERVAL_MS);
  }

  function stopCloudAutoSync() {
    if (!cloudSyncTimer) return;
    window.clearInterval(cloudSyncTimer);
    cloudSyncTimer = null;
  }

  function exportCsv() {
    var rows = [["Date", "Store", "Item", "Reason", "Quantity", "Before", "After", "Transaction ID", "Note", "User"]];
    latestMovements({}).forEach(function (movement) {
      var store = findStore(movement.storeId);
      var item = findItem(movement.itemId);
      var user = findUser(movement.userId);
      rows.push([
        movement.date,
        store ? store.code : "",
        item ? item.name : "",
        reasonLabel(movement.reason),
        movement.quantity,
        movement.beforeQty,
        movement.afterQty,
        movement.transactionId || "",
        movement.note || "",
        user ? user.name : "System"
      ]);
    });
    var csv = rows.map(function (row) {
      return row.map(function (cell) { return '"' + String(cell).replace(/"/g, '""') + '"'; }).join(",");
    }).join("\n");
    var blob = new Blob([csv], { type: "text/csv" });
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    link.href = url;
    link.download = "cheeez-stock-history.csv";
    link.click();
    URL.revokeObjectURL(url);
  }

  saveState();
  render();
})();
