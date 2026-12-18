import { settingsBackupCard, bindSettingsBackup } from "./settings-backup.js";
import { bindSearchLanguageExample } from "./search-language.js";
import { t } from "./i18n.js";
import {
  $,
  api,
  badge,
  button,
  confirmAction,
  copy,
  dialog,
  errorMessage,
  esc,
  installCard,
  languageOptions,
  run,
  shell,
  toast,
} from "./shared.js";
import { connect } from "./auth.js";
export async function personal(token, { embedded = false, manifestUrl, onDeleted, onRefresh } = {}) {
  shell("personal");
  $("#main").innerHTML = `<p role="status">${t("Loading…")}</p>`;
  const data = await api("/settings", { token });
  if (manifestUrl) data.manifestUrl = manifestUrl;
  const refresh = onRefresh || (() => personal(token));
  const manifest = embedded ? `<section class="card"><h2>${t("Manifest URL")}</h2><input aria-label="${t("Manifest URL")}" readonly dir="ltr" value="${esc(data.manifestUrl)}">${button("Copy", "copy-manifest")}</section>` : installCard(data.manifestUrl);
  $("#main").innerHTML =
    `<div class="page-head"><div><div class="eyebrow">${embedded ? "StreamGram" : t("Personal account")}</div><h1>${esc(data.canEditName ? data.name || t("Account") : t("Account"))}</h1></div>${badge(data.telegramConnected ? "Connected" : "Reconnect needed", data.telegramConnected ? "" : "warn")}</div>${manifest}<section class="card"><h2>${t("Account preferences")}</h2><form id="preferences" style="margin-top:24px"><div class="grid">${data.canEditName && !embedded ? `<div class="field"><label for="name">${t("Display name")}</label><input id="name" maxlength="80" value="${esc(data.name)}" autocomplete="nickname"></div>` : ""}<div class="field"><label for="personal-language">${t("Search language")}</label><select id="personal-language" aria-describedby="personal-language-help personal-language-example">${languageOptions(data.personalLanguage || "", true)}</select><p class="hint" id="personal-language-help">${t("Sets the language for searching Telegram by movie and series titles for this account. Use instance default follows the server’s search language.")} ${t("English is always searched. Selecting another language adds searches in that language.")}</p><p class="hint" id="personal-language-example" aria-live="polite" hidden></p></div></div><button class="primary">${t("Save changes")}</button></form></section><section class="card"><details id="catalogs"><summary>${t("Channel and folder catalogs (optional)")}</summary><p>${t(embedded ? "Select Telegram channels and folders to add optional catalogs. Save catalogs to apply your selection." : "Select Telegram channels and folders to add them as catalogs in Stremio and browse their content. Click Save catalogs to apply your selection. This step is optional.")}</p>${button("Load folders and channels", "load-sources")}<p id="sources-status" role="status" class="hint"></p><div id="source-lists" class="grid"></div>${button("Save catalogs", "save-sources", "primary")}</details></section>${settingsBackupCard()}<section class="card"><h2>${t("Account controls")}</h2><p>${t("Reconnect using the same Telegram account. Your private link and preferences stay the same.")}</p><div class="actions">${button("Reconnect Telegram", "reconnect")}${button("Delete account", "delete-account", "danger")}</div></section>`;
  bindSearchLanguageExample("personal-language", data.instanceLanguage);
  bindSettingsBackup(token, refresh);
  $("#copy-manifest").onclick = () =>
    copy(data.manifestUrl, "Manifest copy to clipboard");
  $("#preferences").onsubmit = (e) => {
    e.preventDefault();
    run($("#preferences button"), async () => {
      if (data.canEditName && !embedded) {
        await api("/name", {
          method: "PUT", token, body: { name: $("#name").value },
        });
        $("h1").textContent = $("#name").value || t("Account");
      }
      await api("/settings", {
        method: "PUT",
        token,
        body: { language: $("#personal-language").value || null },
      });
      toast("Changes saved");
    });
  };
  $("#reconnect").onclick = () => connect({ token }, refresh);
  $("#delete-account").onclick = async () => {
    if (
      !(await confirmAction(
        "Delete this account?",
        "Its private links will stop working. This does not delete your Telegram account.",
      ))
    )
      return;
    return run($("#delete-account"), async () => {
      await api(`/auth/logout/${encodeURIComponent(token)}`, {
        method: "DELETE",
        token,
      });
      if (onDeleted) return onDeleted();
      $("#main").innerHTML =
        `<section class="card empty"><h1>${t("Account deleted")}</h1><p>${t("Your connection has been removed.")}</p></section>`;
    });
  };
  const PAGE_SIZE = 50;
  const makeChannelState = () => ({
    loaded: false,
    dirty: false,
    items: [],
    selected: new Set(),
    hasMore: false,
    nextOffset: 0,
    loadingMore: false,
    searching: false,
    query: "",
    timer: null,
    seq: 0,
  });
  const states = {
    folders: { loaded: false, dirty: false, items: [], selected: new Set() },
    channels: makeChannelState(),
    seriesChannels: makeChannelState(),
    liveChannels: makeChannelState(),
  };
  let customSeriesItems = [];
  const endpointFor = (type) =>
    type === "liveChannels"
      ? "live-channels"
      : type === "seriesChannels"
        ? "series-channels"
        : type;
  const searchInputFor = (type) =>
    type === "channels"
      ? "#channel-search"
      : type === "seriesChannels"
        ? "#series-channel-search"
        : type === "liveChannels"
          ? "#live-channel-search"
          : "";
  function parseKeywords(raw) {
    const seen = new Set();
    const list = [];
    String(raw || "")
      .split(/[,،]+/)
      .forEach((part) => {
        const trimmed = part.trim();
        if (!trimmed) return;
        const key = trimmed.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        list.push(trimmed);
      });
    return list;
  }
  function matchesChannelWords(item, query) {
    const tokens = query
      .replace(/[\u0591-\u05C7\u064B-\u065F]/g, "")
      .toLowerCase()
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (!tokens.length) return true;
    const textHaystack = `${item.title || ""} ${item.username ? `@${item.username} ${item.username}` : ""}`
      .replace(/[\u0591-\u05C7\u064B-\u065F]/g, "")
      .toLowerCase();
    const idStr = String(item.id || "").toLowerCase();
    return tokens.every(
      (word) =>
        textHaystack.includes(word) ||
        ((word.startsWith("-") || /^\d{4,}$/.test(word)) && idStr.includes(word)),
    );
  }
  function seriesStatusText(item) {
    if (item.scanStatus === "scanning" || item.scanStatus === "pending") return t("Scanning…");
    if (item.scanStatus === "error") return t("Scan failed");
    if (item.scanStatus === "ready") {
      const seasons = item.seasonCount || 0;
      const episodes = item.episodeCount || 0;
      return `${seasons} ${t("seasons")} · ${episodes} ${t("episodes")}`;
    }
    return "";
  }
  function seriesMetaText(item) {
    if (!item.isSelected) return "";
    return seriesStatusText(item);
  }
  function renderCustomSeries() {
    const root = $("#customSeries-list");
    if (!root) return;
    root.replaceChildren();
    if (!customSeriesItems.length) {
      const hint = document.createElement("p");
      hint.className = "hint custom-series-empty";
      hint.textContent = t(
        "Extract individual shows from channels that contain multiple series.",
      );
      root.append(hint);
      return;
    }
    customSeriesItems.forEach((item) => {
      const row = document.createElement("div");
      row.className = "source-row custom-series-row";

      const info = document.createElement("div");
      info.className = "custom-series-info";
      const titleEl = document.createElement("strong");
      titleEl.textContent = item.title;
      const metaEl = document.createElement("span");
      metaEl.className = "hint";
      const statusText = seriesStatusText(item);
      const parts = [
        item.channelTitle || item.channelId,
        Array.isArray(item.keywords) ? item.keywords.join(", ") : "",
        statusText,
      ].filter(Boolean);
      metaEl.textContent = parts.join(" · ");
      info.append(titleEl, metaEl);

      const actions = document.createElement("div");
      actions.className = "source-actions";

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "ghost rescan-btn";
      editBtn.textContent = t("Edit");
      editBtn.onclick = () => openCustomSeriesDialog(item);

      const rescanBtn = document.createElement("button");
      rescanBtn.type = "button";
      rescanBtn.className = "ghost rescan-btn";
      rescanBtn.textContent = t("Rescan");
      rescanBtn.onclick = () =>
        run(rescanBtn, async () => {
          const updated = await api(
            `/series-channels/custom/${encodeURIComponent(item.id)}/rescan`,
            { method: "POST", token },
          );
          item.scanStatus = "ready";
          item.seasonCount = updated.seasonCount;
          item.episodeCount = updated.episodeCount;
          item.videoCount = updated.videoCount;
          item.lastScannedAt = updated.lastScannedAt;
          item.truncated = updated.truncated;
          renderCustomSeries();
          toast("Series rescanned");
        });

      const deleteBtn = document.createElement("button");
      deleteBtn.type = "button";
      deleteBtn.className = "ghost rescan-btn danger-ghost";
      deleteBtn.textContent = t("Delete");
      deleteBtn.onclick = async () => {
        if (
          !(await confirmAction(
            "Delete this custom series?",
            "It will be removed from your Stremio Series Channels catalog.",
          ))
        )
          return;
        return run(deleteBtn, async () => {
          await api(
            `/series-channels/custom/${encodeURIComponent(item.id)}`,
            { method: "DELETE", token },
          );
          customSeriesItems = customSeriesItems.filter((cs) => cs.id !== item.id);
          renderCustomSeries();
          toast("Custom series deleted");
        });
      };

      actions.append(editBtn, rescanBtn, deleteBtn);
      row.append(info, actions);
      root.append(row);
    });
  }
  function openCustomSeriesDialog(initial = {}) {
    const isEdit = Boolean(initial.id);
    const channelPool = new Map();
    states.seriesChannels.items.forEach((ch) => {
      channelPool.set(String(ch.id), {
        id: String(ch.id),
        title: ch.title || String(ch.id),
        username: ch.username,
      });
    });
    customSeriesItems.forEach((cs) => {
      if (!channelPool.has(String(cs.channelId))) {
        channelPool.set(String(cs.channelId), {
          id: String(cs.channelId),
          title: cs.channelTitle || String(cs.channelId),
          username: cs.channelUsername,
        });
      }
    });
    if (initial.channelId && !channelPool.has(String(initial.channelId))) {
      channelPool.set(String(initial.channelId), {
        id: String(initial.channelId),
        title: initial.channelTitle || String(initial.channelId),
      });
    }

    const d = dialog(
      isEdit ? "Edit custom series" : "Add custom series",
      `<form id="cs-form"><div class="field"><label for="cs-channel">${t("Channel")}</label><input id="cs-channel-search" type="search" placeholder="${t("Search channels")}" autocomplete="off"><select id="cs-channel" required style="margin-top:8px"></select></div><div class="field"><label for="cs-title">${t("Display name")}</label><input id="cs-title" maxlength="120" required placeholder="${t("e.g. Series name")}" value="${esc(initial.title || "")}"></div><div class="field"><label for="cs-keywords">${t("Match keywords")}</label><input id="cs-keywords" required placeholder="${t("e.g. Hebrew title, English title")}" value="${esc(Array.isArray(initial.keywords) ? initial.keywords.join(", ") : "")}"><p class="hint">${t("Comma-separated words or titles to match in filenames or captions.")}</p></div><div id="cs-preview-result" class="preview-box" hidden aria-live="polite"></div><div class="actions"><button type="button" id="cs-preview">${t("Test / Preview")}</button><button type="submit" id="cs-save" class="primary">${t("Save")}</button><button type="button" id="cs-cancel" class="ghost">${t("Cancel")}</button></div></form>`,
    );

    const selectEl = $("#cs-channel", d);
    const searchEl = $("#cs-channel-search", d);
    const titleEl = $("#cs-title", d);
    const keywordsEl = $("#cs-keywords", d);
    const previewBox = $("#cs-preview-result", d);
    let selectedChannelId = initial.channelId ? String(initial.channelId) : "";
    let searchTimer = null;
    let searchSeq = 0;

    function populateChannelOptions(filterQuery = "") {
      const all = [...channelPool.values()];
      const filtered = filterQuery
        ? all.filter((ch) => matchesChannelWords(ch, filterQuery))
        : all;
      if (
        selectedChannelId &&
        channelPool.has(selectedChannelId) &&
        !filtered.some((ch) => ch.id === selectedChannelId)
      ) {
        filtered.unshift(channelPool.get(selectedChannelId));
      }
      selectEl.innerHTML = filtered
        .map((ch) => {
          const suffix = ch.username ? ` (@${ch.username})` : "";
          const sel = ch.id === selectedChannelId ? " selected" : "";
          return `<option value="${esc(ch.id)}"${sel}>${esc(ch.title)}${esc(suffix)}</option>`;
        })
        .join("");
      if (!selectedChannelId && filtered.length) {
        selectedChannelId = filtered[0].id;
      }
      if (selectedChannelId) selectEl.value = selectedChannelId;
    }

    populateChannelOptions();
    selectEl.onchange = () => {
      selectedChannelId = selectEl.value;
    };

    searchEl.oninput = () => {
      const q = searchEl.value.trim();
      populateChannelOptions(q);
      if (searchTimer && typeof clearTimeout === "function") clearTimeout(searchTimer);
      if (!q) return;
      if (typeof setTimeout === "function") {
        searchTimer = setTimeout(async () => {
          searchTimer = null;
          const seq = ++searchSeq;
          try {
            const res = await api(
              `/series-channels?limit=${PAGE_SIZE}&offset=0&q=${encodeURIComponent(q)}`,
              { token },
            );
            if (seq !== searchSeq) return;
            (Array.isArray(res?.channels) ? res.channels : []).forEach((ch) => {
              channelPool.set(String(ch.id), {
                id: String(ch.id),
                title: ch.title || String(ch.id),
                username: ch.username,
              });
            });
            populateChannelOptions(q);
          } catch {
            // Keep locally filtered channel options visible on transient errors.
          }
        }, 300);
      }
    };

    d.addEventListener("close", () => {
      if (searchTimer && typeof clearTimeout === "function") clearTimeout(searchTimer);
    });

    $("#cs-cancel", d).onclick = () => d.close();

    $("#cs-preview", d).onclick = () =>
      run(
        $("#cs-preview", d),
        async () => {
          const channelId = selectEl.value;
          const title = titleEl.value.trim();
          const keywords = parseKeywords(keywordsEl.value);
          if (!channelId || !keywords.length) {
            errorMessage(
              new Error(t("Select a channel and enter at least one keyword.")),
              d,
            );
            return;
          }
          const res = await api("/series-channels/custom/preview", {
            method: "POST",
            token,
            body: { channelId, ...(title ? { title } : {}), keywords },
          });
          previewBox.hidden = false;
          if (!res.episodeCount) {
            previewBox.innerHTML = `<p class="hint" style="margin:0">${t("No matching episodes found. Try different keywords.")}</p>`;
            return;
          }
          const samplesHtml = (Array.isArray(res.samples) ? res.samples : [])
            .map((sample) => {
              const primaryText = sample.caption || sample.fileName || sample.title || "";
              const extraFile =
                sample.caption && sample.fileName && sample.caption !== sample.fileName
                  ? ` · ${sample.fileName}`
                  : "";
              return `<li><code>${esc(sample.code)}</code><span>— ${esc(primaryText)}${esc(extraFile)}</span></li>`;
            })
            .join("");
          previewBox.innerHTML = `<p class="preview-summary">${res.seasonCount} ${t("seasons")} · ${res.episodeCount} ${t("episodes")}${res.truncated ? ` <span class="hint">(${t("Showing first 1000 matching videos.")})</span>` : ""}</p>${samplesHtml ? `<p class="hint" style="margin:0">${t("Sample matched episodes")}</p><ul class="preview-samples">${samplesHtml}</ul>` : ""}`;
        },
        d,
      );

    $("#cs-form", d).onsubmit = (e) => {
      e.preventDefault();
      return run(
        $("#cs-save", d),
        async () => {
          const channelId = selectEl.value;
          const title = titleEl.value.trim();
          const keywords = parseKeywords(keywordsEl.value);
          if (!channelId || !title || !keywords.length) {
            errorMessage(
              new Error(t("Enter a display name and at least one keyword.")),
              d,
            );
            return;
          }
          const res = await api(
            isEdit
              ? `/series-channels/custom/${encodeURIComponent(initial.id)}`
              : "/series-channels/custom",
            {
              method: isEdit ? "PUT" : "POST",
              token,
              body: { channelId, title, keywords },
            },
          );
          if (res?.series) {
            if (isEdit) {
              customSeriesItems = customSeriesItems.map((item) =>
                item.id === res.series.id ? res.series : item,
              );
            } else {
              customSeriesItems.push(res.series);
            }
          }
          renderCustomSeries();
          d.close();
          toast("Custom series saved");
        },
        d,
      );
    };
  }
  async function fetchChannelPage(type, { offset = 0, query = "", append = false } = {}) {
    const state = states[type];
    const seq = ++state.seq;
    if (append) {
      state.loadingMore = true;
    } else {
      state.searching = true;
    }
    renderList(type);
    try {
      const qs = `limit=${PAGE_SIZE}&offset=${offset}${query ? `&q=${encodeURIComponent(query)}` : ""}`;
      const res = await api(`/${endpointFor(type)}?${qs}`, { token });
      if (seq !== state.seq) return;
      const incoming = Array.isArray(res?.channels) ? res.channels : [];
      if (append) {
        const seen = new Set(state.items.map((item) => String(item.id)));
        incoming.forEach((item) => {
          const id = String(item.id);
          if (!seen.has(id)) {
            seen.add(id);
            state.items.push(item);
          }
        });
      } else {
        state.items = incoming;
      }
      state.hasMore = Boolean(res?.hasMore);
      state.nextOffset = typeof res?.nextOffset === "number" ? res.nextOffset : offset + incoming.length;
      state.query = query;
    } catch {
      // Keep current items visible on transient search/scroll errors.
    } finally {
      if (seq === state.seq) {
        state.loadingMore = false;
        state.searching = false;
        renderList(type);
      }
    }
  }
  $("#save-sources").disabled = true;
  function renderList(type) {
    const state = states[type],
      root = $(`#${type}-list`),
      searchSelector = searchInputFor(type),
      query = searchSelector ? $(searchSelector).value : "";
    const items = state.items.filter((i) => matchesChannelWords(i, query));
    root.replaceChildren();
    if (!items.length) {
      root.textContent = state.searching ? t("Searching Telegram…") : t("No items found");
      return;
    }
    items.forEach((item) => {
      const label = document.createElement("label");
      label.className = "check";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = state.selected.has(String(item.id));
      input.onchange = () => {
        input.checked
          ? state.selected.add(String(item.id))
          : state.selected.delete(String(item.id));
        state.dirty = true;
      };
      const text = document.createElement("span");
      const title = item.title || String(item.id);
      if (type === "liveChannels") {
        text.textContent = `${title} · ${item.username ? `@${item.username}` : item.id}`;
      } else if (type === "seriesChannels") {
        const meta = seriesMetaText(item);
        const identity = item.username ? `@${item.username}` : item.id;
        text.textContent = meta ? `${title} · ${meta}` : `${title} · ${identity}`;
      } else {
        text.textContent = title;
      }
      label.append(input, text);
      if (type === "seriesChannels") {
        const row = document.createElement("div");
        row.className = "source-row";
        const actions = document.createElement("div");
        actions.className = "source-actions";
        if (item.isSelected) {
          const rescan = document.createElement("button");
          rescan.type = "button";
          rescan.className = "ghost rescan-btn";
          rescan.textContent = t("Rescan");
          rescan.onclick = () =>
            run(rescan, async () => {
              const updated = await api(
                `/series-channels/${encodeURIComponent(item.id)}/rescan`,
                { method: "POST", token },
              );
              item.scanStatus = "ready";
              item.seasonCount = updated.seasonCount;
              item.episodeCount = updated.episodeCount;
              item.videoCount = updated.videoCount;
              item.lastScannedAt = updated.lastScannedAt;
              item.truncated = updated.truncated;
              renderList("seriesChannels");
              toast("Channel rescanned");
            });
          actions.append(rescan);
        }
        const extractBtn = document.createElement("button");
        extractBtn.type = "button";
        extractBtn.className = "ghost rescan-btn";
        extractBtn.textContent = `+ ${t("Custom series")}`;
        extractBtn.title = t("Extract a custom series from this channel");
        extractBtn.onclick = () =>
          openCustomSeriesDialog({ channelId: String(item.id), channelTitle: title });
        actions.append(extractBtn);
        row.append(label, actions);
        root.append(row);
      } else {
        root.append(label);
      }
    });
    if (state.searching || state.loadingMore) {
      const status = document.createElement("p");
      status.className = "hint";
      status.textContent = state.searching ? t("Searching Telegram…") : t("Loading more…");
      root.append(status);
    }
  }
  function bindChannelControls(type) {
    const searchSelector = searchInputFor(type);
    const listEl = $(`#${type}-list`);
    if (searchSelector) {
      $(searchSelector).oninput = () => {
        const state = states[type];
        const trimmed = $(searchSelector).value.trim();
        renderList(type);
        if (!state.loaded) return;
        if (state.timer && typeof clearTimeout === "function") clearTimeout(state.timer);
        // When all channels are already loaded locally (unfiltered & !hasMore), local filtering is complete.
        if (!state.hasMore && state.query === "") return;
        if (!state.hasMore && state.query === trimmed) return;
        if (typeof setTimeout === "function") {
          state.timer = setTimeout(() => {
            state.timer = null;
            void fetchChannelPage(type, { offset: 0, query: trimmed, append: false });
          }, 300);
        }
      };
    }
    listEl.onscroll = () => {
      const state = states[type];
      if (!state.loaded || !state.hasMore || state.loadingMore || state.searching) return;
      if (listEl.scrollTop + listEl.clientHeight >= listEl.scrollHeight - 80) {
        void fetchChannelPage(type, {
          offset: state.nextOffset,
          query: state.query,
          append: true,
        });
      }
    };
  }
  $("#load-sources").onclick = () =>
    run($("#load-sources"), async () => {
      if (!$("#folders-list"))
        $("#source-lists").innerHTML =
          `<section><h3 class="section-label">${t("Folders")}</h3><div id="folders-list" class="sources"></div></section><section><h3 class="section-label">${t("Channels")}</h3><label class="sr-only" for="channel-search">${t("Search channels")}</label><input id="channel-search" type="search" placeholder="${t("Search channels")}"><div id="channels-list" class="sources"></div></section><section><h3 class="section-label">${t("Series channels")}</h3><p class="hint">${t("Turn a Telegram channel into a custom Stremio series with automatic seasons and episodes. New channels scan in the background.")}</p><div class="series-custom-bar"><strong class="subsection-title">${t("Custom series from channels")}</strong><button type="button" id="add-custom-series" class="ghost rescan-btn">+ ${t("Add custom series")}</button></div><div id="customSeries-list" class="sources custom-series-list"></div><label class="sr-only" for="series-channel-search">${t("Search series channels")}</label><input id="series-channel-search" type="search" placeholder="${t("Search series channels")}"><div id="seriesChannels-list" class="sources"></div></section><section><h3 class="section-label">${t("Live TV channels")}</h3><p class="hint">${t("Select channels for native Telegram live broadcasts in Stremio and Nuvio. Offline channels stay visible. Playback supports H.264/AAC RTMP broadcasts.")}</p><label class="sr-only" for="live-channel-search">${t("Search live channels")}</label><input id="live-channel-search" type="search" placeholder="${t("Search live channels")}"><div id="liveChannels-list" class="sources"></div></section>`;
      const types = ["folders", "channels", "seriesChannels", "liveChannels"];
      const results = await Promise.allSettled(
        types.map((type) =>
          api(
            type === "folders"
              ? "/folders"
              : `/${endpointFor(type)}?limit=${PAGE_SIZE}&offset=0`,
            { token },
          ),
        ),
      );
      results.forEach((result, i) => {
        const type = types[i],
          state = states[type];
        if (result.status === "fulfilled") {
          const listKey = type === "folders" ? "folders" : "channels";
          state.items = Array.isArray(result.value?.[listKey]) ? result.value[listKey] : [];
          if (type !== "folders") {
            state.hasMore = Boolean(result.value?.hasMore);
            state.nextOffset =
              typeof result.value?.nextOffset === "number"
                ? result.value.nextOffset
                : state.items.length;
            state.query = "";
            state.loadingMore = false;
            state.searching = false;
            state.seq++;
          }
          if (type === "seriesChannels") {
            customSeriesItems = Array.isArray(result.value?.customSeries)
              ? result.value.customSeries
              : [];
          }
          if (!state.loaded || !state.dirty) {
            const initialSelected = Array.isArray(result.value?.selectedIds)
              ? result.value.selectedIds.map(String)
              : state.items.filter((v) => v.isSelected).map((v) => String(v.id));
            state.selected = new Set(initialSelected);
            state.loaded = true;
          }
          renderList(type);
          if (type === "seriesChannels") renderCustomSeries();
        } else if (!state.loaded)
          $(`#${type}-list`).textContent = t(
            "Could not load this list. Try again.",
          );
      });
      if ($("#add-custom-series")) {
        $("#add-custom-series").onclick = () => openCustomSeriesDialog();
      }
      bindChannelControls("channels");
      bindChannelControls("seriesChannels");
      bindChannelControls("liveChannels");
      $("#save-sources").disabled = !Object.values(states).some(
        (s) => s.loaded,
      );
      $("#sources-status").textContent = t(
        results.every((r) => r.status === "fulfilled")
          ? "Sources loaded"
          : "Could not load this list. Try again.",
      );
    });
  $("#save-sources").onclick = () =>
    run($("#save-sources"), async () => {
      let savedSeries = false;
      const results = await Promise.allSettled(
        Object.entries(states)
          .filter(([, state]) => state.loaded && state.dirty)
          .map(async ([type, state]) => {
            const selected = [...state.selected];
            await api(`/${endpointFor(type)}`, {
              method: "POST",
              token,
              body:
                type === "folders"
                  ? { folderIds: selected.map(Number) }
                  : { channelIds: selected },
            });
            if (selected.length === state.selected.size && selected.every(id => state.selected.has(id))) {
              state.dirty = false;
              if (type === "seriesChannels") {
                savedSeries = true;
                state.items.forEach((item) => {
                  const nowSelected = state.selected.has(String(item.id));
                  if (nowSelected && !item.isSelected) {
                    item.scanStatus = "scanning";
                    delete item.seasonCount;
                    delete item.episodeCount;
                  } else if (!nowSelected) {
                    delete item.scanStatus;
                    delete item.seasonCount;
                    delete item.episodeCount;
                  }
                  item.isSelected = nowSelected;
                });
              }
            }
          }),
      );
      const failure = results.find((r) => r.status === "rejected");
      if (failure) throw failure.reason;
      if (savedSeries) renderList("seriesChannels");
      toast("Catalogs saved");
    });
}
