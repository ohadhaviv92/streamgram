import { $, api, button, run, shell } from "./shared.js";
import { t } from "./i18n.js";
import { connect } from "./auth.js";
import { personal } from "./personal.js";
import { credentialFields, credentialValues, protectionFields, bindProtection } from "./settings.js";
import { bindSearchLanguageExample } from "./search-language.js";

export async function embedded() {
  shell();
  $("#main").innerHTML = `<p role="status">${t("Loading…")}</p>`;
  const state = await api("/setup/status");
  if (!state.managementInitialized) {
    await api("/setup/initialize", { method: "POST", body: { adminProtection: false } });
  } else {
    const session = await api("/admin/session");
    if (!session.authenticated) return login();
    await api("/admin/session", { method: "POST" });
  }
  const config = await api("/setup/admin-status");
  if (!config.apiIdConfigured || !config.apiHashConfigured || !config.tmdbConfigured) return credentials(config);
  const addon = await api("/embedded/addon");
  if (addon.status === "selection-required" || addon.status === "account-unavailable") {
    $("#main").innerHTML = `<section class="card"><h1>${t("Account selection required")}</h1><p>${t("Set STREAMGRAM_ADDON_ACCOUNT_TOKEN to an available account token and restart the host app.")}</p></section>`;
    appendConfiguration(config);
    return;
  }
  if (!addon.manifestUrl) return telegram(config);
  const token = decodeURIComponent(new URL(addon.manifestUrl).pathname.split("/").at(-2));
  const status = await api("/telegram-status", { token });
  if (!status.isConnected) return telegram(config, token);
  await personal(token, { embedded: true, manifestUrl: addon.manifestUrl, onDeleted: embedded, onRefresh: embedded });
  appendConfiguration(config);
}

function login() {
  $("#main").innerHTML = `<section class="card login"><h1>${t("Sign in")}</h1><form id="embedded-login"><div class="field"><label for="admin-password">${t("Admin password")}</label><input id="admin-password" type="password" autocomplete="current-password" required></div><button class="primary">${t("Continue")}</button></form></section>`;
  $("#embedded-login").onsubmit = (event) => {
    event.preventDefault();
    run($("#embedded-login button"), async () => {
      await api("/admin/login", { method: "POST", body: { password: $("#admin-password").value } });
      await embedded();
    });
  };
}

function credentials(config) {
  $("#main").innerHTML = `<section class="card"><h1>${t("Set up your instance")}</h1><form id="embedded-credentials">${credentialFields({ ...config, credentialVisibility: {
    apiId: !config.apiIdConfigured,
    apiHash: !config.apiHashConfigured,
    tmdbBearerToken: !config.tmdbConfigured,
  } }, { embedded: true })}<button class="primary">${t("Save & continue")}</button></form></section>`;
  bindSearchLanguageExample("default-language");
  $("#embedded-credentials").onsubmit = (event) => {
    event.preventDefault();
    run($("#embedded-credentials button"), async () => {
      await api("/setup/config", { method: "POST", body: credentialValues() });
      await embedded();
    });
  };
}

function telegram(config, token) {
  $("#main").innerHTML = `<section class="card"><h1>${t("Connect Telegram")}</h1>${button(token ? "Reconnect Telegram" : "Connect Telegram", "embedded-connect", "primary")}</section>`;
  $("#embedded-connect").onclick = () => connect(token ? { token } : {}, embedded);
  appendConfiguration(config);
}

function appendConfiguration(config) {
  $("#main").insertAdjacentHTML("beforeend", `<section class="card"><details><summary>${t("Configuration")}</summary><form id="embedded-configuration">${credentialFields(config, { embedded: true })}${protectionFields(config)}<button class="primary">${t("Save changes")}</button></form></details></section>`);
  bindSearchLanguageExample("default-language");
  bindProtection(config.adminPasswordConfigured);
  $("#embedded-configuration").onsubmit = (event) => {
    event.preventDefault();
    run($("#embedded-configuration button"), async () => {
      await api("/setup/config", { method: "POST", body: { ...credentialValues(), adminProtection: $("#protection").checked, ...($("#admin-password").value ? { adminPassword: $("#admin-password").value } : {}) } });
      await embedded();
    });
  };
}
