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
  const roles = [
    ["channels", "📌", "Pin to catalog", "Pinned to catalog"],
    ["live-channels", "📺", "Live TV"],
    ["series-channels", "🎬", "Entire channel as series"],
  ];
  const customIcon = "🗂️";
  const filters = [
    ["all", "", "All"],
    ...roles,
    ["custom", customIcon, "Custom series"],
    ["folders", "📁", "Folders"],
  ];
  const legend = filters.map(([key, icon, action, label = action]) =>
    `<button type="button" id="filter-${key}" aria-controls="channel-panel folder-panel" aria-pressed="${key === "all"}" disabled>${icon ? `<span aria-hidden="true">${icon}</span>` : ""}${t(label)}</button>`,
  ).join("");
  const manifest = embedded ? `<section class="card"><h2>${t("Manifest URL")}</h2><input aria-label="${t("Manifest URL")}" readonly dir="ltr" value="${esc(data.manifestUrl)}">${button("Copy", "copy-manifest")}</section>` : installCard(data.manifestUrl);
  $("#main").innerHTML =
    `<div class="page-head"><div><div class="eyebrow">${embedded ? "StreamGram" : t("Personal account")}</div><h1>${esc(data.canEditName ? data.name || t("Account") : t("Account"))}</h1></div>${badge(data.telegramConnected ? "Connected" : "Reconnect needed", data.telegramConnected ? "" : "warn")}</div>${manifest}<section class="card"><h2>${t("Account preferences")}</h2><form id="preferences" style="margin-top:24px"><div class="grid">${data.canEditName && !embedded ? `<div class="field"><label for="name">${t("Display name")}</label><input id="name" maxlength="80" value="${esc(data.name)}" autocomplete="nickname"></div>` : ""}<div class="field"><label for="personal-language">${t("Search language")}</label><select id="personal-language" aria-describedby="personal-language-help personal-language-example">${languageOptions(data.personalLanguage || "", true)}</select><p class="hint" id="personal-language-help">${t("Sets the language for searching Telegram by movie and series titles for this account. Use instance default follows the server’s search language.")} ${t("English is always searched. Selecting another language adds searches in that language.")}</p><p class="hint" id="personal-language-example" aria-live="polite" hidden></p></div></div><div class="field" style="margin-top:16px"><label class="check" for="tag-assistant-enabled"><input id="tag-assistant-enabled" type="checkbox" ${data.tagAssistantEnabled !== false ? "checked" : ""} aria-describedby="tag-assistant-help">${t("Show file-matching instruction video in results")}</label><p class="hint" id="tag-assistant-help">${t("When disabled, hides the tag instruction video from stream results. Files already tagged in Telegram still appear.")}</p></div><button class="primary" style="margin-top:16px">${t("Save changes")}</button></form></section><section class="card"><details id="catalogs" open><summary id="catalog-heading">${t("Catalogs, Live TV, and Custom Series (optional)")}</summary>
    <p>${t("Choose Telegram channels and folders to browse their videos in your player. Open a channel to enable Live TV, turn the whole channel into a series, or create custom series by keyword.")}</p>
    <p class="hint">${t("Channel and folder changes save automatically.")}</p>
    <div class="channel-filters" role="group" aria-labelledby="catalog-heading">${legend}</div>
    <section id="channel-panel">
      <label class="sr-only" for="channel-search">${t("Search channels")}</label>
      <input type="search" id="channel-search" maxlength="120" placeholder="${t("Search joined channels")}" disabled>
      <h3 class="section-label" id="channel-heading">${t("Selected channels")}</h3>
      <div id="channels-list" class="sources"></div>
      <p class="hint" role="status" id="channel-status"></p>
      <button id="more-channels" hidden>${t("Load more")}</button>
    </section>
    <section id="folder-panel">
      <h3 class="section-label">${t("Folders")}</h3>
      <div id="folders-list" class="sources"></div>
      <p class="hint" role="status" id="folder-status"></p>
    </section></details></section>${settingsBackupCard()}<section class="card"><h2>${t("Account controls")}</h2><p>${t("Reconnect using the same Telegram account. Your private link and preferences stay the same.")}</p><div class="actions">${button("Reconnect Telegram", "reconnect")}${button("Delete account", "delete-account", "danger")}</div></section>`;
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
        body: {
          language: $("#personal-language").value || null,
          tagAssistantEnabled: $("#tag-assistant-enabled").checked,
        },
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
  const catalogs = $("#catalogs");
  const search = $("#channel-search", catalogs);
  const list = $("#channels-list", catalogs);
  const more = $("#more-channels", catalogs);
  const status = $("#channel-status", catalogs);
  const folderStatus = $("#folder-status", catalogs);
  const channels = new Map();
  const selections = {};
  let customSeriesItems = [];
  let menu = null;
  let activeId = null;
  let results = [];
  let query = "";
  let activeFilter = "all";
  let timer, nextOffset, searchVersion = 0;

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
  function renderCustomSeries(changed = true) {
    if (changed) renderChannels();
    if (!menu) return;
    const root = $("#customSeries-list", menu);
    root.replaceChildren();
    customSeriesItems.filter(item => item.channelId === activeId).forEach((item) => {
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
        Array.isArray(item.keywords) ? item.keywords.join(", ") : "",
        statusText,
      ].filter(Boolean);
      metaEl.textContent = parts.join(" · ");
      info.append(titleEl, metaEl);

      const actions = document.createElement("div");
      actions.className = "source-actions";
      actions.hidden = true;
      const options = document.createElement("button");
      options.className = "ghost series-options";
      options.textContent = "⋮";
      options.ariaLabel = t("Menu") + " · " + item.title;
      options.ariaExpanded = "false";
      options.onclick = () => {
        actions.hidden = !actions.hidden;
        options.ariaExpanded = String(!actions.hidden);
      };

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
          if (menu) $("#role-status", menu).textContent = t("Series rescanned");
        }, menu);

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
          if (menu) $("#role-status", menu).textContent = t("Custom series deleted");
        }, menu);
      };

      actions.append(editBtn, rescanBtn, deleteBtn);
      row.append(info, options, actions);
      root.append(row);
    });
  }
  function openCustomSeriesDialog(initial = {}) {
    const isEdit = Boolean(initial.id);
    const channelId = initial.channelId;
    const d = dialog(
      isEdit ? "Edit custom series" : "Add custom series",
      `<form id="cs-form"><div class="field"><strong>${esc(initial.channelTitle || channelId)}</strong></div><div class="field"><label for="cs-title">${t("Display name")}</label><input id="cs-title" maxlength="120" required placeholder="${t("e.g. Series name")}" value="${esc(initial.title || "")}"></div><div class="field"><label for="cs-keywords">${t("Match keywords")}</label><input id="cs-keywords" required placeholder="${t("e.g. Hebrew title, English title")}" value="${esc(Array.isArray(initial.keywords) ? initial.keywords.join(", ") : "")}"><p class="hint">${t("Comma-separated words or titles to match in filenames or captions.")}</p></div><div id="cs-preview-result" class="preview-box" hidden aria-live="polite"></div><div class="actions"><button type="button" id="cs-preview">${t("Test / Preview")}</button><button type="submit" id="cs-save" class="primary">${t("Save")}</button><button type="button" id="cs-cancel" class="ghost">${t("Cancel")}</button></div></form>`,
    );

    const titleEl = $("#cs-title", d);
    const keywordsEl = $("#cs-keywords", d);
    const previewBox = $("#cs-preview-result", d);
    $("#cs-cancel", d).onclick = () => d.close();

    $("#cs-preview", d).onclick = () =>
      run(
        $("#cs-preview", d),
        async () => {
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
          if (menu) $("#role-status", menu).textContent = t("Custom series saved");
        },
        d,
      );
    };
  }

  function bindFilters() {
    for (const [key] of filters) {
      const control = $("#filter-" + key, catalogs);
      control.disabled = false;
      control.onclick = () => {
        if (activeFilter === key) return;
        $("#filter-" + activeFilter, catalogs).ariaPressed = "false";
        activeFilter = key;
        control.ariaPressed = "true";
        $("#channel-panel", catalogs).hidden = key === "folders";
        $("#folder-panel", catalogs).hidden = key !== "all" && key !== "folders";
        if (key === "folders" || !selections.channels) return;
        list.scrollTop = 0;
        renderChannels();
      };
    }
  }

  function renderChannels() {
    const rows = [];
    const counts = new Map();
    for (const { channelId } of customSeriesItems) {
      counts.set(channelId, (counts.get(channelId) || 0) + 1);
    }
    const ids = query ? results : new Set([
      ...selections.channels, ...selections["live-channels"],
      ...selections["series-channels"], ...counts.keys(),
    ]);
    for (const id of ids) {
      const channel = channels.get(id);
      const badges = roles.filter(([key]) => selections[key].has(id));
      const count = counts.get(id);
      if (count) badges.push(["custom", customIcon + " " + count, "Custom series"]);
      if (activeFilter !== "all" && !badges.some(([key]) => key === activeFilter)) continue;
      const row = document.createElement("button");
      row.className = "channel-row ghost";
      const identity = channel.username ? "@" + channel.username : id;
      row.innerHTML = `<span class="channel-name">${esc(channel.title)}<small>${esc(identity)}</small></span>`;
      for (const [key, icon, action, label = action] of badges) {
        const badge = document.createElement("span");
        badge.title = key === "custom" ? t("Number of custom series") + " (" + count + ")" : t(label);
        badge.innerHTML = `<span aria-hidden="true">${icon}</span><span class="sr-only">${badge.title}</span>`;
        row.append(badge);
      }
      row.onclick = () => openChannel(channel);
      row.ariaHasPopup = "dialog";
      rows.push(row);
    }
    list.replaceChildren(...rows);
    status.textContent = rows.length ? "" : t("No items found");
  }

  // Each endpoint replaces a complete selection. Apply one change at a time
  // against the last successful save, even when switching between channels.
  let saves = Promise.resolve();
  const pending = new Map();
  function toggle(key, id, label) {
    const row = document.createElement("label");
    row.className = "check";
    const input = document.createElement("input");
    input.type = "checkbox";
    const target = key + ":" + id;
    input.checked = pending.get(target) ?? selections[key].has(id);
    input.disabled = pending.has(target);
    input.onchange = () => {
      const checked = input.checked;
      pending.set(target, checked);
      input.disabled = true;
      saves = saves.then(async () => {
        const updated = new Set(selections[key]);
        if (checked) updated.add(id);
        else updated.delete(id);
        let message;
        try {
          const body = key === "folders" ? { folderIds: [...updated] } : { channelIds: [...updated] };
          await api("/" + key, { method: "POST", token, body });
          selections[key] = updated;
          if (key === "series-channels") channels.get(id).scanStatus = checked ? "pending" : null;
          message = t("Changes saved");
        } catch (err) {
          message = t(err.message);
        }
        pending.delete(target);
        input.disabled = false;
        input.checked = selections[key].has(id);
        if (key === "folders") {
          folderStatus.textContent = message;
        } else {
          renderChannels();
          if (menu && activeId === id) {
            renderRoles();
            $("#role-status", menu).textContent = message;
          } else {
            toast(message);
          }
        }
      });
      return saves;
    };
    const text = document.createElement("span");
    text.textContent = label;
    row.append(input, text);
    return row;
  }

  function renderRoles() {
    const root = $("#channel-roles", menu);
    root.replaceChildren();
    for (const [key, icon, label] of roles) {
      if (key === "live-channels" && !/^-100[1-9]\d*$/.test(activeId)) continue;
      root.append(toggle(key, activeId, icon + " " + t(label)));
    }
    if (!selections["series-channels"].has(activeId)) return;
    const channel = channels.get(activeId);
    const scan = document.createElement("button");
    scan.className = "rescan-btn";
    scan.textContent = t("Rescan");
    scan.onclick = () => run(scan, async () => {
      const updated = await api(`/series-channels/${encodeURIComponent(channel.id)}/rescan`, { method: "POST", token });
      channel.scanStatus = "ready";
      channel.seasonCount = updated.seasonCount;
      channel.episodeCount = updated.episodeCount;
      if (menu && activeId === channel.id) renderRoles();
    }, menu);
    const meta = document.createElement("span");
    meta.className = "hint";
    meta.textContent = seriesStatusText(channel);
    root.append(meta, scan);
  }

  function openChannel(channel) {
    activeId = channel.id;
    menu = dialog("Channel", `
      <div id="channel-roles" class="sources"></div>
      <p role="status" id="role-status" class="hint"></p>
      <h3 class="section-label">${customIcon} ${t("Custom series")}</h3>
      <div id="customSeries-list" class="sources custom-series-list"></div>
      ${button("Add custom series", "add-custom-series", "ghost")}`);
    $("h2", menu).textContent = channel.title;
    const current = menu;
    current.addEventListener("close", () => {
      if (menu !== current) return;
      menu = null;
      activeId = null;
    });
    $("#add-custom-series", menu).onclick = () =>
      openCustomSeriesDialog({ channelId: channel.id, channelTitle: channel.title });
    renderRoles();
    renderCustomSeries(false);
  }

  async function searchPage(offset, version) {
    if (!query || version !== searchVersion) return;
    more.hidden = true;
    status.textContent = t("Searching Telegram…");
    try {
      const page = await api(`/channels?limit=50&offset=${offset}&q=${encodeURIComponent(query)}`, { token });
      if (version !== searchVersion) return;
      for (const item of page.channels) {
        // Positive IDs represent Saved Messages, not joined channels.
        if (!item.id.startsWith("-")) continue;
        channels.set(item.id, { ...channels.get(item.id), ...item });
        results.push(item.id);
      }
      nextOffset = page.nextOffset;
      more.hidden = !page.hasMore;
      renderChannels();
    } catch (err) {
      if (version !== searchVersion) return;
      status.textContent = t(err.message);
      nextOffset = offset;
      more.hidden = false;
      more.textContent = t("Retry");
    }
  }

  more.onclick = () => {
    more.textContent = t("Load more");
    return searchPage(nextOffset, searchVersion);
  };
  search.oninput = () => {
    clearTimeout(timer);
    const version = ++searchVersion;
    query = search.value.trim();
    results = [];
    more.hidden = true;
    more.textContent = t("Load more");
    $("#channel-heading", catalogs).textContent = query ? t("Channels") : t("Selected channels");
    list.scrollTop = 0;
    if (!query) return renderChannels();
    list.replaceChildren();
    status.textContent = t("Searching Telegram…");
    timer = setTimeout(() => searchPage(0, version), 300);
  };

  async function loadChannels() {
    const saved = await api("/series-channels/selected", { token });
    selections.channels = new Set(saved.pinnedIds);
    selections["live-channels"] = new Set(saved.liveIds);
    selections["series-channels"] = new Set(saved.seriesIds);
    customSeriesItems = saved.customSeries;
    for (const channel of saved.channels) channels.set(channel.id, channel);
    renderChannels();
    search.disabled = false;
  }

  async function loadFolders() {
    const { folders } = await api("/folders", { token });
    selections.folders = new Set(folders.filter(item => item.isSelected).map(item => item.id));
    $("#folders-list", catalogs).replaceChildren(...folders.map(item =>
      toggle("folders", item.id, item.title),
    ));
    folderStatus.textContent = folders.length ? "" : t("No items found");
  }

  const loaded = new Set();
  async function loadOnce(load, feedback) {
    if (loaded.has(load)) return;
    loaded.add(load);
    feedback.textContent = t("Loading…");
    try {
      await load();
    } catch (err) {
      loaded.delete(load);
      feedback.textContent = t(err.message);
    }
  }
  catalogs.ontoggle = () => {
    if (!catalogs.open) {
      if (query) {
        search.value = "";
        search.oninput();
      }
      return;
    }
    bindFilters();
    return Promise.all([
      loadOnce(loadChannels, status),
      loadOnce(loadFolders, folderStatus),
    ]);
  };
}
