import { language, t } from "./i18n.js";
import { $, api, button, dialog, esc, run, toast } from "./shared.js";

const statuses = {
  missing: "No settings backup found.",
  invalid: "The settings backup is invalid.",
  unsupported: "This backup requires a newer version of StreamGram.",
  oversized: "The settings backup exceeds 1 MiB.",
  "identity-mismatch": "This backup belongs to another Telegram account.",
};

function description(preview) {
  if (!preview.available) return esc(t(statuses[preview.status] || "Unable to check settings backup. Try again."));
  const counts = preview.counts;
  const languageLabels = { en: "English", he: "Hebrew", ru: "Russian", ar: "Arabic", es: "Spanish" };
  const savedLanguage = preview.language === undefined ? "" : `<br>${esc(t("Search language"))}: ${esc(t(
    preview.language === null ? "Use instance default" : languageLabels[preview.language] || preview.language,
  ))}`;
  return `${esc(t("Backup saved"))}: ${esc(new Date(preview.createdAt).toLocaleString(language))}${savedLanguage}<br>${[
    ["Folders", counts.folders], ["Channels", counts.channels], ["Live TV", counts.liveChannels],
    ["Series channels", counts.seriesChannels], ["Custom series", counts.customSeries],
  ].map(([label, count]) => `${esc(t(label))}: ${count}`).join(" · ")}`;
}

export function settingsBackupCard() {
  return `<section class="card" id="settings-backup"><h2>${t("Telegram settings backup")}</h2><p>${t("Manually save your saved preferences to Telegram Saved Messages. Save changes first. Telegram login credentials are excluded. Back up again after changing settings.")}</p><p id="backup-status" role="status">${t("Loading…")}</p><div class="actions">${button("Back up settings", "backup-save")}${button("Restore settings", "backup-restore")}${button("Check again", "backup-check")}</div></section>`;
}

export function bindSettingsBackup(token, onRestored) {
  const card = $("#settings-backup");
  const status = $("#backup-status", card);
  const restore = $("#backup-restore", card);
  restore.disabled = true;
  async function check() {
    try {
      const preview = await api("/settings/backup", { token });
      if (!card.isConnected) return;
      status.innerHTML = description(preview);
      restore.disabled = !preview.available;
    } catch {
      if (!card.isConnected) return;
      status.textContent = t("Unable to check settings backup. Try again.");
      restore.disabled = true;
    }
  }
  $("#backup-check", card).onclick = () => run($("#backup-check", card), check, card);
  $("#backup-save", card).onclick = () => run($("#backup-save", card), async () => {
    try {
      const preview = await api("/settings/backup", { method: "POST", token });
      if (!card.isConnected) return;
      status.innerHTML = description(preview);
      restore.disabled = false;
      toast("Settings backed up");
    } catch {
      if (!card.isConnected) return;
      status.textContent = t("Unable to back up settings. Try again.");
    }
  }, card);
  restore.onclick = () => run(restore, async () => {
    if (await offerSettingsRestore(token)) await onRestored();
  }, card);
  void check();
}

/** Shared by personal controls and all successful phone/QR connection flows. */
export function offerSettingsRestore(token, { afterLogin = false } = {}) {
  return new Promise((resolve) => {
    const d = dialog("Restore settings", `<p id="restore-preview" role="status">${t("Loading…")}</p><p>${t("Restoring replaces your current account preferences, including empty selections. Your Telegram connection and private link stay the same.")}</p><div class="actions">${button(afterLogin ? "Skip" : "Cancel", "restore-skip")}${button("Restore settings", "restore-confirm", "primary")}</div>`);
    const status = $("#restore-preview", d);
    const action = $("#restore-confirm", d);
    const skip = $("#restore-skip", d);
    const close = $(".close", d);
    let preview, restored = false, restoring = false;
    action.disabled = true;
    skip.onclick = () => d.close();
    d.addEventListener("cancel", (event) => { if (restoring) event.preventDefault(); });
    d.addEventListener("close", () => resolve(restored), { once: true });
    async function load() {
      action.disabled = true;
      preview = undefined;
      status.textContent = t("Loading…");
      try {
        const result = await api("/settings/backup", { token });
        if (!d.open) return;
        if (afterLogin && result.status === "missing") { d.close(); return; }
        status.innerHTML = description(result);
        if (result.available) preview = result;
        action.textContent = t(result.available ? "Restore settings" : "Retry");
      } catch {
        if (!d.open) return;
        status.textContent = t("Unable to check settings backup. Try again.");
        action.textContent = t("Retry");
      } finally {
        action.disabled = false;
      }
    }
    action.onclick = async () => {
      if (!preview) { await load(); return; }
      restoring = true;
      action.disabled = skip.disabled = close.disabled = true;
      try {
        await api("/settings/backup/restore", { method: "POST", token, body: {
          messageId: preview.messageId, contentHash: preview.contentHash,
        } });
        restored = true;
        toast("Settings restored");
        d.close();
      } catch (error) {
        preview = undefined;
        status.textContent = t(error.status === 409
          ? "Settings backup changed. Check again before restoring."
          : "Unable to restore settings. Retry or continue without restoring.");
        action.textContent = t("Retry");
      } finally {
        restoring = false;
        action.disabled = skip.disabled = close.disabled = false;
      }
    };
    void load();
  });
}
