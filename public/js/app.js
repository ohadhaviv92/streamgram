import { embedded } from "./embedded.js";
import { passwordReset } from "./password-reset.js";
import { t, applyLanguage } from "./i18n.js";
import { $, api, button, errorMessage, shell } from "./shared.js";
import { personal } from "./personal.js";
import { admin } from "./admin.js";
import { setup, invitation } from "./setup.js";
applyLanguage();
async function start() {
  const params = new URLSearchParams(location.search);
  if (location.hash.startsWith("#reset-password=")) {
    const token = location.hash.slice("#reset-password=".length);
    history.replaceState(null, "", location.pathname + location.search);
    return passwordReset(token);
  }
  const mode = await api("/setup/status");
  if (mode.embedded) return embedded();
  // Personal context takes precedence over the existing admin session.
  if (params.has("token") || params.get("action") === "settings") {
    if (!params.get("token")) throw new Error("Missing personal account link");
    return personal(params.get("token"));
  }
  if (params.has("invite")) return invitation(params.get("invite"));
  return mode.managementInitialized ? admin() : setup();
}
start().catch((error) => {
  shell();
  $("#main").innerHTML =
    `<section class="card"><h1>${t("Unable to open this page")}</h1><div id="page-error" style="margin-top:24px"></div>${button("Retry", "retry")}</section>`;
  errorMessage(error, $("#page-error"));
  $("#retry").onclick = () => location.reload();
});
