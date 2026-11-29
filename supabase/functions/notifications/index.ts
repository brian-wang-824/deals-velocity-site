import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";
import {
  acceptedDeliveryValues,
  assertDeliveryStatusPersisted,
  classifyPushError,
  DEFAULT_VELOCITY_THRESHOLDS,
  DELIVERY_STATUS,
  MAX_PUSH_PAYLOAD_BYTES,
  MAX_PROCESS_REQUEST_BYTES,
  payloadByteLength,
  readBoundedJsonRequest,
  normalizeThresholds,
  PUSH_DELIVERY_OPTIONS,
  processNotificationSnapshot,
  validNotificationSnapshot,
  validPushSubscription,
  validateRemoteRadarEnvelope,
  validateVelocityThresholds,
  velocityObservation,
} from "./logic.mjs";

const cors = {
  "Access-Control-Allow-Origin": Deno.env.get("SITE_ORIGIN") || "*",
  "Access-Control-Allow-Headers": "content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
}

function thresholds(value: unknown): string[] {
  return normalizeThresholds(value);
}

function validCredentialTypes(body: any): boolean {
  return [body.installationId, body.managementSecret].every((value) =>
    value === undefined || value === null || typeof value === "string"
  );
}

async function validEncryptionPublicKey(encodedKey: string): Promise<boolean> {
  const rawKey = Uint8Array.from(atob(encodedKey.replace(/-/g, "+").replace(/_/g, "/")),
    (character) => character.charCodeAt(0));
  try {
    await crypto.subtle.importKey("raw", rawKey, { name: "ECDH", namedCurve: "P-256" }, false, []);
    return true;
  } catch (error) {
    if ((error as any)?.name === "DataError") return false;
    throw error;
  }
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function authenticate(installationId: string, managementSecret: string) {
  if (!installationId || !managementSecret) return null;
  const { data, error } = await supabase.from("push_subscriptions").select("*")
    .eq("installation_id", installationId).maybeSingle();
  if (error?.code === "22P02") return null;
  if (error) throw error;
  if (!data || data.management_secret_hash !== await sha256(managementSecret)) return null;
  return data;
}

async function installationExists(installationId: string): Promise<boolean> {
  if (!installationId) return false;
  const { data, error } = await supabase.from("push_subscriptions").select("id")
    .eq("installation_id", installationId).maybeSingle();
  if (error?.code === "22P02") return false;
  if (error) throw error;
  return Boolean(data);
}

async function subscribe(req: Request, body: any) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return response({ ok: false, error: "Request body must be an object." }, 400);
  }
  if (!validCredentialTypes(body)) {
    return response({ error: "Invalid installation credentials.", code: "invalid_installation_credentials" }, 400);
  }
  const selected = thresholds(body.thresholds);
  const velocityWasProvided = Object.prototype.hasOwnProperty.call(body, "velocityThresholds");
  let requestedVelocityThresholds: any = null;
  if (velocityWasProvided) {
    try {
      requestedVelocityThresholds = validateVelocityThresholds(body.velocityThresholds);
    } catch (_error) {
      return response({ error: "Invalid velocity thresholds.", code: "invalid_velocity_thresholds" }, 400);
    }
  }
  const radarWasProvided = Object.prototype.hasOwnProperty.call(body, "radarRules");
  let requestedRadarRules: any = null;
  if (radarWasProvided) {
    try {
      requestedRadarRules = validateRemoteRadarEnvelope(body.radarRules);
    } catch (error) {
      return response({
        error: "Invalid Keep Tabs rules.",
        code: (error as any)?.code || "invalid_radar_rules",
      }, 400);
    }
  }
  const subscription = body.subscription;
  if (!validPushSubscription(subscription)) {
    return response({ error: "Invalid push subscription." }, 400);
  }
  if (!await validEncryptionPublicKey(subscription.keys.p256dh)) {
    return response({ error: "Invalid push subscription." }, 400);
  }

  let installationId = body.installationId as string | null;
  let managementSecret = body.managementSecret as string | null;
  let existing = installationId && managementSecret
    ? await authenticate(installationId, managementSecret) : null;
  if (installationId && !existing) {
    const stale = !await installationExists(installationId);
    return response({
      error: stale ? "This notification installation is no longer registered." : "Invalid installation credentials.",
      code: stale ? "stale_installation" : "invalid_installation_credentials",
    }, 401);
  }
  const radarRules = radarWasProvided
    ? requestedRadarRules
    : existing?.radar_rules || { version: 1, rules: [] };
  const velocityThresholds = velocityWasProvided ? requestedVelocityThresholds : existing?.velocity_thresholds || null;
  if (!selected.length && !radarRules.rules.length) {
    return response({ error: "Select at least one threshold or Keep Tabs rule." }, 400);
  }
  let newSecret: string | null = null;
  if (!existing) {
    installationId = crypto.randomUUID();
    managementSecret = randomSecret();
    newSecret = managementSecret;
  }

  const record = {
    installation_id: installationId,
    management_secret_hash: await sha256(managementSecret!),
    endpoint: subscription.endpoint,
    p256dh: subscription.keys.p256dh,
    auth: subscription.keys.auth,
    expiration_time: subscription.expirationTime,
    thresholds: selected,
    radar_rules: radarRules,
    velocity_thresholds: velocityThresholds,
    enabled: true,
    user_agent: req.headers.get("user-agent"),
    updated_at: new Date().toISOString(),
    last_seen_at: new Date().toISOString(),
  };
  const query = existing
    ? supabase.from("push_subscriptions").update(record).eq("id", existing.id)
    : supabase.from("push_subscriptions").insert(record);
  const { error } = await query;
  if (error) {
    if (error.code === "23505") {
      return response({ error: "This push endpoint is already registered.", code: "endpoint_in_use" }, 409);
    }
    // Database details can echo the rejected row, including private Radar
    // criteria. Keep operational logging to the provider's stable error code.
    console.error("Could not save push subscription", { code: error.code });
    if (error.code === "23514" && String(error.message || "").includes("valid_radar_rules")) {
      return response({ error: "Invalid Keep Tabs rules.", code: "invalid_radar_rules" }, 400);
    }
    if (error.code === "23514" && String(error.message || "").includes("valid_velocity_thresholds")) {
      return response({ error: "Invalid velocity thresholds.", code: "invalid_velocity_thresholds" }, 400);
    }
    return response({ error: "Could not save subscription." }, 500);
  }
  return response({ installationId, managementSecret: newSecret,
    velocityThresholds: velocityThresholds || DEFAULT_VELOCITY_THRESHOLDS });
}

async function disable(body: any) {
  if (!validCredentialTypes(body)) {
    return response({ error: "Invalid installation credentials.", code: "invalid_installation_credentials" }, 400);
  }
  const existing = await authenticate(body.installationId, body.managementSecret);
  if (!existing) {
    if (body.installationId && !await installationExists(body.installationId)) {
      return response({ ok: true, alreadyDisabled: true });
    }
    return response({ error: "Invalid installation credentials.", code: "invalid_installation_credentials" }, 401);
  }
  const { error } = await supabase.from("push_subscriptions").delete().eq("id", existing.id);
  if (error) {
    console.error("Could not disable push subscription", { code: error.code });
    return response({ error: "Could not disable subscription." }, 500);
  }
  return response({ ok: true });
}

async function markDelivery(delivery: any, values: Record<string, unknown>) {
  const result = await supabase.from("notification_deliveries")
    .update({
      ...values,
      processing_started_at: null,
      claim_token: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", delivery.delivery_id)
    .eq("status", "processing")
    .eq("claim_token", delivery.claim_token)
    .select("id")
    .maybeSingle();
  try {
    assertDeliveryStatusPersisted(result);
  } catch (error) {
    console.error("Could not persist notification delivery status", {
      deliveryId: delivery.delivery_id,
      subscriptionId: delivery.subscription_id,
      threadId: delivery.thread_id,
      velocityLabel: delivery.velocity_label,
      status: values.status,
      code: result.error?.code,
      message: result.error?.message,
    });
    throw error;
  }
}

async function sendDelivery(delivery: any): Promise<boolean> {
  let pushError: any = null;
  if (!validPushSubscription({ endpoint: delivery.endpoint, keys: { p256dh: delivery.p256dh, auth: delivery.auth } })) {
    await markDelivery(delivery, {
      status: DELIVERY_STATUS.FAILED_PERMANENT,
      error_message: "invalid_push_subscription",
    });
    return false;
  }
  if (payloadByteLength(delivery.payload) > MAX_PUSH_PAYLOAD_BYTES) {
    await markDelivery(delivery, {
      status: DELIVERY_STATUS.FAILED_PERMANENT,
      error_message: "payload_too_large",
    });
    return false;
  }
  try {
    await webpush.sendNotification({
      endpoint: delivery.endpoint,
      keys: { p256dh: delivery.p256dh, auth: delivery.auth },
    }, JSON.stringify(delivery.payload), PUSH_DELIVERY_OPTIONS);
  } catch (error) {
    pushError = error;
  }

  if (!pushError) {
    await markDelivery(delivery, acceptedDeliveryValues(new Date().toISOString()));
    return true;
  }

  const classification = classifyPushError(pushError);
  await markDelivery(delivery, {
    status: classification.status,
    error_message: classification.errorMessage,
    ...(classification.retry ? { next_attempt_at: new Date(Date.now() + 5 * 60 * 1000).toISOString() } : {}),
  });
  if (classification.deleteSubscription) {
    const { error } = await supabase.from("push_subscriptions").delete()
      .eq("id", delivery.subscription_id)
      .eq("endpoint", delivery.endpoint)
      .eq("p256dh", delivery.p256dh)
      .eq("auth", delivery.auth);
    if (error) throw error;
  }
  return false;
}

function heatStateFilterValue(threadIds: string[]): string {
  // PostgREST quoted values escape quotes and backslashes, preserving literal controls.
  return "(" + threadIds.map((threadId) =>
    '"' + threadId.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"'
  ).join(",") + ")";
}

async function loadHeatState(threadIds: string[]) {
  const rows = [];
  const threadFilter = heatStateFilterValue(threadIds);
  let afterThreadId: string | null = null;
  while (true) {
    let query = supabase.from("deal_heat_state")
      .select("thread_id,velocity_label,observed_at,effective_velocity,has_velocity_metrics")
      .filter("thread_id", "in", threadFilter).order("thread_id").limit(500);
    if (afterThreadId !== null) query = query.gt("thread_id", afterThreadId);
    const { data, error } = await query;
    if (error) throw error;
    if (!data?.length) return rows;
    rows.push(...data);
    afterThreadId = data[data.length - 1].thread_id;
  }
}

async function loadActiveSubscriptions() {
  const subscriptions = [];
  let afterId: string | null = null;
  while (true) {
    let query = supabase.from("push_subscriptions")
      .select("id,thresholds,radar_rules,velocity_thresholds").eq("enabled", true).order("id").limit(500);
    if (afterId !== null) query = query.gt("id", afterId);
    const { data, error } = await query;
    if (error) throw error;
    if (!data?.length) return subscriptions;
    subscriptions.push(...data);
    afterId = data[data.length - 1].id;
  }
}

async function enqueueDeliveries(deliveries: any[]) {
  for (let start = 0; start < deliveries.length; start += 500) {
    const { error } = await supabase.from("notification_deliveries").upsert(deliveries.slice(start, start + 500), {
      onConflict: "subscription_id,thread_id,velocity_label",
      ignoreDuplicates: true,
    });
    if (error) throw error;
  }
}

async function advanceHeatState(deals: any[], scrapedAt: string) {
  const now = new Date().toISOString();
  const { error } = await supabase.from("deal_heat_state").upsert(
    deals.map((deal) => ({
      thread_id: String(deal.thread_id),
      velocity_label: String(deal.velocity_label || ""),
      ...velocityObservation(deal),
      observed_at: scrapedAt,
      updated_at: now,
    })),
    { onConflict: "thread_id" },
  );
  if (error) throw error;
}

async function claimDeliveries() {
  const { data, error } = await supabase.rpc("claim_notification_deliveries", { claim_limit: 100 });
  if (error) throw error;
  return data || [];
}

async function processSnapshot(req: Request, body: any) {
  if (req.headers.get("x-scrape-secret") !== Deno.env.get("SCRAPE_DISPATCH_SECRET")) {
    return response({ error: "Unauthorized." }, 401);
  }
  if (!validNotificationSnapshot(body)) return response({ error: "Invalid snapshot." }, 400);
  webpush.setVapidDetails(
    Deno.env.get("VAPID_SUBJECT") || "mailto:admin@example.com",
    Deno.env.get("VAPID_PUBLIC_KEY")!, Deno.env.get("VAPID_PRIVATE_KEY")!,
  );

  const result = await processNotificationSnapshot(body, {
    loadHeatState,
    loadActiveSubscriptions,
    enqueueDeliveries,
    advanceHeatState,
    claimDeliveries,
    sendDelivery,
  });
  return response({ ok: true, ...result });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return response({ error: "Method not allowed." }, 405);
  try {
    const path = new URL(req.url).pathname.replace(/\/$/, "");
    if (path.endsWith("/subscribe")) {
      const parsed = await readBoundedJsonRequest(req);
      if (!parsed.ok) {
        return response({
          error: parsed.code === "request_too_large" ? "Notification request is too large." : "Invalid JSON body.",
          code: parsed.code,
        }, parsed.status);
      }
      return await subscribe(req, parsed.value);
    }
    if (path.endsWith("/disable")) {
      const parsed = await readBoundedJsonRequest(req);
      if (!parsed.ok) return response({ error: "Invalid notification request.", code: parsed.code }, parsed.status);
      if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
        return response({ error: "Request body must be an object." }, 400);
      }
      return await disable(parsed.value);
    }
    if (path.endsWith("/process")) {
      if (req.headers.get("x-scrape-secret") !== Deno.env.get("SCRAPE_DISPATCH_SECRET")) {
        return response({ error: "Unauthorized." }, 401);
      }
      const parsed = await readBoundedJsonRequest(req, MAX_PROCESS_REQUEST_BYTES);
      if (!parsed.ok) return response({ error: "Invalid notification snapshot.", code: parsed.code }, parsed.status);
      if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
        return response({ error: "Invalid snapshot." }, 400);
      }
      return await processSnapshot(req, parsed.value);
    }
    return response({ error: "Not found." }, 404);
  } catch (error) {
    console.error(error);
    return response({ error: "Unexpected notification service error." }, 500);
  }
});
