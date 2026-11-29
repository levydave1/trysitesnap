function text(value) {
  return String(value ?? "").trim();
}

function lower(value) {
  return text(value).toLowerCase();
}

function items(payload) {
  if (Array.isArray(payload)) return payload;
  for (const key of ["items", "data", "accounts", "webhooks"]) {
    if (Array.isArray(payload?.[key])) return payload[key];
  }
  return [];
}

function accountEmail(account) {
  return lower(account?.email || account?.account || account?.username);
}

export async function readReplyMailboxSettings(data, config) {
  const tableId = config.system.settingsTableId;
  await data.ensureSystemTable(tableId, config.system.settingsTableName);
  const setting = await data.getSetting(tableId, config.instantlyReplies.settingKey);
  let enabled = [];
  try {
    const parsed = JSON.parse(text(setting?.fields?.["Enabled Mailboxes JSON"]) || "[]");
    if (Array.isArray(parsed)) enabled = parsed.map(lower).filter(Boolean);
  } catch {}
  return {
    enabled: [...new Set(enabled)],
    updatedAt: text(setting?.fields?.["Updated At"]),
    webhookId: text(setting?.fields?.["Webhook ID"])
  };
}

export async function saveReplyMailboxSettings(data, config, input = {}) {
  const selected = [...new Set((Array.isArray(input.mailboxes) ? input.mailboxes : []).map(lower).filter(Boolean))];
  if (selected.length > 25) throw new Error("Too many reply mailboxes selected");
  await data.ensureSystemTable(config.system.settingsTableId, config.system.settingsTableName);
  return data.setSetting(config.system.settingsTableId, config.instantlyReplies.settingKey, {
    "Enabled Mailboxes JSON": JSON.stringify(selected),
    "Webhook ID": text(input.webhookId),
    "Updated At": new Date().toISOString()
  });
}

export async function listReplyMailboxState(dependencies) {
  const [accountsPayload, webhooksPayload, settings] = await Promise.all([
    dependencies.instantly.listAccounts({ limit: 100 }),
    dependencies.instantly.listWebhooks({ limit: 100, event_type: "reply_received" }),
    readReplyMailboxSettings(dependencies.data, dependencies.config)
  ]);
  const accounts = items(accountsPayload).map((account) => ({
    id: text(account.id),
    email: accountEmail(account),
    status: Number(account.status) || 0,
    statusText: text(account.status_message || account.status_text),
    selected: settings.enabled.includes(accountEmail(account))
  })).filter((account) => account.email);
  const target = `https://trysitesnap.com${dependencies.config.instantlyReplies.webhookPath}`;
  const webhook = items(webhooksPayload).find((item) =>
    lower(item.event_type) === "reply_received" && text(item.target_hook_url) === target
  ) || null;
  return {
    accounts,
    enabled: settings.enabled,
    webhook: webhook ? {
      id: text(webhook.id),
      status: Number(webhook.status) || 0,
      target: text(webhook.target_hook_url),
      errorAt: text(webhook.timestamp_error)
    } : null
  };
}

export async function configureReplyMailboxes(dependencies, mailboxes) {
  const secret = text(process.env.INSTANTLY_WEBHOOK_SECRET);
  if (!secret) {
    const error = new Error("INSTANTLY_WEBHOOK_SECRET is not configured");
    error.code = "INSTANTLY_WEBHOOK_SECRET_MISSING";
    throw error;
  }
  const state = await listReplyMailboxState(dependencies);
  const available = new Set(state.accounts.map((account) => account.email));
  const selected = [...new Set((Array.isArray(mailboxes) ? mailboxes : []).map(lower).filter(Boolean))];
  if (selected.some((email) => !available.has(email))) {
    const error = new Error("One or more selected Instantly mailboxes do not exist");
    error.code = "INVALID_INSTANTLY_MAILBOX";
    throw error;
  }
  let webhook = state.webhook;
  if (selected.length && (!webhook || webhook.status !== 1)) {
    const created = await dependencies.instantly.createWebhook({
      target_hook_url: `https://trysitesnap.com${dependencies.config.instantlyReplies.webhookPath}`,
      name: "SiteSnap reply pipeline",
      event_type: "reply_received",
      headers: { Authorization: `Bearer ${secret}` }
    });
    webhook = {
      id: text(created.id),
      status: Number(created.status) || 1,
      target: text(created.target_hook_url),
      errorAt: text(created.timestamp_error)
    };
  }
  await saveReplyMailboxSettings(dependencies.data, dependencies.config, {
    mailboxes: selected,
    webhookId: webhook?.id || ""
  });
  return { success: true, enabled: selected, webhook };
}

export { accountEmail };
